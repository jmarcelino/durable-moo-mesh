import WebSocket from 'ws';

export interface ServerModemStatus {
  phase: number;
  phaseName: string;
  dialedNumber: string;
  statusLine: string;
  bitRate: number;
  snrDb: number;
  talkerUp: boolean;
}

export interface CyberiaModemSessionOptions {
  phyType: number;
  targetBitRate: number;
  enablePstn?: boolean;
  cyberiaWsUrl: string;
  onLog: (msg: string) => void;
  onStatus?: (status: ServerModemStatus) => void;
}

class ByteFifo {
  private chunks: Uint8Array[] = [];
  private headOffset = 0;

  push(bytes: Uint8Array): void {
    if (bytes.length > 0) this.chunks.push(bytes);
  }

  drainTo(mod: any, modemPtr: number, scratchPtr: number): void {
    while (this.chunks.length > 0) {
      const head = this.chunks[0];
      const rem = head.length - this.headOffset;
      const toWrite = Math.min(rem, 2048);
      mod.HEAPU8.set(head.subarray(this.headOffset, this.headOffset + toWrite), scratchPtr);
      const written = mod._wasm_modem_uart_write(modemPtr, scratchPtr, toWrite);
      if (written <= 0) break;
      this.headOffset += written;
      if (this.headOffset >= head.length) {
        this.chunks.shift();
        this.headOffset = 0;
      }
      if (written < toWrite) break;
    }
  }

  clear(): void {
    this.chunks.length = 0;
    this.headOffset = 0;
  }
}

function allocCString(mod: any, str: string): number {
  const len = mod.lengthBytesUTF8(str) + 1;
  const ptr = mod._malloc(len);
  mod.stringToUTF8(str, ptr, len);
  return ptr;
}

/**
 * Server-side SpanDSP softmodem (answerer) that bridges demodulated UART bytes
 * directly to Cyberia's /nuts/ws?raw=1 WebSocket endpoint.
 */
export class CyberiaModemSession {
  private readonly opts: CyberiaModemSessionOptions;
  private modemMod: any = null;
  private modemPtr = 0;
  private audioRxPtr = 0;
  private audioTxPtr = 0;
  private uartPtr = 0;

  private talkerWs: WebSocket | null = null;
  private talkerStarted = false;
  private talkerUp = false;
  private readonly txFifo = new ByteFifo();
  private lastDecodedDtmf = '';
  private lastPhase = -1;

  constructor(opts: CyberiaModemSessionOptions) {
    this.opts = opts;
  }

  async start(): Promise<void> {
    const modemUrl = new URL('../../web/modem/wasm/dialup_modem.mjs', import.meta.url).href;
    const { default: createDialupModem } = await import(modemUrl);
    this.modemMod = await createDialupModem();

    const emptyPtr = allocCString(this.modemMod, '');
    const enablePstn = this.opts.enablePstn !== false ? 1 : 0;
    this.modemPtr = this.modemMod._wasm_modem_create(
      0, // answerer
      this.opts.phyType,
      this.opts.targetBitRate,
      1, // V.8
      1, // V.42 LAPM
      enablePstn,
      emptyPtr
    );
    this.modemMod._free(emptyPtr);

    this.audioRxPtr = this.modemMod._malloc(1024);
    this.audioTxPtr = this.modemMod._malloc(1024);
    this.uartPtr = this.modemMod._malloc(2048);

    this.opts.onLog(
      `[SRV] WASM SpanDSP answer modem (phy=${this.opts.phyType}, pstn=${enablePstn === 1}) -> Cyberia ${this.opts.cyberiaWsUrl}`
    );
  }

  processRxPcmu(inUlaw: Uint8Array): void {
    if (!this.modemMod || !this.modemPtr || inUlaw.length === 0) return;

    let off = 0;
    while (off < inUlaw.length) {
      const chunk = Math.min(inUlaw.length - off, 1024);
      this.modemMod.HEAPU8.set(inUlaw.subarray(off, off + chunk), this.audioRxPtr);
      this.modemMod._wasm_modem_rx_ulaw(this.modemPtr, this.audioRxPtr, chunk);
      off += chunk;
    }

    this.checkStateTransitions();
    this.bridgeUart();
  }

  pullTxPcmu(samples: number): Uint8Array {
    if (!this.modemMod || !this.modemPtr) {
      return new Uint8Array(samples).fill(0xff);
    }
    this.txFifo.drainTo(this.modemMod, this.modemPtr, this.uartPtr);
    const len = Math.min(samples, 1024);
    this.modemMod._wasm_modem_tx_ulaw(this.modemPtr, this.audioTxPtr, len);
    const out = this.modemMod.HEAPU8.slice(this.audioTxPtr, this.audioTxPtr + len);
    this.checkStateTransitions();
    this.bridgeUart();
    return out;
  }

