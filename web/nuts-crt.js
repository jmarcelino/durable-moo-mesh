/**
 * Cyberia (completely-nuts) :: VT220 (CIIST Dungeon) & Windows 3.11 Client
 * with integrated WebModem V.34 / V.17 / V.22bis / V.42 LAPM Dial-up Audio Mode
 *
 * Modular architecture:
 *   1. NUTS 3.3.3 tilde color code (~OL, ~FR, ~FG, ...) + ANSI CSI/SGR parser
 *   2. TransportAdapter abstraction:
 *        - WebSocketTransport (Internet mode -> /nuts/ws)
 *        - V34ModemAudioWorkletTransport (Dial-up mode -> AudioWorklet SpanDSP -> /nuts/ws?raw=1)
 *   3. WebAudio 1-bit packet-radio squelch/chirp synthesizer (shared with /radio)
 *   4. Direct in-terminal VT220 / Win 3.11 + WebModem DSP Control Panel controller
 */

import { V34ModemAudioWorkletTransport } from "./modem/v34-transport.js";

export { V34ModemAudioWorkletTransport };

// ---------------------------------------------------------------------------
// 1. NUTS 3.3.3 Tilde Color Code & ANSI CSI/SGR Parser
// ---------------------------------------------------------------------------

export const NUTS_TILDE_TO_ANSI = Object.freeze({
  RS: "\x1b[0m",
  OL: "\x1b[1m",
  UL: "\x1b[4m",
  LI: "\x1b[5m",
  RV: "\x1b[7m",
  FK: "\x1b[30m",
  FR: "\x1b[31m",
  FG: "\x1b[32m",
  FY: "\x1b[33m",
  FB: "\x1b[34m",
  FM: "\x1b[35m",
  FT: "\x1b[36m",
  FW: "\x1b[37m",
  BK: "\x1b[40m",
  BR: "\x1b[41m",
  BG: "\x1b[42m",
  BY: "\x1b[43m",
  BB: "\x1b[44m",
  BM: "\x1b[45m",
  BT: "\x1b[46m",
  BW: "\x1b[47m",
});

const FG_SGR_MAP = {
  30: "fg-black",
  31: "fg-red",
  32: "fg-green",
  33: "fg-yellow",
  34: "fg-blue",
  35: "fg-magenta",
  36: "fg-cyan",
  37: "fg-white",
};

const BG_SGR_MAP = {
  40: "bg-black",
  41: "bg-red",
  42: "bg-green",
  43: "bg-yellow",
  44: "bg-blue",
  45: "bg-magenta",
  46: "bg-cyan",
  47: "bg-white",
};

export function nutsTildeToAnsi(text) {
  return text.replace(/~([A-Z]{2})/g, (match, code) => NUTS_TILDE_TO_ANSI[code] ?? match);
}

/**
 * Stateful streaming ANSI CSI/SGR + NUTS tilde parser.
 * Safely handles escape sequences split across arbitrary byte chunks (critical
 * over real serial / V.34 / V.22bis modem audio streams) and preserves SGR
 * color/intensity attributes across chunk boundaries.
 */
export class AnsiStreamParser {
  constructor() {
    this.reset();
  }

  reset() {
    this.state = { bold: false, underline: false, blink: false, reverse: false, fg: "", bg: "" };
    this.pending = "";
    this.pendingCr = false;
  }

  _currentClasses() {
    const cls = [];
    if (this.state.bold) cls.push("ansi-bold");
    if (this.state.underline) cls.push("ansi-underline");
    if (this.state.blink) cls.push("ansi-blink");
    if (this.state.reverse) cls.push("ansi-reverse");
    if (this.state.fg) cls.push(this.state.fg);
    if (this.state.bg) cls.push(this.state.bg);
    return cls;
  }

  _applySgr(paramStr) {
    const params = paramStr === "" ? [0] : paramStr.split(";").map((n) => Number.parseInt(n, 10));
    for (const p of params) {
      if (Number.isNaN(p) || p === 0) {
        this.state.bold = false;
        this.state.underline = false;
        this.state.blink = false;
        this.state.reverse = false;
        this.state.fg = "";
        this.state.bg = "";
      } else if (p === 1) this.state.bold = true;
      else if (p === 22) this.state.bold = false;
      else if (p === 4) this.state.underline = true;
      else if (p === 24) this.state.underline = false;
      else if (p === 5) this.state.blink = true;
      else if (p === 25) this.state.blink = false;
      else if (p === 7) this.state.reverse = true;
      else if (p === 27) this.state.reverse = false;
      else if (FG_SGR_MAP[p]) this.state.fg = FG_SGR_MAP[p];
      else if (BG_SGR_MAP[p]) this.state.bg = BG_SGR_MAP[p];
    }
  }

