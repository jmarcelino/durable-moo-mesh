#!/usr/bin/env bun
/**
 * durable-nuts :: MeshCore USB Serial-to-WebSocket Bridge
 *
 * Bridges a USB-tethered MeshCore companion RAK4631 node (emitting/accepting
 * MOO/NUTS companion frames over serial) to wss://<worker>/nuts/mesh,
 * handling ATECC608A HELLO -> CHALLENGE -> AUTH handshakes and RSSI/SNR/hop telemetry.
 *
 * Usage:
 *   bun run bridge.ts --port /dev/tty.usbmodem14101 --url wss://durable-moo.example.workers.dev/nuts/mesh
 *   bun run bridge.ts --simulate --callsign CT1RCCN --url ws://127.0.0.1:8787/nuts/mesh
 */

import { createReadStream, createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import {
  FrameType,
  bytesToHex,
  formatCompanionSerialFrame,
  hexToBytes,
  parseCompanionSerialLine,
  parseHelloPayload,
} from "./serial-framing";

interface BridgeOptions {
  port: string | null;
  baud: number;
  url: string;
  simulate: boolean;
  callsign: string;
  rssi: number;
  snr: number;
  hops: number;
}

function parseArgs(argv: string[]): BridgeOptions {
  const opts: BridgeOptions = {
    port: null,
    baud: 115200,
    url: "ws://127.0.0.1:8787/nuts/mesh",
    simulate: false,
    callsign: "CT1RCCN",
    rssi: -92,
    snr: 8,
    hops: 1,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--port" && next) { opts.port = next; i++; }
    else if (arg === "--baud" && next) { opts.baud = Number.parseInt(next, 10) || 115200; i++; }
    else if (arg === "--url" && next) { opts.url = next; i++; }
    else if (arg === "--simulate") { opts.simulate = true; }
    else if (arg === "--callsign" && next) { opts.callsign = next; i++; }
    else if (arg === "--rssi" && next) { opts.rssi = Number.parseInt(next, 10) || -92; i++; }
    else if (arg === "--snr" && next) { opts.snr = Number.parseInt(next, 10) || 8; i++; }
    else if (arg === "--hops" && next) { opts.hops = Math.max(0, Number.parseInt(next, 10) || 1); i++; }
  }
  return opts;
}

async function runSimulatedAteccNode(opts: BridgeOptions): Promise<void> {
  console.log(`[bridge:sim] Generating ephemeral P-256 key (simulating ATECC608A Slot 0) for ${opts.callsign}...`);
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const rawUncompressed = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const rawPubkey64 = rawUncompressed.subarray(1, 65);
  const pubkeyHex = bytesToHex(rawPubkey64);

  console.log(`[bridge:sim] Connecting to ${opts.url} ...`);
  const ws = new WebSocket(opts.url);

  ws.addEventListener("open", () => {
    console.log(`[bridge:sim] WebSocket connected. Sending HELLO ${opts.callsign} (RSSI ${opts.rssi} dBm, SNR ${opts.snr} dB, hops ${opts.hops})`);
    ws.send(`HELLO ${pubkeyHex} ${opts.callsign} ${opts.rssi} ${opts.snr} ${opts.hops}`);
  });

  ws.addEventListener("message", async (event) => {
    const line = String(event.data).trim();
    if (line.startsWith("CHALLENGE ")) {
      const nonceHex = line.slice("CHALLENGE ".length).trim();
      const nonce = hexToBytes(nonceHex);
      const payload = new Uint8Array(nonce.length + rawPubkey64.length);
      payload.set(nonce, 0);
      payload.set(rawPubkey64, nonce.length);
      const sig = new Uint8Array(
        await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, payload),
      );
      console.log(`[bridge:sim] Signed 32-byte challenge with P-256 key -> sending AUTH`);
      ws.send(`AUTH ${bytesToHex(sig)}`);
      return;
    }
    if (line.startsWith("AUTH_OK ")) {
      console.log(`[bridge:sim] ${line} — type lines below to transmit over simulated 868MHz LoRa!`);
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.on("line", (input) => {
        const trimmed = input.trim();
        if (trimmed && ws.readyState === WebSocket.OPEN) {
          ws.send(`TX ${trimmed}`);
        }
      });
      return;
    }
    console.log(`[bridge:sim] <- ${line}`);
  });

  ws.addEventListener("close", (ev) => {
    console.log(`[bridge:sim] Disconnected (${ev.code} ${ev.reason})`);
    process.exit(0);
  });

  ws.addEventListener("error", (err) => {
    console.error("[bridge:sim] WebSocket error:", err);
  });
}

