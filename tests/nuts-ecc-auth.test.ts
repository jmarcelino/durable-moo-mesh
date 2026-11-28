import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CHALLENGE_TTL_MS,
  EccChallengeStore,
  bytesToHex,
  computePubkeyFingerprint,
  normalizeP256PublicKey,
} from "../src/nuts/ecc-auth";
import {
  LORA_MTU_BYTES,
  formatAuthErr,
  formatAuthOk,
  formatChallenge,
  formatRxLine,
  parseMeshLine,
  splitLoraLines,
} from "../src/nuts/mesh-protocol";

async function generateTestP256KeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const rawUncompressed = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  assert.equal(rawUncompressed.length, 65);
  assert.equal(rawUncompressed[0], 0x04);

  const rawAtecc64 = rawUncompressed.subarray(1, 65);
  const compressed33 = new Uint8Array(33);
  compressed33[0] = (rawUncompressed[64] & 1) === 1 ? 0x03 : 0x02;
  compressed33.set(rawUncompressed.subarray(1, 33), 1);

  return { privateKey: pair.privateKey, rawUncompressed, rawAtecc64, compressed33 };
}

async function signAteccChallenge(privateKey: CryptoKey, nonce: Uint8Array, pubkeyWire: Uint8Array): Promise<string> {
  const payload = new Uint8Array(nonce.length + pubkeyWire.length);
  payload.set(nonce, 0);
  payload.set(pubkeyWire, nonce.length);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, payload),
  );
  assert.equal(sig.length, 64);
  return bytesToHex(sig);
}

test("ATECC608A ECDSA P-256 challenge-response accepts 65B uncompressed, 64B raw, and 33B compressed keys", async () => {
  const { privateKey, rawUncompressed, rawAtecc64, compressed33 } = await generateTestP256KeyPair();
  const expectedFp = await computePubkeyFingerprint(rawUncompressed);

  for (const [label, wireKey] of [
    ["uncompressed-65", rawUncompressed],
    ["atecc-raw-64", rawAtecc64],
    ["compressed-33", compressed33],
  ] as const) {
    assert.deepEqual(normalizeP256PublicKey(wireKey), rawUncompressed, `${label} normalization`);

    const store = new EccChallengeStore();
    const challenge = store.issue(label, bytesToHex(wireKey), "CT1RCCN", { rssi: -92, snr: 8, hops: 1 });
    assert.equal(challenge.nonce.length, 32);

    const sigHex = await signAteccChallenge(privateKey, challenge.nonce, wireKey);
    const verified = await store.verify(label, sigHex);
    assert.equal(verified.callsign, "CT1RCCN");
    assert.equal(verified.pubkeyFp, expectedFp);
    assert.deepEqual(verified.telemetry, { rssi: -92, snr: 8, hops: 1 });

    // Single-use replay protection
    await assert.rejects(() => store.verify(label, sigHex), /No active challenge/);
  }
});

test("ATECC608A challenge rejects tampered signatures and expired nonces", async () => {
  const { privateKey, rawAtecc64 } = await generateTestP256KeyPair();
  let clock = 1_000_000;
  const store = new EccChallengeStore(() => clock);

  const ch1 = store.issue("s1", bytesToHex(rawAtecc64), "CT1LNEC", { rssi: -101, snr: 3, hops: 2 });
  const goodSig = await signAteccChallenge(privateKey, ch1.nonce, rawAtecc64);
  const badSig = (goodSig.startsWith("00") ? "ff" : "00") + goodSig.slice(2);
  await assert.rejects(() => store.verify("s1", badSig), /verification failed/);

  const ch2 = store.issue("s2", bytesToHex(rawAtecc64), "CT1LNEC", { rssi: -101, snr: 3, hops: 2 });
  const expiredSig = await signAteccChallenge(privateKey, ch2.nonce, rawAtecc64);
  clock += CHALLENGE_TTL_MS + 1;
  await assert.rejects(() => store.verify("s2", expiredSig), /No active challenge|expired/);
});

test("MeshCore wire protocol parses HELLO/AUTH/TX and enforces 160-byte LoRa MTU", () => {
  const hello = parseMeshLine("HELLO 04abcd CT1IST -95 9 2", false);
  assert.deepEqual(hello, {
    type: "hello",
    pubkeyHex: "04abcd",
    callsign: "CT1IST",
    telemetry: { rssi: -95, snr: 9, hops: 2 },
  });
  assert.deepEqual(parseMeshLine("AUTH deadbeef", false), { type: "auth", sigHex: "deadbeef" });
  assert.equal(parseMeshLine("hello room", false).type, "invalid");
  assert.deepEqual(parseMeshLine("hello room", true), { type: "tx", text: "hello room" });

  assert.equal(formatChallenge("aa"), "CHALLENGE aa");
  assert.equal(formatAuthOk("CT1IST", "fp01"), "AUTH_OK CT1IST fp01");
  assert.equal(formatAuthErr("bad\nsig"), "AUTH_ERR bad sig");
  assert.equal(formatRxLine("hi"), "RX hi");

  const lines = splitLoraLines("A".repeat(350));
  assert.ok(lines.length >= 3);
  for (const line of lines) {
    assert.ok(new TextEncoder().encode(line).byteLength <= LORA_MTU_BYTES);
  }
});