  /**
   * Feed a new text chunk and return `{ clear: boolean, segments: Array<{text, classes}> }`.
   */
  push(chunk) {
    let input = chunk;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (input.startsWith("\n")) input = input.slice(1);
    }
    if (input.endsWith("\r")) {
      this.pendingCr = true;
      input = input.slice(0, -1) + "\n";
    }
    input = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");

    const str = this.pending + input;
    this.pending = "";

    let clear = false;
    const segments = [];
    let textBuf = "";

    const flushText = () => {
      if (textBuf.length > 0) {
        segments.push({ text: textBuf, classes: this._currentClasses() });
        textBuf = "";
      }
    };

    let i = 0;
    while (i < str.length) {
      const ch = str[i];

      // ANSI ESC sequence
      if (ch === "\x1b") {
        if (i + 1 >= str.length) {
          this.pending = str.slice(i);
          break;
        }
        if (str[i + 1] === "[") {
          let j = i + 2;
          while (j < str.length && ((str[j] >= "0" && str[j] <= "9") || str[j] === ";" || str[j] === "?")) {
            j++;
          }
          if (j >= str.length) {
            // Incomplete CSI sequence split across modem audio packets — buffer until next chunk
            if (j - i <= 32) {
              this.pending = str.slice(i);
              break;
            }
            // Malformed runaway sequence: discard ESC
            i++;
            continue;
          }
          const finalChar = str[j];
          const params = str.slice(i + 2, j);
          flushText();
          if (finalChar === "m") {
            this._applySgr(params);
          } else if (finalChar === "J" && (params === "2" || params === "3")) {
            clear = true;
            segments.length = 0;
          }
          i = j + 1;
          continue;
        }
        // Non-CSI 2-byte ESC sequence (e.g. ESC c, ESC =, ESC >)
        i += 2;
        continue;
      }

      // NUTS 3.3.3 tilde colour code (~OL, ~FR, ~FG, ~RS, ...)
      if (ch === "~") {
        if (i + 2 >= str.length) {
          // Could be a split tilde code at end of chunk; buffer only if remaining chars look like uppercase prefix
          const rest = str.slice(i + 1);
          if (rest === "" || /^[A-Z]$/.test(rest)) {
            this.pending = str.slice(i);
            break;
          }
        } else {
          const code = str.slice(i + 1, i + 3);
          const ansi = NUTS_TILDE_TO_ANSI[code];
          if (ansi) {
            flushText();
            const m = /^\x1b\[([0-9;]*)m$/.exec(ansi);
            if (m) this._applySgr(m[1]);
            i += 3;
            continue;
          }
        }
      }

      textBuf += ch;
      i++;
    }

    flushText();
    return { clear, segments };
  }
}

export function parseAnsiSegments(input) {
  const parser = new AnsiStreamParser();
  const { segments } = parser.push(input);
  if (parser.pending) {
    segments.push({ text: parser.pending, classes: parser._currentClasses() });
  }
  return segments;
}

// ---------------------------------------------------------------------------
// 2. Modular Byte-Stream TransportAdapter Layer
// ---------------------------------------------------------------------------

export class TransportAdapter {
  constructor(name) {
    this.name = name;
    this.state = "disconnected";
    this._byteListeners = new Set();
    this._controlListeners = new Set();
    this._stateListeners = new Set();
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

  _setState(nextState, detail = "") {
    this.state = nextState;
    for (const cb of this._stateListeners) cb(nextState, detail);
  }

  connect() {
    throw new Error(`${this.name}.connect() not implemented`);
  }

  disconnect() {
    throw new Error(`${this.name}.disconnect() not implemented`);
  }

  sendBytes(_bytes) {
    throw new Error(`${this.name}.sendBytes() not implemented`);
  }

  sendControl(_payload) {}
}

export class WebSocketTransport extends TransportAdapter {
  constructor(endpointPath = "/nuts/ws") {
    super("WebSocketTransport");
    this.endpointPath = endpointPath;
    this.socket = null;
  }

  connect() {
    if (this.socket && this.socket.readyState < WebSocket.CLOSING) return;
    this._setState("connecting", this.endpointPath);

    const url = new URL(this.endpointPath, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";

    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    this.socket = ws;

    ws.addEventListener("open", () => {
      if (this.socket !== ws) return;
      this._setState("connected", url.pathname);
    });

    ws.addEventListener("message", (event) => {
      if (this.socket !== ws) return;
      if (event.data instanceof ArrayBuffer) {
        this._emitBytes(new Uint8Array(event.data));
      } else if (typeof event.data === "string") {
        try {
          this._emitControl(JSON.parse(event.data));
        } catch {
          this._emitBytes(new TextEncoder().encode(event.data));
        }
      }
    });

    ws.addEventListener("error", () => {
      if (this.socket === ws) this._setState("error", "WebSocket error");
    });

    ws.addEventListener("close", (ev) => {
      if (this.socket !== ws) return;
      this.socket = null;
      this._setState("disconnected", ev.reason || `code ${ev.code}`);
    });
  }

  disconnect() {
    if (!this.socket) return;
    try {
      this.socket.close(1000, "Client disconnect");
    } catch {
      // ignore
    }
    this.socket = null;
    if (this.state !== "disconnected") {
      this._setState("disconnected", "Client disconnect");
    }
  }

  sendBytes(bytes) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(bytes);
    return true;
  }

