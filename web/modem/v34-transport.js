import { RealtimeKitPcmuTransport } from './realtimekit-transport.js';

/**
 * V34ModemAudioWorkletTransport (completely-nuts)
 *
 * Implements the durable-nuts TransportAdapter contract by tunneling the raw
 * Cyberia (NUTS 3.3.3) byte stream through real SpanDSP ITU-T PSTN + V.8 +
 * V.34/V.17/V.22bis/V.90 + V.42 LAPM modem audio inside an AudioWorklet:
 *
 *   Terminal <-> clientModem UART <-> [Modem Audio / G.711 PCMU] <-> serverModem UART <-> /nuts/ws?raw=1
 */

let cachedModemWasm = null;

export class V34ModemAudioWorkletTransport {
  constructor(options = {}) {
    this.name = 'V34ModemAudioWorkletTransport';
    this.state = 'disconnected';
    this.options = {
      mode: options.mode ?? 'loopback', // 'loopback' | 'webrtc'
      phyType: options.phyType ?? 0,    // 0=V.34, 1=V.17, 2=V.22bis, 3=V.90-PAM
      dialNumber: options.dialNumber ?? '218417000',
      enablePstn: options.enablePstn ?? true,
      signalingUrl: options.signalingUrl ?? 'wss://modembank.maneki.net/signal',
      forceRelay: options.forceRelay ?? false,
      speakerEnabled: options.speakerEnabled ?? true,
      volume: options.volume ?? 35,
      talkerEndpoint: options.talkerEndpoint ?? '/nuts/ws?raw=1',
      onLog: options.onLog ?? (() => {}),
      onTelemetry: options.onTelemetry ?? (() => {}),
      onIceInfo: options.onIceInfo ?? (() => {}),
    };

    this._byteListeners = new Set();
    this._controlListeners = new Set();
    this._stateListeners = new Set();

    this.audioCtx = null;
    this.workletNode = null;
    this.monitorGain = null;
    this.rtcTransport = null;
    this.backendWs = null;
    this.talkerLinked = false;
    this.lastPhaseLogged = -1;
    this.lastServerDtmfLogged = '';
    this.dialing = false;
  }

  onBytes(cb) {
    this._byteListeners.add(cb);
    return () => this._byteListeners.delete(cb);
  }

  onControl(cb) {
    this._controlListeners.add(cb);
    return () => this._controlListeners.delete(cb);
  }

  onStateChange(cb) {
    this._stateListeners.add(cb);
    return () => this._stateListeners.delete(cb);
  }

  _emitBytes(bytes) {
    for (const cb of this._byteListeners) cb(bytes);
  }

  _emitControl(msg) {
    for (const cb of this._controlListeners) cb(msg);
  }

  _setState(nextState, detail = '') {
    this.state = nextState;
    for (const cb of this._stateListeners) cb(nextState, detail);
  }

  configure(partial) {
    Object.assign(this.options, partial);
    this.updateSpeaker();
  }

  updateSpeaker() {
    if (!this.monitorGain || !this.audioCtx) return;
    const vol = this.options.speakerEnabled
      ? (Number(this.options.volume) / 100) * 0.35
      : 0;
    this.monitorGain.gain.setTargetAtTime(vol, this.audioCtx.currentTime, 0.02);
  }

