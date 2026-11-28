import { PacketRadioAudio } from "./nuts-crt.js";

const gwStatusEl = document.getElementById("gw-status");
const freqLabelEl = document.getElementById("freq-label");
const nodesGridEl = document.getElementById("nodes-grid");
const eventLogEl = document.getElementById("event-log");
const audioToggleBtn = document.getElementById("audio-toggle");
const audioTestBtn = document.getElementById("audio-test");
const clearLogBtn = document.getElementById("clear-log");

const radioAudio = new PacketRadioAudio();
let txTimer = null;

function appendLog(tag, message) {
  if (!eventLogEl) return;
  const row = document.createElement("div");
  row.className = "log-entry";
  const ts = document.createElement("span");
  ts.className = "ts";
  ts.textContent = new Date().toLocaleTimeString();
  const badge = document.createElement("span");
  badge.className = "tag";
  badge.textContent = `[${tag}]`;
  row.append(ts, badge, document.createTextNode(message));
  eventLogEl.appendChild(row);
  eventLogEl.scrollTop = eventLogEl.scrollHeight;
}

function renderStatus(payload) {
  const nodes = Array.isArray(payload.nodes) ? payload.nodes : [];
  const online = Boolean(payload.gatewayOnline) || nodes.length > 0;
  if (gwStatusEl) {
    gwStatusEl.dataset.state = online ? "online" : "standby";
    gwStatusEl.textContent = online
      ? `Gateway online (${nodes.length} node${nodes.length === 1 ? "" : "s"})`
      : "Gateway standby";
  }
  if (freqLabelEl && payload.frequencyMhz) {
    freqLabelEl.textContent = `${payload.frequencyMhz} MHz EU868`;
  }
  if (!nodesGridEl) return;
  nodesGridEl.textContent = "";

  if (nodes.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-state";
    empty.textContent = online
      ? "Gateway connected on /nuts/mesh — awaiting ATECC608A node handshake."
      : "No MeshCore LoRa nodes currently authenticated.";
    nodesGridEl.appendChild(empty);
    return;
  }

  for (const node of nodes) {
    const card = document.createElement("article");
    card.className = "node-card";

    const head = document.createElement("div");
    head.className = "node-card-head";
    const call = document.createElement("span");
    call.className = "node-callsign";
    call.textContent = node.callsign;
    const room = document.createElement("span");
    room.className = "node-room";
    room.textContent = `#${node.room}`;
    head.append(call, room);

    const fp = document.createElement("div");
    fp.className = "node-fp";
    fp.textContent = `ATECC608A P-256 · ${node.pubkey_fp}`;

    const metrics = document.createElement("div");
    metrics.className = "node-metrics";
    metrics.textContent = `RSSI ${node.rssi} dBm  ·  SNR ${node.snr} dB  ·  ${node.hops} hop${node.hops === 1 ? "" : "s"}`;

    card.append(head, fp, metrics);
    nodesGridEl.appendChild(card);
  }
}

function handleEvent(event) {
  if (gwStatusEl) {
    if (txTimer) clearTimeout(txTimer);
    gwStatusEl.dataset.state = "tx";
    txTimer = setTimeout(() => {
      gwStatusEl.dataset.state = "online";
    }, 650);
  }
  if (event.kind === "smail") {
    appendLog("SMAIL", `${event.callsign} synced store-and-forward .smail`);
    radioAudio.play("smail");
  } else if (event.kind === "tx") {
    appendLog("LORA RX", `${event.callsign}: ${event.preview ?? ""}`);
    radioAudio.play("tx");
  } else if (event.kind === "join") {
    appendLog("AUTH OK", `${event.callsign} verified via ATECC608A (${event.rssi ?? "?"} dBm, SNR ${event.snr ?? "?"} dB)`);
    radioAudio.play("join");
  } else if (event.kind === "leave") {
    appendLog("LEAVE", `${event.callsign} disconnected from /nuts/mesh`);
  }
}

function connectMonitor() {
  const url = new URL("/nuts/monitor", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(url);

  ws.addEventListener("open", () => {
    appendLog("LINK", "Connected to /nuts/monitor");
  });

  ws.addEventListener("message", (ev) => {
    if (typeof ev.data !== "string") return;
    try {
      const msg = JSON.parse(ev.data);
      if (msg.type === "radio_status") renderStatus(msg);
      else if (msg.type === "radio_event") handleEvent(msg);
    } catch {
      // ignore
    }
  });

  ws.addEventListener("close", () => {
    if (gwStatusEl) {
      gwStatusEl.dataset.state = "standby";
      gwStatusEl.textContent = "Reconnecting…";
    }
    setTimeout(connectMonitor, 2500);
  });
}

audioToggleBtn?.addEventListener("click", () => {
  const next = !radioAudio.enabled;
  radioAudio.setEnabled(next);
  audioToggleBtn.setAttribute("aria-pressed", String(next));
  audioToggleBtn.textContent = `Squelch Audio: ${next ? "ON" : "MUTED"}`;
});

audioTestBtn?.addEventListener("click", () => {
  radioAudio.setEnabled(true);
  if (audioToggleBtn) {
    audioToggleBtn.setAttribute("aria-pressed", "true");
    audioToggleBtn.textContent = "Squelch Audio: ON";
  }
  radioAudio.play("smail");
});

clearLogBtn?.addEventListener("click", () => {
  if (eventLogEl) eventLogEl.textContent = "";
});

connectMonitor();
