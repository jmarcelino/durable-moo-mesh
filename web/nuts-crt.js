/**
 * durable-nuts :: 1996 VT100/CRT Terminal & MeshCore Radio Monitor
 *
 * Modular architecture:
 *   1. NUTS 3.3.3 tilde color code (~OL, ~FR, ~FG, ...) + ANSI SGR parser
 *   2. TransportAdapter abstraction:
 *        - WebSocketTransport (active, connects to /nuts/ws)
 *        - V34ModemAudioWorkletTransport (clean extension point for completely-nuts)
 *   3. WebAudio 1-bit packet-radio squelch/chirp synthesizer for LoRa activity
 */

// ---------------------------------------------------------------------------
// 1. NUTS 3.3.3 Tilde Color Code & ANSI SGR Parser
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

/**
 * Convert NUTS 3.3.3 tilde codes (~OL, ~FR, ~FG, ~RS, etc.) into standard ANSI SGR sequences.
 */
export function nutsTildeToAnsi(text) {
  return text.replace(/~([A-Z]{2})/g, (match, code) => NUTS_TILDE_TO_ANSI[code] ?? match);
}

/**
 * Parse text containing NUTS tilde codes and/or ANSI SGR escapes into styled segments.
 */
export function parseAnsiSegments(input) {
  const ansiText = nutsTildeToAnsi(input);
  const state = { bold: false, underline: false, blink: false, reverse: false, fg: "", bg: "" };
  const segments = [];
  const tokenRe = /\x1b\[([0-9;]*)m/g;

  const currentClasses = () => {
    const cls = [];
    if (state.bold) cls.push("ansi-bold");
    if (state.underline) cls.push("ansi-underline");
    if (state.blink) cls.push("ansi-blink");
    if (state.reverse) cls.push("ansi-reverse");
    if (state.fg) cls.push(state.fg);
    if (state.bg) cls.push(state.bg);
    return cls;
  };

  let lastIndex = 0;
  let match;
  while ((match = tokenRe.exec(ansiText)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ text: ansiText.slice(lastIndex, match.index), classes: currentClasses() });
    }
    const params = match[1] === "" ? [0] : match[1].split(";").map((n) => Number.parseInt(n, 10));
    for (const p of params) {
      if (p === 0) {
        state.bold = false;
        state.underline = false;
        state.blink = false;
        state.reverse = false;
        state.fg = "";
        state.bg = "";
      } else if (p === 1) state.bold = true;
      else if (p === 4) state.underline = true;
      else if (p === 5) state.blink = true;
      else if (p === 7) state.reverse = true;
      else if (FG_SGR_MAP[p]) state.fg = FG_SGR_MAP[p];
      else if (BG_SGR_MAP[p]) state.bg = BG_SGR_MAP[p];
    }
    lastIndex = tokenRe.lastIndex;
  }

  if (lastIndex < ansiText.length) {
    segments.push({ text: ansiText.slice(lastIndex), classes: currentClasses() });
  }
  return segments;
}

// ---------------------------------------------------------------------------
// 2. Modular Byte-Stream TransportAdapter Layer
// ---------------------------------------------------------------------------

/**
 * Base TransportAdapter contract for durable-nuts byte streams.
 * Implementations pipe raw Uint8Array bytes between the CRT terminal and a
 * backend link (WebSocket now; V.34 AudioWorklet softmodem in completely-nuts).
 */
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

  sendControl(_payload) {
    // Optional for raw byte-only transports (such as V.34 AudioWorklet)
  }
}

/**
 * Direct same-origin WebSocket byte-stream transport for /nuts/ws.
 */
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
          const parsed = JSON.parse(event.data);
          this._emitControl(parsed);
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

/**
 * Extension point for the upcoming `completely-nuts` branch:
 * Pipes raw async UART bytes modulated/demodulated via an in-browser V.34
 * AudioWorklet softmodem into /nuts/ws?raw=1.
 */
export class V34ModemAudioWorkletTransport extends TransportAdapter {
  constructor(options = {}) {
    super("V34ModemAudioWorkletTransport");
    this.options = options;
  }

  connect() {
    this._setState("error", "V.34 AudioWorklet softmodem ships in the completely-nuts branch.");
  }

  disconnect() {
    this._setState("disconnected");
  }

  sendBytes(_bytes) {
    return false;
  }
}

export const TransportRegistry = Object.freeze({
  websocket: () => new WebSocketTransport("/nuts/ws"),
  "v34-audioworklet": () => new V34ModemAudioWorkletTransport(),
});

