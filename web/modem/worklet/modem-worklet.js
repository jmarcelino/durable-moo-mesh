/*
 * Cyberia / DialupRTC Dedicated AudioWorkletProcessor
 *
 * Runs the compiled SpanDSP + V.34/V.17/V.22bis/V.90 + V.42 LAPM + 48k<->8k
 * polyphase resampler WebAssembly module inside the real-time Web Audio thread.
 *
 * Includes lossless FIFO TX queues on both client and server virtual UARTs so
 * multi-kilobyte ANSI banners (e.g. CYBERIA.ans at 2400 bps V.22bis) stream
 * cleanly without ever dropping bytes on ring-buffer backpressure.
 */

import createDialupModem from '/modem/wasm/dialup_modem.mjs';

class ByteFifo {
  constructor() {
    this.chunks = [];
    this.headOffset = 0;
    this.totalBytes = 0;
  }

  push(bytes) {
    if (!bytes || bytes.length === 0) return;
    this.chunks.push(bytes);
    this.totalBytes += bytes.length;
  }

  drainTo(mod, modemHandle, scratchPtr, maxChunk = 2048) {
    while (this.chunks.length > 0) {
      const head = this.chunks[0];
      const remaining = head.length - this.headOffset;
      const toWrite = Math.min(remaining, maxChunk);
      mod.HEAPU8.set(head.subarray(this.headOffset, this.headOffset + toWrite), scratchPtr);
      const written = mod._wasm_modem_uart_write(modemHandle, scratchPtr, toWrite);
      if (written <= 0) break;
      this.headOffset += written;
      this.totalBytes -= written;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      if (written < toWrite) break;
    }
  }

  clear() {
    this.chunks.length = 0;
    this.headOffset = 0;
    this.totalBytes = 0;
  }
}

class DialupModemProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = options?.processorOptions || {};
    this.mode = opts.mode || 'loopback'; // 'loopback' | 'webrtc'
    this.phyType = opts.phyType ?? 0;    // 0=V.34, 1=V.17, 2=V.22bis, 3=V.90-PAM
    this.targetBitRate = opts.targetBitRate ?? 33600;
    this.enableV8 = opts.enableV8 ?? true;
    this.enableV42 = opts.enableV42 ?? true;
    this.enablePstn = opts.enablePstn ?? true;
    this.dialNumber = opts.dialNumber || '218417000';
    this.ready = false;
    this.running = true;
    this.mediaActive = this.mode === 'loopback';

    this.mod = null;
    this.clientModem = 0;
    this.serverModem = 0;

    this.rxF32Ptr = 0;
    this.txF32Ptr = 0;
    this.srvTxF32Ptr = 0;
    this.ulawC2SPtr = 0;
    this.ulawS2CPtr = 0;
    this.uartPtr = 0;

    this.clientTxFifo = new ByteFifo();
    this.serverTxFifo = new ByteFifo();

    this.sampleAccum = 0;
    this.lastLoopbackSample = 0;

    this.quantaCount = 0;
    this.scopeBuf = new Float32Array(128);

    this.port.onmessage = (evt) => this.handleMessage(evt.data);
    this.initWasm(opts.wasmBinary);
  }

  async initWasm(wasmBinary) {
    try {
      const mod = await createDialupModem({
        instantiateWasm(imports, successCallback) {
          WebAssembly.instantiate(wasmBinary, imports)
            .then((result) => successCallback(result.instance))
            .catch((err) => {
              throw err;
            });
          return {};
        },
      });
      this.mod = mod;

      const allocCStr = (str) => {
        const len = mod.lengthBytesUTF8(str) + 1;
        const ptr = mod._malloc(len);
        mod.stringToUTF8(str, ptr, len);
        return ptr;
      };

      const dialPtr = allocCStr(this.dialNumber);
      const emptyPtr = allocCStr('');

      this.clientModem = mod._wasm_modem_create(
        1,
        this.phyType,
        this.targetBitRate,
        this.enableV8 ? 1 : 0,
        this.enableV42 ? 1 : 0,
        this.enablePstn ? 1 : 0,
        dialPtr
      );

      if (this.mode === 'loopback') {
        this.serverModem = mod._wasm_modem_create(
          0,
          this.phyType,
          this.targetBitRate,
          this.enableV8 ? 1 : 0,
          this.enableV42 ? 1 : 0,
          this.enablePstn ? 1 : 0,
          emptyPtr
        );
      }

      mod._free(dialPtr);
      mod._free(emptyPtr);

      this.rxF32Ptr = mod._malloc(128 * 4);
      this.txF32Ptr = mod._malloc(128 * 4);
      this.srvTxF32Ptr = mod._malloc(128 * 4);
      this.ulawC2SPtr = mod._malloc(256);
      this.ulawS2CPtr = mod._malloc(256);
      this.uartPtr = mod._malloc(2048);

      this.ready = true;
      this.port.postMessage({ type: 'ready', mode: this.mode });
    } catch (err) {
      this.port.postMessage({
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  handleMessage(msg) {
    if (!msg || !this.ready || !this.mod) return;

    if (msg.type === 'uart-tx-client') {
      const bytes = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
      this.clientTxFifo.push(bytes);
      this.clientTxFifo.drainTo(this.mod, this.clientModem, this.uartPtr);
    } else if (msg.type === 'uart-tx-server' && this.serverModem) {
      const bytes = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
      this.serverTxFifo.push(bytes);
      this.serverTxFifo.drainTo(this.mod, this.serverModem, this.uartPtr);
    } else if (msg.type === 'webrtc-active') {
      this.mediaActive = true;
    } else if (msg.type === 'stop') {
      this.clientTxFifo.clear();
      this.serverTxFifo.clear();
      this.running = false;
    }
  }

  static ulawToFloat(u) {
    u = (~u) & 0xff;
    const sign = u & 0x80;
    const exp = (u >> 4) & 0x07;
    const mant = u & 0x0f;
    let mag = ((mant << 3) + 0x84) << exp;
    mag -= 0x84;
    const sample = sign ? -mag : mag;
    return sample / 32768.0;
  }

  process(inputs, outputs) {
    if (!this.running) return false;

    const txOut = outputs[0]?.[0];
    const monOut = outputs[1]?.[0];

    if (!this.ready || !this.mod) {
      if (txOut) txOut.fill(0);
      if (monOut) monOut.fill(0);
      return true;
    }

    const mod = this.mod;
    const frames = txOut ? txOut.length : 128;

    // Drain any queued virtual UART bytes before pumping modem audio
    this.clientTxFifo.drainTo(mod, this.clientModem, this.uartPtr);
    if (this.serverModem) {
      this.serverTxFifo.drainTo(mod, this.serverModem, this.uartPtr);
    }

    if (this.mode === 'loopback' && this.serverModem) {
      this.sampleAccum += frames;
      const ratio = sampleRate / 8000;
      const n8 = Math.floor(this.sampleAccum / ratio);
      this.sampleAccum -= n8 * ratio;

      if (n8 > 0) {
        const clampedN8 = Math.min(n8, 128);
        mod._wasm_modem_tx_ulaw(this.clientModem, this.ulawC2SPtr, clampedN8);
        mod._wasm_modem_tx_ulaw(this.serverModem, this.ulawS2CPtr, clampedN8);
        mod._wasm_modem_rx_ulaw(this.serverModem, this.ulawC2SPtr, clampedN8);
        mod._wasm_modem_rx_ulaw(this.clientModem, this.ulawS2CPtr, clampedN8);

        const c2s = mod.HEAPU8.subarray(this.ulawC2SPtr, this.ulawC2SPtr + clampedN8);
        const s2c = mod.HEAPU8.subarray(this.ulawS2CPtr, this.ulawS2CPtr + clampedN8);
        for (let i = 0; i < frames; i++) {
          const idx = Math.min(clampedN8 - 1, Math.floor((i * clampedN8) / frames));
          const cVal = DialupModemProcessor.ulawToFloat(c2s[idx]);
          const sVal = DialupModemProcessor.ulawToFloat(s2c[idx]);
          const mixed = (cVal + sVal) * 0.5;
          const smoothed = this.lastLoopbackSample * 0.35 + mixed * 0.65;
          this.lastLoopbackSample = smoothed;
          if (txOut) txOut[i] = cVal;
          if (monOut) monOut[i] = smoothed;
          this.scopeBuf[i] = smoothed;
        }
      }
    } else {
      const rxIn = inputs[0]?.[0];
      if (!this.mediaActive) {
        if (txOut) txOut.fill(0);
        if (monOut) monOut.fill(0);
        return true;
      }
      const rxHeap = mod.HEAPF32.subarray(this.rxF32Ptr >> 2, (this.rxF32Ptr >> 2) + frames);
      if (rxIn) {
        rxHeap.set(rxIn);
      } else {
        rxHeap.fill(0);
      }

      mod._wasm_modem_process_48k(this.clientModem, this.rxF32Ptr, this.txF32Ptr, frames);

      const txHeap = mod.HEAPF32.subarray(this.txF32Ptr >> 2, (this.txF32Ptr >> 2) + frames);
      if (txOut) txOut.set(txHeap);
      if (monOut) {
        for (let i = 0; i < frames; i++) {
          const mixed = (txHeap[i] + (rxIn ? rxIn[i] : 0)) * 0.5;
          monOut[i] = mixed;
          this.scopeBuf[i] = mixed;
        }
      }
    }

    // Drain virtual UART RX bytes from client modem (and server modem in loopback)
    const cRxAvail = mod._wasm_modem_uart_rx_available(this.clientModem);
    if (cRxAvail > 0) {
      const n = mod._wasm_modem_uart_read(this.clientModem, this.uartPtr, Math.min(cRxAvail, 2048));
      if (n > 0) {
        const copy = mod.HEAPU8.slice(this.uartPtr, this.uartPtr + n);
        this.port.postMessage({ type: 'uart-rx-client', data: copy }, [copy.buffer]);
      }
    }

    if (this.serverModem) {
      const sRxAvail = mod._wasm_modem_uart_rx_available(this.serverModem);
      if (sRxAvail > 0) {
        const n = mod._wasm_modem_uart_read(this.serverModem, this.uartPtr, Math.min(sRxAvail, 2048));
        if (n > 0) {
          const copy = mod.HEAPU8.slice(this.uartPtr, this.uartPtr + n);
          this.port.postMessage({ type: 'uart-rx-server', data: copy }, [copy.buffer]);
        }
      }
    }

    // Post telemetry + oscilloscope snapshot ~12 times/sec
    this.quantaCount++;
    if ((this.quantaCount & 31) === 0) {
      const cStatsJson = mod.UTF8ToString(mod._wasm_modem_get_stats_json(this.clientModem));
      const sStatsJson = this.serverModem
        ? mod.UTF8ToString(mod._wasm_modem_get_stats_json(this.serverModem))
        : null;
      const scopeCopy = this.scopeBuf.slice();
      this.port.postMessage(
        {
          type: 'telemetry',
          client: JSON.parse(cStatsJson),
          server: sStatsJson ? JSON.parse(sStatsJson) : null,
          scope: scopeCopy,
        },
        [scopeCopy.buffer]
      );
    }

    return true;
  }
}

registerProcessor('dialup-modem-processor', DialupModemProcessor);