  async connect(overrideOptions = {}) {
    if (this.dialing || this.audioCtx) return;
    Object.assign(this.options, overrideOptions);
    this.dialing = true;
    this.talkerLinked = false;
    this.lastPhaseLogged = -1;
    this.lastServerDtmfLogged = '';

    const { mode, phyType, dialNumber, enablePstn, onLog } = this.options;
    const phyTargetBps = phyType === 0 ? 33600 : phyType === 1 ? 14400 : phyType === 2 ? 2400 : 48000;
    const phyName = phyType === 0 ? 'V.34' : phyType === 1 ? 'V.17' : phyType === 2 ? 'V.22bis' : 'V.90-PAM';

    this._setState('connecting', `ATDT ${dialNumber}`);
    onLog(`[AT] ATDT ${dialNumber} (mode=${mode}, phy=${phyName}, pstn=${enablePstn})`);

    try {
      if (!cachedModemWasm) {
        const res = await fetch('/modem/wasm/dialup_modem.wasm');
        if (!res.ok) throw new Error(`Failed to fetch dialup_modem.wasm (${res.status})`);
        cachedModemWasm = await res.arrayBuffer();
        onLog(`[WASM] Loaded dialup_modem.wasm (${(cachedModemWasm.byteLength / 1024).toFixed(1)} KB)`);
      }

      const audioCtx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
      this.audioCtx = audioCtx;
      await audioCtx.resume();
      await audioCtx.audioWorklet.addModule('/modem/worklet/modem-worklet.js');

      const workletNode = new AudioWorkletNode(audioCtx, 'dialup-modem-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 2,
        outputChannelCount: [1, 1],
        processorOptions: {
          mode,
          phyType,
          targetBitRate: phyTargetBps,
          enableV8: true,
          enableV42: true,
          enablePstn,
          dialNumber,
          wasmBinary: cachedModemWasm.slice(0),
        },
      });
      this.workletNode = workletNode;

      // Hard-limited audio monitor path to speakers
      const monitorGain = audioCtx.createGain();
      this.monitorGain = monitorGain;
      const limiter = audioCtx.createDynamicsCompressor();
      limiter.threshold.value = -12;
      limiter.knee.value = 3;
      limiter.ratio.value = 20;
      limiter.attack.value = 0.002;
      limiter.release.value = 0.05;
      workletNode.connect(monitorGain, 1, 0);
      monitorGain.connect(limiter);
      limiter.connect(audioCtx.destination);
      this.updateSpeaker();

      workletNode.port.onmessage = (evt) => {
        const msg = evt.data;
        if (!msg) return;
        if (msg.type === 'ready') {
          onLog(`[DSP] AudioWorklet softmodem running @ ${audioCtx.sampleRate} Hz (6:1 polyphase <-> 8 kHz PCMU)`);
        } else if (msg.type === 'error') {
          onLog(`[DSP] Error: ${msg.message}`);
          this._setState('error', msg.message);
        } else if (msg.type === 'uart-rx-client') {
          // Demodulated bytes arriving out of the client modem's virtual UART -> VT220/Win3.11 screen!
          this._emitBytes(new Uint8Array(msg.data));
        } else if (msg.type === 'uart-rx-server') {
          // In loopback mode, forward bytes demodulated by the server modem into Cyberia (/nuts/ws?raw=1)
          if (this.backendWs && this.backendWs.readyState === WebSocket.OPEN) {
            this.backendWs.send(new Uint8Array(msg.data));
          }
        } else if (msg.type === 'telemetry') {
          this._handleTelemetry(msg.client, msg.server, msg.scope);
        }
      };

      if (mode === 'webrtc') {
        const txDest = audioCtx.createMediaStreamDestination();
        workletNode.connect(txDest, 0, 0);

        let workletActivated = false;
        const activateWorklet = () => {
          if (!workletActivated && this.workletNode) {
            workletActivated = true;
            this.workletNode.port.postMessage({ type: 'webrtc-active' });
            onLog('[DSP] WebRTC PCMU audio path active -> listening for server dial tone');
          }
        };

        this.rtcTransport = new RealtimeKitPcmuTransport(
          {
            signalingUrl: this.options.signalingUrl,
            phyType,
            targetBitRate: phyTargetBps,
            enablePstn,
            forceRelay: this.options.forceRelay,
          },
          {
            onLog,
            onStateChange: (st) => {
              if (st === 'connected') activateWorklet();
              else if (st === 'failed') {
                onLog('[RTC] ICE/DTLS connection failed — check signaling URL or TURN credentials');
              }
            },
            onIceInfo: (info) => this.options.onIceInfo(info),
            onServerStatus: (srv) => {
              if (srv.dialedNumber && srv.dialedNumber !== this.lastServerDtmfLogged) {
                this.lastServerDtmfLogged = srv.dialedNumber;
                onLog(`[PSTN] Server SpanDSP DTMF decoded: "${srv.dialedNumber}"`);
              }
            },
            onRemoteStream: (remoteStream) => {
              if (!this.audioCtx || !this.workletNode) return;
              const rxSrc = this.audioCtx.createMediaStreamSource(remoteStream);
              rxSrc.connect(this.workletNode, 0, 0);
              const silentAudio = new Audio();
              silentAudio.srcObject = remoteStream;
              silentAudio.muted = true;
              silentAudio.play().catch(() => {});
            },
          }
        );
        await this.rtcTransport.connect(txDest.stream);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onLog(`[ERR] Dial failed: ${msg}`);
      if (mode === 'webrtc' && msg.includes('WebSocket signaling failed')) {
        const hint = `\n~FR[RTC] Signaling server unreachable at ${this.options.signalingUrl}.~RS\n` +
          `~FYStart it with: cd modem-server && npm install && npm start (or switch Transport to Local 8 kHz PCMU Loopback).~RS\n`;
        onLog('[HINT] Run: cd modem-server && npm install && npm start');
        this._emitBytes(new TextEncoder().encode(hint));
      }
      this.disconnect();
    }
  }

