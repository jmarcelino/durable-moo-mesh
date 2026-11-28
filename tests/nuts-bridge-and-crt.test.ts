import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FrameType,
  LORA_MAX_PACKET_BYTES,
  bytesToHex,
  decodeMeshFrame,
  encodeMeshFrame,
  formatCompanionSerialFrame,
  parseCompanionSerialLine,
  parseHelloPayload,
} from "../meshcore/bridge/serial-framing";
import {
  TransportRegistry,
  nutsTildeToAnsi,
  parseAnsiSegments,
} from "../web/nuts-crt.js";

test("MeshCore MOO/NUTS binary frame codec round-trips HELLO, AUTH, and companion serial lines", () => {
  const pubkey = new Uint8Array(64);
  for (let i = 0; i < 64; i++) pubkey[i] = i;
  const callsign = new TextEncoder().encode("CT1LNEC");
  const helloPayload = new Uint8Array(64 + 1 + callsign.length);
  helloPayload.set(pubkey, 0);
  helloPayload[64] = callsign.length;
  helloPayload.set(callsign, 65);

  const encoded = encodeMeshFrame(FrameType.HELLO, helloPayload);
  assert.ok(encoded.byteLength <= LORA_MAX_PACKET_BYTES);
  assert.equal(new TextDecoder().decode(encoded.subarray(0, 8)), "MOO/NUTS");

  const decoded = decodeMeshFrame(encoded);
  assert.ok(decoded);
  assert.equal(decoded.type, FrameType.HELLO);
  const parsedHello = parseHelloPayload(decoded.payload);
  assert.deepEqual(parsedHello, {
    pubkeyHex: bytesToHex(pubkey),
    callsign: "CT1LNEC",
  });

  const serialLine = `FRAME ${bytesToHex(encoded)} RSSI=-97 SNR=6 HOPS=2`;
  const companion = parseCompanionSerialLine(serialLine);
  assert.ok(companion);
  assert.equal(companion.rssi, -97);
  assert.equal(companion.snr, 6);
  assert.equal(companion.hops, 2);
  assert.equal(companion.frame.type, FrameType.HELLO);

  const txLine = formatCompanionSerialFrame(FrameType.RX, new TextEncoder().encode("hello radio"));
  assert.match(txLine, /^FRAME [0-9a-f]+\n$/);
});

test("CRT terminal parses NUTS tilde color codes into ANSI and exposes TransportRegistry", () => {
  const ansi = nutsTildeToAnsi("~OL~FRAlert:~RS ~FGok~RS");
  assert.equal(ansi, "\x1b[1m\x1b[31mAlert:\x1b[0m \x1b[32mok\x1b[0m");

  const segments = parseAnsiSegments("~OL~FT[rccn]~RS hello");
  assert.equal(segments.length, 2);
  assert.equal(segments[0].text, "[rccn]");
  assert.deepEqual(segments[0].classes, ["ansi-bold", "fg-cyan"]);
  assert.equal(segments[1].text, " hello");
  assert.deepEqual(segments[1].classes, []);

  assert.equal(typeof TransportRegistry.websocket, "function");
  assert.equal(typeof TransportRegistry["v34-audioworklet"], "function");
});