// ---------------------------------------------------------------------------
// 3. WebAudio 1-Bit Packet-Radio Squelch / Chirp Synthesizer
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
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume();
    }
  }

  setEnabled(on) {
    this.enabled = Boolean(on);
    if (this.enabled) this.unlock();
  }

  /**
   * Synthesize a crisp 1-bit AFSK packet chirp + short squelch noise tail.
   * @param {"tx" | "smail" | "join"} kind
   */
  play(kind = "tx") {
    if (!this.enabled) return;
    this.unlock();
    if (!this.ctx || this.ctx.state !== "running") return;

    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = "square"; // authentic 1-bit packet-radio timbre

    const freqs =
      kind === "smail"
        ? [1200, 2200, 1200, 2200, 1800, 2400]
        : kind === "join"
          ? [1200, 1800, 2200]
          : [1200, 2200, 1200, 2200];

    const stepSec = 0.022;
    freqs.forEach((f, idx) => {
      osc.frequency.setValueAtTime(f, now + idx * stepSec);
    });

    const toneEnd = now + freqs.length * stepSec;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.055, now + 0.005);
    gain.gain.setValueAtTime(0.05, toneEnd - 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, toneEnd + 0.02);

    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(toneEnd + 0.025);

    // Short 1-bit FM squelch tail burst (filtered noise)
    const tailLen = Math.floor(this.ctx.sampleRate * 0.04);
    const noiseBuf = this.ctx.createBuffer(1, tailLen, this.ctx.sampleRate);
    const data = noiseBuf.getChannelData(0);
    for (let i = 0; i < tailLen; i++) {
      data[i] = Math.random() > 0.5 ? 1 : -1;
    }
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
// 4. Browser Terminal Controller (only attaches when running in DOM)
// ---------------------------------------------------------------------------