  sendControl(payload) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(payload));
    return true;
  }
}

export const TransportRegistry = Object.freeze({
  websocket: () => new WebSocketTransport("/nuts/ws"),
  "v34-audioworklet": (options = {}) => new V34ModemAudioWorkletTransport(options),
});

// ---------------------------------------------------------------------------
// 3. WebAudio 1-Bit Packet-Radio Squelch / Chirp Synthesizer (used by /radio)
// ---------------------------------------------------------------------------

export class PacketRadioAudio {
  constructor() {
    this.enabled = true;
    this.ctx = null;
  }

  unlock() {
    if (!this.enabled || typeof window === "undefined") return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!this.ctx) this.ctx = new AudioCtx();
    if (this.ctx.state === "suspended") void this.ctx.resume();
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (this.enabled) this.unlock();
  }

  play(kind = "tx") {
    if (!this.enabled) return;
    this.unlock();
    if (!this.ctx || this.ctx.state !== "running") return;

    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = "square";

    const freqs =
      kind === "smail"
        ? [1200, 2200, 1200, 2200, 1800, 2400]
        : kind === "join"
          ? [1200, 1800, 2200]
          : [1200, 2200, 1200, 2200];

    const stepSec = 0.022;
    freqs.forEach((f, idx) => osc.frequency.setValueAtTime(f, now + idx * stepSec));

    const toneEnd = now + freqs.length * stepSec;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.055, now + 0.005);
    gain.gain.setValueAtTime(0.05, toneEnd - 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, toneEnd + 0.02);

    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(toneEnd + 0.025);

    const tailLen = Math.floor(this.ctx.sampleRate * 0.04);
    const noiseBuf = this.ctx.createBuffer(1, tailLen, this.ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < tailLen; i++) data[i] = Math.random() > 0.5 ? 1 : -1;
    const noise = this.ctx.createBufferSource();
    noise.buffer = noiseBuf;
    const filter = this.ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = 1800;
    filter.Q.value = 1.4;
    const nGain = this.ctx.createGain();
    nGain.gain.setValueAtTime(0.03, toneEnd);
    nGain.gain.exponentialRampToValueAtTime(0.0001, toneEnd + 0.04);

    noise.connect(filter);
    filter.connect(nGain);
    nGain.connect(this.ctx.destination);
    noise.start(toneEnd);
    noise.stop(toneEnd + 0.042);
  }
}

// ---------------------------------------------------------------------------
// 4. Direct In-Terminal VT220 / Windows 3.11 + WebModem Dial-up Controller
// ---------------------------------------------------------------------------