  private connectCyberiaTalker(): void {
    if (this.talkerStarted) return;
    this.talkerStarted = true;

    const target = new URL(this.opts.cyberiaWsUrl);
    const originScheme = target.protocol === 'wss:' ? 'https:' : 'http:';
    const origin = `${originScheme}//${target.host}`;

    this.opts.onLog(`[CYBERIA] Connecting server modem UART -> ${target.href}`);
    const ws = new WebSocket(target.href, { headers: { Origin: origin } });
    ws.binaryType = 'arraybuffer';
    this.talkerWs = ws;

    ws.on('open', () => {
      this.talkerUp = true;
      this.opts.onLog('[CYBERIA] Connected to NutsDurableObject (/nuts/ws?raw=1)');
    });

    ws.on('message', (data, isBinary) => {
      const bytes = isBinary
        ? new Uint8Array(data as ArrayBuffer)
        : new TextEncoder().encode(String(data));
      this.txFifo.push(bytes);
      if (this.modemMod && this.modemPtr) {
        this.txFifo.drainTo(this.modemMod, this.modemPtr, this.uartPtr);
      }
    });

    ws.on('close', () => {
      this.talkerUp = false;
      this.opts.onLog('[CYBERIA] Talker WebSocket closed');
    });

    ws.on('error', (err) => {
      this.opts.onLog(`[CYBERIA] Talker WebSocket error: ${err.message}`);
    });
  }

  private checkStateTransitions(): void {
    if (!this.modemMod || !this.modemPtr) return;
    const stats = JSON.parse(
      this.modemMod.UTF8ToString(this.modemMod._wasm_modem_get_stats_json(this.modemPtr))
    );

    let changed = false;

    if (stats.dialedNumber && stats.dialedNumber !== this.lastDecodedDtmf) {
      this.lastDecodedDtmf = stats.dialedNumber;
      this.opts.onLog(`[PSTN] Server SpanDSP DTMF decoded: "${stats.dialedNumber}"`);
      changed = true;
    }

    if (stats.phase !== this.lastPhase) {
      this.lastPhase = stats.phase;
      this.opts.onLog(`[SRV-MODEM] Phase -> ${stats.phaseName} | ${stats.statusLine}`);
      changed = true;
    }

    if (!this.talkerStarted && this.modemMod._wasm_modem_is_connected(this.modemPtr)) {
      this.opts.onLog(`[SRV] Modem CONNECTED (${stats.statusLine}) -> bridging to Cyberia`);
      this.connectCyberiaTalker();
      changed = true;
    }

    if (changed && this.opts.onStatus) {
      this.opts.onStatus({
        phase: stats.phase,
        phaseName: stats.phaseName,
        dialedNumber: stats.dialedNumber,
        statusLine: stats.statusLine,
        bitRate: stats.bitRate,
        snrDb: stats.snrDb,
        talkerUp: this.talkerUp,
      });
    }
  }

  private bridgeUart(): void {
    if (!this.talkerStarted || !this.modemMod || !this.modemPtr) return;

    this.txFifo.drainTo(this.modemMod, this.modemPtr, this.uartPtr);

    const rxAvail = this.modemMod._wasm_modem_uart_rx_available(this.modemPtr);
    if (rxAvail > 0 && this.talkerWs && this.talkerWs.readyState === WebSocket.OPEN) {
      const n = this.modemMod._wasm_modem_uart_read(
        this.modemPtr,
        this.uartPtr,
        Math.min(rxAvail, 2048)
      );
      if (n > 0) {
        const copy = this.modemMod.HEAPU8.slice(this.uartPtr, this.uartPtr + n);
        this.talkerWs.send(copy);
      }
    }
  }

  stop(): void {
    this.txFifo.clear();
    if (this.talkerWs) {
      try { this.talkerWs.close(); } catch {}
      this.talkerWs = null;
    }
    this.talkerUp = false;
    this.talkerStarted = false;

    if (this.modemMod && this.modemPtr) {
      this.modemMod._wasm_modem_destroy(this.modemPtr);
      this.modemMod._free(this.audioRxPtr);
      this.modemMod._free(this.audioTxPtr);
      this.modemMod._free(this.uartPtr);
      this.modemPtr = 0;
    }
  }
}