function initBrowserApp() {
  const outputEl = document.getElementById("crt-output");
  const formEl = document.getElementById("crt-form");
  const inputEl = document.getElementById("crt-input");
  const sendBtn = document.getElementById("crt-send");
  const connectBtn = document.getElementById("connect-btn");
  const connStatusEl = document.getElementById("conn-status");
  const transportLabelEl = document.getElementById("transport-label");
  const phosphorSelect = document.getElementById("phosphor-select");
  const radioLedEl = document.getElementById("radio-led");
  const radioGwLabelEl = document.getElementById("radio-gw-label");
  const radioTickerEl = document.getElementById("radio-event-ticker");
  const radioNodesEl = document.getElementById("radio-nodes");
  const audioToggleBtn = document.getElementById("audio-toggle-btn");
  const audioTestBtn = document.getElementById("audio-test-btn");

  if (!outputEl || !formEl || !inputEl) return;

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const radioAudio = new PacketRadioAudio();
  const transport = TransportRegistry.websocket();

  const history = [];
  let historyIdx = -1;
  let maskNextInput = false;
  let txLedTimer = null;

  function appendCrtText(rawText) {
    const normalized = rawText.replace(/\r\n/g, "\n");
    const frag = document.createDocumentFragment();
    for (const seg of parseAnsiSegments(normalized)) {
      if (seg.classes.length === 0) {
        frag.appendChild(document.createTextNode(seg.text));
      } else {
        const span = document.createElement("span");
        span.className = seg.classes.join(" ");
        span.textContent = seg.text;
        frag.appendChild(span);
      }
    }
    outputEl.appendChild(frag);
    outputEl.scrollTop = outputEl.scrollHeight;

    // Mask password entry when NUTS prompts for password
    const tail = normalized.slice(-64).toLowerCase();
    if (tail.includes("password:")) {
      maskNextInput = true;
      inputEl.type = "password";
    } else if (tail.trim().length > 0 && !tail.includes("password:")) {
      maskNextInput = false;
      inputEl.type = "text";
    }
  }

  function renderRadioStatus(payload) {
    const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
    const gwOnline = Boolean(payload.gatewayOnline) || nodes.length > 0;
    const freq = payload.frequencyMhz ?? 868.1;

    radioLedEl.dataset.state = gwOnline ? "online" : "standby";
    radioGwLabelEl.textContent = `${freq}MHz EU868 · ${gwOnline ? "GATEWAY ONLINE" : "STANDBY"} (${nodes.length} node${nodes.length === 1 ? "" : "s"})`;

    radioNodesEl.textContent = "";
    if (nodes.length === 0) {
      const empty = document.createElement("span");
      empty.className = "radio-empty";
      empty.textContent = gwOnline
        ? "Gateway connected on /nuts/mesh — awaiting ATECC608A node handshake…"
        : "No MeshCore LoRa nodes active on /nuts/mesh.";
      radioNodesEl.appendChild(empty);
      return;
    }

    for (const node of nodes) {
      const chip = document.createElement("div");
      chip.className = "node-chip";

      const cs = document.createElement("span");
      cs.className = "callsign";
      cs.textContent = node.callsign;

      const ecc = document.createElement("span");
      ecc.className = "ecc-tag";
      ecc.textContent = `ATECC608A:${String(node.pubkey_fp || "").slice(0, 8)}`;

      const metrics = document.createElement("span");
      metrics.className = "metric";
      metrics.textContent = `RSSI ${node.rssi}dBm · SNR ${node.snr}dB · ${node.hops}h`;

      const room = document.createElement("span");
      room.className = "room-tag";
      room.textContent = `[${node.room}]`;

      chip.append(cs, ecc, metrics, room);
      radioNodesEl.appendChild(chip);
    }
  }

  function handleRadioEvent(event) {
    if (txLedTimer) clearTimeout(txLedTimer);
    radioLedEl.dataset.state = "tx";
    txLedTimer = setTimeout(() => {
      radioLedEl.dataset.state = "online";
    }, 650);

    if (event.kind === "smail") {
      radioTickerEl.textContent = `SMAIL packet synced for ${event.callsign} (ATECC608A verified)`;
      radioAudio.play("smail");
    } else if (event.kind === "tx") {
      radioTickerEl.textContent = `LoRa RX from ${event.callsign}: ${event.preview ?? ""}`;
      radioAudio.play("tx");
    } else if (event.kind === "join") {
      radioTickerEl.textContent = `${event.callsign} authenticated via ATECC608A (${event.rssi ?? "?"}dBm, SNR ${event.snr ?? "?"}dB)`;
      radioAudio.play("join");
    } else if (event.kind === "leave") {
      radioTickerEl.textContent = `${event.callsign} disconnected from MeshCore gateway`;
    }
  }

  transport.onBytes((bytes) => {
    appendCrtText(decoder.decode(bytes, { stream: true }));
  });

  transport.onControl((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "radio_status") renderRadioStatus(msg);
    else if (msg.type === "radio_event") handleRadioEvent(msg);
  });

  transport.onStateChange((state, detail) => {
    const isConnected = state === "connected";
    connStatusEl.textContent = state.toUpperCase() + (detail ? ` (${detail})` : "");
    transportLabelEl.textContent = transport.name;
    inputEl.disabled = !isConnected;
    sendBtn.disabled = !isConnected;
    connectBtn.textContent = isConnected ? "Disconnect" : state === "connecting" ? "Connecting…" : "Connect";
    connectBtn.disabled = state === "connecting";

    if (isConnected) {
      inputEl.focus();
    } else if (state === "disconnected") {
      appendCrtText("\n~FY[NO CARRIER — Click Connect to dial RCCN again.]~RS\n");
    }
  });

  function sendCommand(line) {
    if (transport.state !== "connected") return;
    radioAudio.unlock();
    const echo = maskNextInput ? "*".repeat(Math.min(line.length, 16)) : line;
    appendCrtText(`~FY>~RS ${echo}\n`);
    if (!maskNextInput && line.trim()) {
      history.push(line);
      if (history.length > 100) history.shift();
      historyIdx = history.length;
    }
    maskNextInput = false;
    inputEl.type = "text";
    transport.sendBytes(encoder.encode(line + "\n"));
  }

  formEl.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const line = inputEl.value;
    inputEl.value = "";
    sendCommand(line);
  });

  inputEl.addEventListener("keydown", (ev) => {
    if (ev.key === "ArrowUp") {
      if (history.length === 0) return;
      ev.preventDefault();
      historyIdx = Math.max(0, historyIdx - 1);
      inputEl.value = history[historyIdx] ?? "";
    } else if (ev.key === "ArrowDown") {
      if (history.length === 0) return;
      ev.preventDefault();
      historyIdx = Math.min(history.length, historyIdx + 1);
      inputEl.value = history[historyIdx] ?? "";
    } else if (ev.ctrlKey && ev.key.toLowerCase() === "l") {
      ev.preventDefault();
      outputEl.textContent = "";
    }
  });

  connectBtn.addEventListener("click", () => {
    radioAudio.unlock();
    if (transport.state === "connected") transport.disconnect();
    else transport.connect();
  });

  phosphorSelect.addEventListener("change", () => {
    document.body.dataset.phosphor = phosphorSelect.value;
  });

  audioToggleBtn.addEventListener("click", () => {
    const next = !radioAudio.enabled;
    radioAudio.setEnabled(next);
    audioToggleBtn.setAttribute("aria-pressed", String(next));
    audioToggleBtn.textContent = `Squelch Audio: ${next ? "ON" : "MUTED"}`;
  });

  audioTestBtn.addEventListener("click", () => {
    radioAudio.setEnabled(true);
    audioToggleBtn.setAttribute("aria-pressed", "true");
    audioToggleBtn.textContent = "Squelch Audio: ON";
    radioAudio.play("smail");
  });

  for (const btn of document.querySelectorAll(".quick-cmd")) {
    btn.addEventListener("click", () => {
      const cmd = btn.getAttribute("data-cmd");
      if (cmd && transport.state === "connected") sendCommand(cmd);
    });
  }

  window.addEventListener("pagehide", () => transport.disconnect());

  appendCrtText("~OL~FTATDT RCCN-1996.FCCN.PT:3333~RS\n~FYCONNECT 33600/V.34/ARQ -> /nuts/ws~RS\n\n");
  transport.connect();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initBrowserApp);
  } else {
    initBrowserApp();
  }
}