function initBrowserApp() {
  const screenEl = document.getElementById("terminal");
  const viewportEl = document.getElementById("crt-viewport");
  const historyEl = document.getElementById("crt-history");
  const beforeEl = document.getElementById("crt-input-before");
  const cursorEl = document.getElementById("crt-cursor");
  const afterEl = document.getElementById("crt-input-after");
  const hiddenInput = document.getElementById("term-hidden-input");
  const connectBtn = document.getElementById("connect-btn");
  const vt220Led = document.getElementById("vt220-led");
  const footerStatus = document.getElementById("footer-status");
  const winStatusText = document.getElementById("win-status-text");
  const winMenuConn = document.getElementById("win-menu-conn");
  const winMenuClear = document.getElementById("win-menu-clear");
  const winMenuDialup = document.getElementById("win-menu-dialup");
  const winMenuCiist = document.getElementById("win-menu-ciist");
  const winIconTrumpet = document.getElementById("win-icon-trumpet");
  const winIconCiist = document.getElementById("win-icon-ciist");
  const winIconPing = document.getElementById("win-icon-ping");
  const winIconDialup = document.getElementById("win-icon-dialup");
  const modeButtons = document.querySelectorAll("[data-set-mode]");
  const dialupButtons = document.querySelectorAll("[data-set-dialup]");

  // Left WebModem Panel DOM references
  const selTransport = document.getElementById("sel-transport");
  const selPhy = document.getElementById("sel-phy");
  const inpDialNumber = document.getElementById("inp-dial-number");
  const chkPstn = document.getElementById("chk-pstn");
  const webrtcConfigDiv = document.getElementById("webrtc-config");
  const inpSigUrl = document.getElementById("inp-sig-url");
  const chkForceRelay = document.getElementById("chk-force-relay");
  const codecBadge = document.getElementById("codec-badge");
  const btnDial = document.getElementById("btn-dial");
  const btnHangup = document.getElementById("btn-hangup");
  const chkSpeaker = document.getElementById("chk-speaker");
  const rngVolume = document.getElementById("rng-volume");
  const statusBanner = document.getElementById("status-banner");
  const modemLogEl = document.getElementById("modem-terminal-log");
  const scopeCanvas = document.getElementById("scope-canvas");
  const scopeCtx = scopeCanvas ? scopeCanvas.getContext("2d") : null;
  const scopeCarrier = document.getElementById("scope-carrier");
  const scopePower = document.getElementById("scope-power");
  const scopeSnr = document.getElementById("scope-snr");
  const mBitrate = document.getElementById("m-bitrate");
  const mBaud = document.getElementById("m-baud");
  const mTxBytes = document.getElementById("m-tx-bytes");
  const mTxRate = document.getElementById("m-tx-rate");
  const mRxBytes = document.getElementById("m-rx-bytes");
  const mRxRate = document.getElementById("m-rx-rate");
  const mLink = document.getElementById("m-link");
  const mFraming = document.getElementById("m-framing");
  const ledPwr = document.getElementById("led-pwr");
  const ledV8 = document.getElementById("led-v8");
  const ledCd = document.getElementById("led-cd");
  const ledV42 = document.getElementById("led-v42");
  const ledLink = document.getElementById("led-link");
  const ledTx = document.getElementById("led-tx");
  const ledRx = document.getElementById("led-rx");

  if (!screenEl || !viewportEl || !historyEl || !hiddenInput) return;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const ansiParser = new AnsiStreamParser();

  let dialupMode = new URLSearchParams(location.search).get("mode") !== "internet";
  let prevTxBytes = 0;
  let prevRxBytes = 0;
  let prevRateTime = performance.now();

  let buffer = "";
  let caret = 0;
  let maskInput = false;
  let composing = false;
  let pingSentAt = 0;
  const cmdHistory = [];
  let historyIdx = 0;

  // --- Modem Panel Telemetry Helpers ---

  function modemLog(line) {
    if (!modemLogEl) return;
    const ts = new Date().toISOString().slice(11, 23);
    modemLogEl.textContent += `[${ts}] ${line}\n`;
    modemLogEl.scrollTop = modemLogEl.scrollHeight;
  }

  function setLed(el, on, amber = false) {
    if (!el) return;
    el.classList.toggle("on", Boolean(on));
    el.classList.toggle("amber", Boolean(on && amber));
  }

  function updatePhaseStrip(modemPhase, talkerLinked) {
    const effectiveStep = talkerLinked ? 8 : Math.min(modemPhase, 7);
    document.querySelectorAll(".modem-phase-node").forEach((node) => {
      const step = Number(node.getAttribute("data-step"));
      node.classList.toggle("done", effectiveStep > 0 && (step < effectiveStep || (talkerLinked && step === 8)));
      node.classList.toggle("active", !talkerLinked && effectiveStep > 0 && step === effectiveStep);
    });
  }

  function drawScope(samples) {
    if (!scopeCanvas || !scopeCtx) return;
    const w = scopeCanvas.width;
    const h = scopeCanvas.height;
    scopeCtx.fillStyle = "#04080d";
    scopeCtx.fillRect(0, 0, w, h);

    scopeCtx.strokeStyle = "rgba(62, 240, 165, 0.14)";
    scopeCtx.lineWidth = 1;
    scopeCtx.beginPath();
    scopeCtx.moveTo(0, h / 2);
    scopeCtx.lineTo(w, h / 2);
    scopeCtx.stroke();

    scopeCtx.strokeStyle = "#3ef0a5";
    scopeCtx.lineWidth = 1.6;
    scopeCtx.beginPath();
    const n = samples.length;
    for (let i = 0; i < n; i++) {
      const x = (i / (n - 1)) * w;
      const y = h * 0.5 - Math.max(-1, Math.min(1, samples[i] * 2.2)) * (h * 0.42);
      if (i === 0) scopeCtx.moveTo(x, y);
      else scopeCtx.lineTo(x, y);
    }
    scopeCtx.stroke();
  }

  function setModemControlsLocked(locked) {
    if (btnDial) btnDial.disabled = locked;
    if (btnHangup) btnHangup.disabled = !locked;
    if (selTransport) selTransport.disabled = locked;
    if (selPhy) selPhy.disabled = locked;
    if (inpDialNumber) inpDialNumber.disabled = locked;
    if (chkPstn) chkPstn.disabled = locked;
    if (chkForceRelay) chkForceRelay.disabled = locked;
  }

  function resetModemTelemetry(bannerText = "NO CARRIER (READY)") {
    setModemControlsLocked(false);
    if (codecBadge) codecBadge.textContent = "G.711 PCMU 8kHz";
    if (statusBanner) statusBanner.textContent = bannerText;
    if (mBitrate) mBitrate.textContent = "0 bps";
    if (mBaud) mBaud.textContent = "0 baud";
    if (mTxBytes) mTxBytes.textContent = "0 B";
    if (mTxRate) mTxRate.textContent = "0 B/s";
    if (mRxBytes) mRxBytes.textContent = "0 B";
    if (mRxRate) mRxRate.textContent = "0 B/s";
    if (mLink) mLink.textContent = "IDLE";
    if (mFraming) mFraming.textContent = "V.42 LAPM • 8N1";
    if (scopeCarrier) scopeCarrier.textContent = "CARRIER: — Hz";
    if (scopePower) scopePower.textContent = "RX: -96.0 dBm0";
    if (scopeSnr) scopeSnr.textContent = "SNR: — dB";
    [ledPwr, ledV8, ledCd, ledV42, ledLink, ledTx, ledRx].forEach((l) => setLed(l, false));
    updatePhaseStrip(0, false);
    drawScope(new Float32Array(128));
  }

  function handleModemTelemetry({ client, scope, talkerLinked }) {
    drawScope(scope);

    if (statusBanner) statusBanner.textContent = client.statusLine;
    if (scopeCarrier) scopeCarrier.textContent = `CARRIER: ${client.carrierHz > 0 ? client.carrierHz.toFixed(0) : "—"} Hz`;
    if (scopePower) scopePower.textContent = `RX: ${client.rxPowerDbm0.toFixed(1)} dBm0`;
    if (scopeSnr) scopeSnr.textContent = `SNR: ${client.snrDb > 0 ? client.snrDb.toFixed(1) : "—"} dB`;

    if (mBitrate) mBitrate.textContent = `${client.bitRate.toLocaleString()} bps`;
    if (mBaud) mBaud.textContent = `${client.baudRate.toLocaleString()} baud`;
    if (mTxBytes) mTxBytes.textContent = `${client.txBytes.toLocaleString()} B`;
    if (mRxBytes) mRxBytes.textContent = `${client.rxBytes.toLocaleString()} B`;
    if (mLink) mLink.textContent = talkerLinked ? "CYBERIA" : client.phase === 7 ? "CONNECT" : client.phaseName;
    if (mFraming) mFraming.textContent = client.v42Active ? "V.42 LAPM • 8N1" : "RAW ASYNC • 8N1";

    const now = performance.now();
    const dt = (now - prevRateTime) / 1000;
    if (dt >= 0.4) {
      const txBps = Math.max(0, (client.txBytes - prevTxBytes) / dt);
      const rxBps = Math.max(0, (client.rxBytes - prevRxBytes) / dt);
      if (mTxRate) mTxRate.textContent = `${txBps.toFixed(0)} B/s`;
      if (mRxRate) mRxRate.textContent = `${rxBps.toFixed(0)} B/s`;
      setLed(ledTx, txBps > 5, true);
      setLed(ledRx, rxBps > 5, false);
      prevTxBytes = client.txBytes;
      prevRxBytes = client.rxBytes;
      prevRateTime = now;
    }

    setLed(ledPwr, true);
    setLed(ledV8, client.phase === 4 || client.v8Done, client.phase === 4);
    setLed(ledCd, client.phase >= 5 && client.phase <= 7);
    setLed(ledV42, client.v42Active);
    setLed(ledLink, talkerLinked);
    updatePhaseStrip(client.phase, talkerLinked);
  }

  // --- Transports (Internet WS vs Dial-up AudioWorklet) ---

  const wsTransport = TransportRegistry.websocket();
  const modemTransport = TransportRegistry["v34-audioworklet"]({
    onLog: modemLog,
    onTelemetry: handleModemTelemetry,
    onIceInfo: (info) => {
      if (codecBadge) {
        codecBadge.textContent = info.turnEnabled ? "PCMU 8kHz • CF TURN" : "PCMU 8kHz • WebRTC";
      }
    },
  });

  const activeTransport = () => (dialupMode ? modemTransport : wsTransport);

  const resetHiddenInput = () => {
    hiddenInput.value = " ";
    hiddenInput.setSelectionRange(1, 1);
  };
  resetHiddenInput();

  function focusTerminal() {
    if (window.getSelection()?.isCollapsed !== false) {
      hiddenInput.focus({ preventScroll: true });
    }
  }

  function renderInputLine() {
    const shown = maskInput ? "*".repeat(buffer.length) : buffer;
    const clamped = Math.max(0, Math.min(caret, shown.length));
    beforeEl.textContent = shown.slice(0, clamped);
    if (clamped < shown.length) {
      cursorEl.textContent = shown[clamped];
      afterEl.textContent = shown.slice(clamped + 1);
    } else {
      cursorEl.textContent = "\u00a0";
      afterEl.textContent = "";
    }
    viewportEl.scrollTop = viewportEl.scrollHeight;
  }

  function appendOutput(rawText) {
    const { clear, segments } = ansiParser.push(rawText);
    if (clear) {
      historyEl.textContent = "";
    }
    const frag = document.createDocumentFragment();
    let plainTail = "";
    for (const seg of segments) {
      plainTail += seg.text;
      if (seg.classes.length === 0) {
        frag.appendChild(document.createTextNode(seg.text));
      } else {
        const span = document.createElement("span");
        span.className = seg.classes.join(" ");
        span.textContent = seg.text;
        frag.appendChild(span);
      }
    }
    historyEl.appendChild(frag);
    viewportEl.scrollTop = viewportEl.scrollHeight;

    const tail = plainTail.slice(-64).toLowerCase();
    if (tail.includes("password:")) {
      maskInput = true;
    } else if (tail.trim().length > 0) {
      maskInput = false;
    }
    renderInputLine();
  }

  function submitLine() {
    const transport = activeTransport();
    if (transport.state !== "connected") return;
    const line = buffer;
    const echoed = maskInput ? "*".repeat(line.length) : line;
    buffer = "";
    caret = 0;
    appendOutput(`${echoed}\n`);
    if (!maskInput && line.trim()) {
      cmdHistory.push(line);
      if (cmdHistory.length > 100) cmdHistory.shift();
      historyIdx = cmdHistory.length;
    }
    maskInput = false;
    transport.sendBytes(encoder.encode(line + "\n"));
    renderInputLine();
  }

  function insertText(text) {
    if (activeTransport().state !== "connected") return;
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const piece = lines[i];
      if (piece) {
        buffer = buffer.slice(0, caret) + piece + buffer.slice(caret);
        caret += piece.length;
      }
      if (i < lines.length - 1) submitLine();
    }
    renderInputLine();
  }

  function syncStateUi(state, detail = "") {
    const isConnected = state === "connected";
    if (vt220Led) vt220Led.dataset.state = state;
    if (footerStatus) {
      if (dialupMode) {
        footerStatus.textContent = isConnected
          ? `Dial-up ${detail || "CONNECT"} (AudioWorklet)`
          : state === "connecting"
            ? `Dialing ${detail || "…"}`
            : "Dial-up ready (click ATDT DIAL)";
      } else {
        footerStatus.textContent = isConnected
          ? "Connected to /nuts/ws"
          : state === "connecting"
            ? "Connecting…"
            : "Disconnected";
      }
    }
    if (winStatusText) {
      winStatusText.textContent = isConnected
        ? dialupMode ? (detail || "CONNECT") : "TCP Connected"
        : state === "connecting"
          ? "Dialing…"
          : dialupMode ? "NO CARRIER" : "Offline";
    }
    if (connectBtn) {
      connectBtn.textContent = isConnected ? "Disconnect" : state === "connecting" ? "Connecting…" : "Connect";
      connectBtn.disabled = state === "connecting";
    }
    if (winMenuConn) {
      winMenuConn.innerHTML = isConnected
        ? dialupMode ? "<u>H</u>angup (ATH)" : "<u>D</u>isconnect"
        : dialupMode ? "<u>D</u>ial (ATDT)" : "<u>C</u>onnect";
    }
    if (winMenuDialup) {
      winMenuDialup.innerHTML = dialupMode ? "<u>M</u>odem: On" : "<u>M</u>odem: Off";
    }
  }

  function wireTransportEvents(transport, isModem) {
    transport.onBytes((bytes) => {
      if (dialupMode !== isModem) return;
      appendOutput(decoder.decode(bytes, { stream: true }));
    });

    transport.onControl((msg) => {
      if (dialupMode !== isModem || !msg || typeof msg !== "object") return;
      if (msg.type === "pong" && pingSentAt > 0) {
        const rtt = Math.max(1, Math.round(performance.now() - pingSentAt));
        pingSentAt = 0;
        if (winStatusText) winStatusText.textContent = `PING reply: ${rtt}ms`;
        appendOutput(`~FT[Trumpet PING] Reply from /nuts/ws: time=${rtt}ms~RS\n`);
      }
    });

    transport.onStateChange((state, detail) => {
      if (dialupMode !== isModem) return;
      syncStateUi(state, detail);
      if (state === "connected") {
        focusTerminal();
      } else if (state === "disconnected") {
        buffer = "";
        caret = 0;
        if (isModem) {
          resetModemTelemetry("NO CARRIER (HUNG UP)");
          appendOutput("\nNO CARRIER\n");
        } else {
          appendOutput("\n[Disconnected. Click Connect to reconnect.]\n");
        }
      }
    });
  }

  wireTransportEvents(wsTransport, false);
  wireTransportEvents(modemTransport, true);

  function startModemDial() {
    if (!dialupMode) setDialupMode(true);
    if (modemTransport.state !== "disconnected") return;
    prevTxBytes = 0;
    prevRxBytes = 0;
    prevRateTime = performance.now();
    setModemControlsLocked(true);
    setLed(ledPwr, true);

    const dialNumber = inpDialNumber?.value.trim() || "218417000";
    ansiParser.reset();
    historyEl.textContent = "";
    appendOutput(`ATDT ${dialNumber}\n`);

    void modemTransport.connect({
      mode: selTransport?.value === "webrtc" ? "webrtc" : "loopback",
      phyType: Number(selPhy?.value ?? 0),
      dialNumber,
      enablePstn: chkPstn ? chkPstn.checked : true,
      signalingUrl: inpSigUrl?.value.trim() || "wss://modembank.maneki.net/signal",
      forceRelay: chkForceRelay ? chkForceRelay.checked : false,
      speakerEnabled: chkSpeaker ? chkSpeaker.checked : true,
      volume: Number(rngVolume?.value ?? 35),
    });
  }

  function hangupModem() {
    modemTransport.disconnect();
    resetModemTelemetry("NO CARRIER (HUNG UP)");
  }

  function setMode(mode) {
    const next = mode === "win31" ? "win31" : "ciist";
    document.body.dataset.mode = next;
    for (const btn of modeButtons) {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-set-mode") === next));
    }
    focusTerminal();
  }

  function setDialupMode(enabled) {
    const next = Boolean(enabled);
    if (next === dialupMode && document.body.dataset.dialup === String(next)) return;

    // Cleanly tear down the previous link so Dial-up never piggybacks on Internet WS
    if (next) {
      wsTransport.disconnect();
    } else {
      modemTransport.disconnect();
      resetModemTelemetry("NO CARRIER (READY)");
    }

    dialupMode = next;
    document.body.dataset.dialup = String(next);
    for (const btn of dialupButtons) {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-set-dialup") === String(next)));
    }

    buffer = "";
    caret = 0;
    ansiParser.reset();
    historyEl.textContent = "";
    syncStateUi("disconnected");

    if (next) {
      drawScope(new Float32Array(128));
      updatePhaseStrip(0, false);
      appendOutput("ATZ\nOK\n~FTDial-up modem ready. Pick modulation & click ATDT DIAL to call Cyberia.~RS\n");
    } else {
      wsTransport.connect();
    }
  }

  screenEl.addEventListener("pointerup", focusTerminal);
  screenEl.addEventListener("focus", focusTerminal);

  hiddenInput.addEventListener("keydown", (ev) => {
    if (ev.isComposing || composing) return;
    const ctrl = ev.ctrlKey && !ev.altKey && !ev.metaKey;
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "c" && !window.getSelection()?.isCollapsed) {
      return;
    }

    let handled = true;
    if (ev.key === "Enter") {
      submitLine();
    } else if (ev.key === "Backspace") {
      if (caret > 0) {
        buffer = buffer.slice(0, caret - 1) + buffer.slice(caret);
        caret--;
      }
    } else if (ev.key === "Delete") {
      if (caret < buffer.length) {
        buffer = buffer.slice(0, caret) + buffer.slice(caret + 1);
      }
    } else if (ev.key === "ArrowLeft") {
      caret = Math.max(0, caret - 1);
    } else if (ev.key === "ArrowRight") {
      caret = Math.min(buffer.length, caret + 1);
    } else if (ev.key === "Home" || (ctrl && ev.key.toLowerCase() === "a")) {
      caret = 0;
    } else if (ev.key === "End" || (ctrl && ev.key.toLowerCase() === "e")) {
      caret = buffer.length;
    } else if (ctrl && ev.key.toLowerCase() === "u") {
      buffer = buffer.slice(caret);
      caret = 0;
    } else if (ctrl && ev.key.toLowerCase() === "k") {
      buffer = buffer.slice(0, caret);
    } else if (ctrl && ev.key.toLowerCase() === "w") {
      const before = buffer.slice(0, caret).replace(/\s+$/, "");
      const cut = before.lastIndexOf(" ") + 1;
      buffer = buffer.slice(0, cut) + buffer.slice(caret);
      caret = cut;
    } else if (ctrl && ev.key.toLowerCase() === "c") {
      buffer = "";
      caret = 0;
      appendOutput("^C\n");
    } else if (ctrl && ev.key.toLowerCase() === "l") {
      historyEl.textContent = "";
    } else if (ev.key === "ArrowUp") {
      if (cmdHistory.length > 0 && historyIdx > 0) {
        historyIdx--;
        buffer = cmdHistory[historyIdx];
        caret = buffer.length;
      }
    } else if (ev.key === "ArrowDown") {
      if (historyIdx < cmdHistory.length - 1) {
        historyIdx++;
        buffer = cmdHistory[historyIdx];
      } else {
        historyIdx = cmdHistory.length;
        buffer = "";
      }
      caret = buffer.length;
    } else {
      handled = false;
    }

    if (handled) {
      ev.preventDefault();
      resetHiddenInput();
      renderInputLine();
    }
  });

  hiddenInput.addEventListener("paste", (ev) => {
    ev.preventDefault();
    insertText(ev.clipboardData?.getData("text/plain") ?? "");
    resetHiddenInput();
  });

  const consumeHidden = () => {
    const text = hiddenInput.value.startsWith(" ") ? hiddenInput.value.slice(1) : hiddenInput.value;
    if (text) insertText(text);
    resetHiddenInput();
  };

  hiddenInput.addEventListener("compositionstart", () => { composing = true; });
  hiddenInput.addEventListener("compositionend", () => { composing = false; consumeHidden(); });
  hiddenInput.addEventListener("input", (ev) => {
    if (composing || ev.isComposing) return;
    if (ev.inputType === "deleteContentBackward") {
      if (caret > 0) {
        buffer = buffer.slice(0, caret - 1) + buffer.slice(caret);
        caret--;
      }
      resetHiddenInput();
      renderInputLine();
    } else {
      consumeHidden();
    }
  });

  function toggleConnection() {
    if (dialupMode) {
      if (modemTransport.state !== "disconnected") hangupModem();
      else startModemDial();
    } else {
      if (wsTransport.state === "connected") wsTransport.disconnect();
      else wsTransport.connect();
    }
  }

  connectBtn?.addEventListener("click", toggleConnection);
  winMenuConn?.addEventListener("click", toggleConnection);
  winIconTrumpet?.addEventListener("click", () => {
    if (dialupMode) {
      if (modemTransport.state === "disconnected") startModemDial();
    } else if (wsTransport.state !== "connected") {
      wsTransport.connect();
    }
    focusTerminal();
  });

  for (const btn of modeButtons) {
    btn.addEventListener("click", () => setMode(btn.getAttribute("data-set-mode")));
  }
  for (const btn of dialupButtons) {
    btn.addEventListener("click", () => setDialupMode(btn.getAttribute("data-set-dialup") === "true"));
  }
  winIconCiist?.addEventListener("click", () => setMode("ciist"));
  winMenuCiist?.addEventListener("click", () => setMode("ciist"));
  winIconDialup?.addEventListener("click", () => setDialupMode(!dialupMode));
  winMenuDialup?.addEventListener("click", () => setDialupMode(!dialupMode));

  winMenuClear?.addEventListener("click", () => {
    historyEl.textContent = "";
    focusTerminal();
  });

  winIconPing?.addEventListener("click", () => {
    if (dialupMode) {
      appendOutput("~FY[Trumpet PING] In Dial-up mode, use the Modem Telemetry panel for SNR & carrier metrics.~RS\n");
      return;
    }
    if (wsTransport.state !== "connected") {
      if (winStatusText) winStatusText.textContent = "Connect first";
      return;
    }
    pingSentAt = performance.now();
    wsTransport.sendControl({ type: "ping" });
  });

  // Left WebModem Panel listeners
  selTransport?.addEventListener("change", () => {
    webrtcConfigDiv?.classList.toggle("modem-hidden", selTransport.value !== "webrtc");
  });
  btnDial?.addEventListener("click", startModemDial);
  btnHangup?.addEventListener("click", hangupModem);
  chkSpeaker?.addEventListener("change", () => {
    modemTransport.configure({ speakerEnabled: chkSpeaker.checked });
  });
  rngVolume?.addEventListener("input", () => {
    modemTransport.configure({ volume: Number(rngVolume.value) });
  });

  window.addEventListener("pagehide", () => {
    wsTransport.disconnect();
    modemTransport.disconnect();
  });

  // Boot
  webrtcConfigDiv?.classList.toggle("modem-hidden", selTransport?.value !== "webrtc");
  drawScope(new Float32Array(128));
  updatePhaseStrip(0, false);
  modemLog("DialupRTC softmodem ready. Pick transport & PHY, then click ATDT DIAL.");
  renderInputLine();

  if (dialupMode) {
    document.body.dataset.dialup = "true";
    for (const btn of dialupButtons) {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-set-dialup") === "true"));
    }
    syncStateUi("disconnected");
    appendOutput("ATZ\nOK\n~FTDial-up modem ready. Pick modulation & click ATDT DIAL to call Cyberia.~RS\n");
  } else {
    document.body.dataset.dialup = "false";
    for (const btn of dialupButtons) {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-set-dialup") === "false"));
    }
    wsTransport.connect();
  }
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initBrowserApp);
  } else {
    initBrowserApp();
  }
}