async function runSerialBridge(opts: BridgeOptions): Promise<void> {
  if (!opts.port) {
    console.error("Error: specify --port /dev/tty.usbmodem... or pass --simulate");
    process.exit(1);
  }

  console.log(`[bridge] Opening MeshCore companion serial device ${opts.port} @ ${opts.baud} baud -> ${opts.url}`);
  const serialOut = createWriteStream(opts.port, { flags: "w" });
  const serialIn = createReadStream(opts.port, { encoding: "utf8" });
  const rl = createInterface({ input: serialIn, crlfDelay: Infinity });
  const encoder = new TextEncoder();

  let ws: WebSocket | null = null;
  let backoffMs = 1000;

  function writeSerialFrame(type: FrameType, payload: Uint8Array): void {
    const line = formatCompanionSerialFrame(type, payload);
    serialOut.write(line);
  }

  function connectWs(): void {
    const current = new WebSocket(opts.url);
    ws = current;

    current.addEventListener("open", () => {
      backoffMs = 1000;
      console.log(`[bridge] Connected to ${opts.url}. Prompting RAK4631 companion for HELLO...`);
      serialOut.write("HELLO\n");
    });

    current.addEventListener("message", (event) => {
      const line = String(event.data).trim();
      if (!line) return;

      if (line.startsWith("CHALLENGE ")) {
        const nonceHex = line.slice("CHALLENGE ".length).trim();
        try {
          const nonceBytes = hexToBytes(nonceHex);
          console.log(`[bridge] Relaying 32-byte ATECC608A challenge to RAK4631`);
          writeSerialFrame(FrameType.CHALLENGE, nonceBytes);
        } catch (err) {
          console.error("[bridge] Invalid challenge nonce:", err);
        }
        return;
      }

      if (line.startsWith("AUTH_OK ")) {
        console.log(`[bridge] Hardware auth verified: ${line}`);
        writeSerialFrame(FrameType.AUTH_OK, encoder.encode(line.slice("AUTH_OK ".length).trim()));
        return;
      }

      if (line.startsWith("AUTH_ERR ")) {
        console.warn(`[bridge] Auth rejected: ${line}`);
        writeSerialFrame(FrameType.AUTH_ERR, encoder.encode(line.slice("AUTH_ERR ".length).trim()));
        return;
      }

      if (line.startsWith("RX ")) {
        const body = line.slice("RX ".length);
        writeSerialFrame(FrameType.RX, encoder.encode(body));
        return;
      }

      if (line === "PONG") return;
      console.log(`[bridge] Worker -> ${line}`);
    });

    current.addEventListener("close", () => {
      if (ws === current) ws = null;
      console.warn(`[bridge] WebSocket closed. Reconnecting in ${backoffMs}ms...`);
      setTimeout(connectWs, backoffMs);
      backoffMs = Math.min(backoffMs * 2, 30_000);
    });

    current.addEventListener("error", (err) => {
      console.error("[bridge] WebSocket error:", err);
    });
  }

  rl.on("line", (line) => {
    const parsed = parseCompanionSerialLine(line);
    if (!parsed) {
      if (line.trim()) console.log(`[rak4631] ${line.trim()}`);
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      console.warn("[bridge] Dropping LoRa frame while WebSocket is disconnected");
      return;
    }

    const { frame, rssi, snr, hops } = parsed;
    if (frame.type === FrameType.HELLO) {
      const hello = parseHelloPayload(frame.payload);
      if (!hello) return;
      console.log(`[bridge] HELLO from ${hello.callsign} (RSSI ${rssi} dBm, SNR ${snr} dB, hops ${hops})`);
      ws.send(`HELLO ${hello.pubkeyHex} ${hello.callsign} ${rssi} ${snr} ${hops}`);
    } else if (frame.type === FrameType.AUTH && frame.payload.byteLength === 64) {
      const sigHex = bytesToHex(frame.payload);
      console.log(`[bridge] Relaying 64-byte ATECC608A (R||S) signature -> Worker`);
      ws.send(`AUTH ${sigHex}`);
    } else if (frame.type === FrameType.TX) {
      const text = new TextDecoder().decode(frame.payload);
      ws.send(`TX ${text}`);
    }
  });

  connectWs();
}

const opts = parseArgs(process.argv.slice(2));
if (opts.simulate) {
  void runSimulatedAteccNode(opts);
} else {
  void runSerialBridge(opts);
}
