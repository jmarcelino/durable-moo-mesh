/**
 * Zero-dependency ATECC608A ECDSA P-256 Challenge-Response Authenticator
 * using the native Web Crypto API (crypto.subtle).
 *
 * Accepts P-256 public keys in:
 *   - 65-byte uncompressed SEC1 format: 04 || X(32) || Y(32)
 *   - 64-byte raw ATECC608A Slot 0 format: X(32) || Y(32)
 *   - 33-byte compressed SEC1 format: 02/03 || X(32)
 *
 * Signature format: raw 64-byte IEEE P1363 (R(32) || S(32)) returned directly
 * by Microchip ATECC608A Sign() over SHA256(nonce || pubkey_wire_bytes).
 */

export const CHALLENGE_TTL_MS = 30_000;
export const NONCE_BYTES = 32;
export const P256_SIG_BYTES = 64;

// NIST P-256 (secp256r1) curve parameters for zero-dependency point decompression
const P256_P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const P256_A = P256_P - 3n;
const P256_B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
const P256_SQRT_EXP = (P256_P + 1n) >> 2n; // p === 3 (mod 4)

export interface RadioTelemetry {
  rssi: number;
  snr: number;
  hops: number;
}

export interface PendingChallenge {
  nonce: Uint8Array;
  nonceHex: string;
  pubkeyWire: Uint8Array;
  pubkeyUncompressed: Uint8Array;
  callsign: string;
  telemetry: RadioTelemetry;
  expiresAt: number;
}

export interface VerifiedEccIdentity {
  callsign: string;
  pubkeyFp: string;
  pubkeyUncompressedHex: string;
  telemetry: RadioTelemetry;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error("Invalid hex encoding");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let value = 0n;
  for (const byte of bytes) {
    value = (value << 8n) | BigInt(byte);
  }
  return value;
}

function bigIntToBytes32(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i--) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % mod;
    e >>= 1n;
    b = (b * b) % mod;
  }
  return result;
}

function isOnP256Curve(x: bigint, y: bigint): boolean {
  if (x <= 0n || x >= P256_P || y <= 0n || y >= P256_P) return false;
  const lhs = (y * y) % P256_P;
  const rhs = (((x * x) % P256_P) * x + P256_A * x + P256_B) % P256_P;
  return lhs === ((rhs + P256_P) % P256_P);
}

/**
 * Normalize a 65-byte uncompressed, 64-byte raw ATECC608A, or 33-byte compressed
 * NIST P-256 public key into canonical 65-byte uncompressed SEC1 format (04 || X || Y).
 */
export function normalizeP256PublicKey(pubkeyBytes: Uint8Array): Uint8Array {
  if (pubkeyBytes.length === 65 && pubkeyBytes[0] === 0x04) {
    const x = bytesToBigInt(pubkeyBytes.subarray(1, 33));
    const y = bytesToBigInt(pubkeyBytes.subarray(33, 65));
    if (!isOnP256Curve(x, y)) throw new Error("P-256 point is not on curve");
    return new Uint8Array(pubkeyBytes);
  }

  if (pubkeyBytes.length === 64) {
    const uncompressed = new Uint8Array(65);
    uncompressed[0] = 0x04;
    uncompressed.set(pubkeyBytes, 1);
    const x = bytesToBigInt(uncompressed.subarray(1, 33));
    const y = bytesToBigInt(uncompressed.subarray(33, 65));
    if (!isOnP256Curve(x, y)) throw new Error("Raw ATECC608A P-256 point is not on curve");
    return uncompressed;
  }

  if (pubkeyBytes.length === 33 && (pubkeyBytes[0] === 0x02 || pubkeyBytes[0] === 0x03)) {
    const x = bytesToBigInt(pubkeyBytes.subarray(1, 33));
    if (x <= 0n || x >= P256_P) throw new Error("Compressed P-256 X out of range");
    const rhs = ((((x * x) % P256_P) * x + P256_A * x + P256_B) % P256_P + P256_P) % P256_P;
    let y = modPow(rhs, P256_SQRT_EXP, P256_P);
    if ((y * y) % P256_P !== rhs) throw new Error("Compressed P-256 point has no square root");
    const wantOdd = pubkeyBytes[0] === 0x03;
    if ((y & 1n) === 1n !== wantOdd) {
      y = P256_P - y;
    }
    const uncompressed = new Uint8Array(65);
    uncompressed[0] = 0x04;
    uncompressed.set(pubkeyBytes.subarray(1, 33), 1);
    uncompressed.set(bigIntToBytes32(y), 33);
    return uncompressed;
  }

  throw new Error(`Unsupported P-256 public key length (${pubkeyBytes.length} bytes)`);
}

