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
import { readFileSync } from "node:fs";
import {
  AnsiStreamParser,
  TransportRegistry,
  nutsTildeToAnsi,
  parseAnsiSegments,
} from "../web/nuts-crt.js";
import { forcePcmuOnlySdp } from "../web/modem/sdp-pcmu.js";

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
  const modem = TransportRegistry["v34-audioworklet"]();
  assert.equal(modem.name, "V34ModemAudioWorkletTransport");
  assert.equal(modem.state, "disconnected");
});

test("WebModem SDP munging forces strict G.711 PCMU/8000 (PT 0) and strips Opus", () => {
  const sampleSdp = [
    "v=0",
    "o=- 1 2 IN IP4 127.0.0.1",
    "s=-",
    "m=audio 9 UDP/TLS/RTP/SAVPF 111 0 8",
    "a=rtpmap:111 opus/48000/2",
    "a=rtpmap:0 PCMU/8000",
    "a=rtpmap:8 PCMA/8000",
    "",
  ].join("\r\n");

  const munged = forcePcmuOnlySdp(sampleSdp);
  assert.equal(munged.pcmuPayloadType, "0");
  assert.match(munged.sdp, /m=audio 9 UDP\/TLS\/RTP\/SAVPF 0\r\n/);
  assert.match(munged.sdp, /a=rtpmap:0 PCMU\/8000\r\n/);
  assert.match(munged.sdp, /a=ptime:20\r\n/);
  assert.ok(!munged.sdp.includes("opus"));
  assert.ok(munged.strippedCodecs.some((c: string) => c.includes("opus")));
});

test("AnsiStreamParser handles CYBERIA.ans split into tiny modem-sized chunks without leaking SGR codes", () => {
  const banner = readFileSync(new URL("../nuts-wasm/banners/CYBERIA.ans", import.meta.url), "utf8");
  const whole = parseAnsiSegments(banner).map((s) => s.text).join("");

  for (const chunkSize of [1, 3, 7, 19]) {
    const parser = new AnsiStreamParser();
    let streamedText = "";
    let sawClear = false;
    for (let i = 0; i < banner.length; i += chunkSize) {
      const res = parser.push(banner.slice(i, i + chunkSize));
      if (res.clear) {
        sawClear = true;
        streamedText = "";
      }
      for (const seg of res.segments) {
        streamedText += seg.text;
      }
    }
    assert.equal(sawClear, true, `chunkSize=${chunkSize} should detect ESC[2J`);
    assert.equal(parser.pending, "", `chunkSize=${chunkSize} should leave no dangling pending bytes`);
    assert.ok(!streamedText.includes("22;32;40m"), `chunkSize=${chunkSize} leaked raw SGR sequence`);
    assert.equal(streamedText, whole.replace(/\r\n/g, "\n"), `chunkSize=${chunkSize} must match full banner`);
  }
});