  _handleTelemetry(client, server, scope) {
    const { onLog, onTelemetry } = this.options;

    if (client.phase !== this.lastPhaseLogged) {
      this.lastPhaseLogged = client.phase;
      onLog(`[MODEM] ${client.statusLine}`);
    }
    if (server && server.dialedNumber && server.dialedNumber !== this.lastServerDtmfLogged) {
      this.lastServerDtmfLogged = server.dialedNumber;
      onLog(`[PSTN] Server SpanDSP DTMF decoded: "${server.dialedNumber}"`);
    }

    const readyForTalker =
      client.phase === 7 && (server === null || server.phase === 7);

    if (readyForTalker && !this.talkerLinked) {
      this.talkerLinked = true;
      this._attachTalkerLink(client);
    }

    onTelemetry({
      client,
      server,
      scope,
      talkerLinked: this.talkerLinked && (this.options.mode === 'webrtc' || this.backendWs?.readyState === WebSocket.OPEN),
    });
  }

  _attachTalkerLink(client) {
    const { mode, onLog, talkerEndpoint } = this.options;
    if (mode === 'webrtc') {
      onLog(`[LINK] Carrier locked @ ${client.bitRate} bps — remote WebRTC UART active`);
      this._setState('connected', `CONNECT ${client.bitRate} (WebRTC PCMU)`);
      return;
    }

    // Loopback mode: attach /nuts/ws?raw=1 to the SERVER softmodem's virtual UART so
    // every single Cyberia byte traverses real modulated/demodulated G.711 PCMU audio!
    const url = new URL(talkerEndpoint, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    onLog(`[LINK] Carrier locked @ ${client.bitRate} bps — bridging server UART <-> ${url.pathname}`);

    const ws = new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    this.backendWs = ws;

    ws.addEventListener('open', () => {
      if (this.backendWs !== ws) return;
      onLog(`[CYBERIA] Talker UART bridged over ${client.bitRate} bps modem audio`);
      this._setState('connected', `CONNECT ${client.bitRate}`);
    });

    ws.addEventListener('message', (event) => {
      if (this.backendWs !== ws || !this.workletNode) return;
      const bytes = event.data instanceof ArrayBuffer
        ? new Uint8Array(event.data)
        : new TextEncoder().encode(String(event.data));
      this.workletNode.port.postMessage({ type: 'uart-tx-server', data: bytes }, [bytes.buffer]);
    });

    ws.addEventListener('close', () => {
      if (this.backendWs !== ws) return;
      this.backendWs = null;
      onLog('[CYBERIA] Remote host closed connection -> ATH0');
      this.disconnect();
    });

    ws.addEventListener('error', () => {
      if (this.backendWs === ws) {
        onLog('[CYBERIA] Backend UART bridge error');
      }
    });
  }

  sendBytes(bytes) {
    if (!this.workletNode || this.state !== 'connected') return false;
    const copy = new Uint8Array(bytes);
    this.workletNode.port.postMessage({ type: 'uart-tx-client', data: copy }, [copy.buffer]);
    return true;
  }

  sendControl(_payload) {
    // Raw dial-up UART carries only bytes (no out-of-band JSON control frames)
    return false;
  }

  disconnect() {
    const wasActive = this.dialing || this.audioCtx !== null || this.backendWs !== null;
    this.dialing = false;
    this.talkerLinked = false;

    if (wasActive) {
      this.options.onLog('[AT] ATH0 -> Hanging up modem link');
    }

    if (this.backendWs) {
      try { this.backendWs.close(1000, 'ATH0 hangup'); } catch {}
      this.backendWs = null;
    }

    this.rtcTransport?.close();
    this.rtcTransport = null;

    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: 'stop' });
        this.workletNode.disconnect();
      } catch {}
      this.workletNode = null;
    }

    if (this.audioCtx) {
      this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
    this.monitorGain = null;

    if (this.state !== 'disconnected') {
      this._setState('disconnected', 'NO CARRIER');
    }
  }
}