function toBufferSource(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/**
 * Compute deterministic 16-hex-char fingerprint of the canonical uncompressed key
 * so compressed/uncompressed/raw wire encodings map to the same NUTS identity.
 */
export async function computePubkeyFingerprint(uncompressedPubkey: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toBufferSource(uncompressedPubkey));
  return bytesToHex(new Uint8Array(digest).subarray(0, 8));
}

/**
 * Verify raw 64-byte (R || S) ECDSA P-256 signature over SHA256(nonce || pubkeyWire).
 */
export async function verifyAteccSignature(
  uncompressedPubkey: Uint8Array,
  pubkeyWire: Uint8Array,
  nonce: Uint8Array,
  signatureRaw64: Uint8Array,
): Promise<boolean> {
  if (signatureRaw64.length !== P256_SIG_BYTES) return false;
  if (nonce.length !== NONCE_BYTES) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    toBufferSource(uncompressedPubkey),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"],
  );

  const payload = new Uint8Array(nonce.length + pubkeyWire.length);
  payload.set(nonce, 0);
  payload.set(pubkeyWire, nonce.length);

  return crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    key,
    toBufferSource(signatureRaw64),
    payload,
  );
}

/**
 * In-memory nonce cache with 30-second TTL and single-use consumption.
 */
export class EccChallengeStore {
  private readonly pending = new Map<string, PendingChallenge>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  issue(sessionKey: string, pubkeyHex: string, callsign: string, telemetry: RadioTelemetry): PendingChallenge {
    this.pruneExpired();
    const cleanCall = callsign.trim();
    if (!/^[A-Za-z0-9_-]{2,16}$/.test(cleanCall)) {
      throw new Error("Invalid callsign (2-16 alphanumeric, '_', '-')");
    }
    const pubkeyWire = hexToBytes(pubkeyHex);
    const pubkeyUncompressed = normalizeP256PublicKey(pubkeyWire);

    const nonce = new Uint8Array(NONCE_BYTES);
    crypto.getRandomValues(nonce);
    const challenge: PendingChallenge = {
      nonce,
      nonceHex: bytesToHex(nonce),
      pubkeyWire,
      pubkeyUncompressed,
      callsign: cleanCall,
      telemetry,
      expiresAt: this.now() + CHALLENGE_TTL_MS,
    };
    this.pending.set(sessionKey, challenge);
    return challenge;
  }

  async verify(sessionKey: string, sigHex: string): Promise<VerifiedEccIdentity> {
    this.pruneExpired();
    const challenge = this.pending.get(sessionKey);
    if (!challenge) {
      throw new Error("No active challenge (send HELLO first or challenge expired)");
    }
    // Single-use: consume immediately to prevent replay attacks
    this.pending.delete(sessionKey);

    if (this.now() > challenge.expiresAt) {
      throw new Error("Challenge expired (30s TTL)");
    }

    const sigBytes = hexToBytes(sigHex);
    if (sigBytes.length !== P256_SIG_BYTES) {
      throw new Error(`Expected 64-byte raw (R||S) signature, got ${sigBytes.length} bytes`);
    }

    const ok = await verifyAteccSignature(
      challenge.pubkeyUncompressed,
      challenge.pubkeyWire,
      challenge.nonce,
      sigBytes,
    );
    if (!ok) {
      throw new Error("ECDSA P-256 signature verification failed");
    }

    const pubkeyFp = await computePubkeyFingerprint(challenge.pubkeyUncompressed);
    return {
      callsign: challenge.callsign,
      pubkeyFp,
      pubkeyUncompressedHex: bytesToHex(challenge.pubkeyUncompressed),
      telemetry: challenge.telemetry,
    };
  }

  clear(sessionKey: string): void {
    this.pending.delete(sessionKey);
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [key, item] of this.pending) {
      if (current > item.expiresAt) {
        this.pending.delete(key);
      }
    }
  }
}
