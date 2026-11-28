/**
 * Binary MOO/NUTS MeshCore direct-message frame codec.
 * Matches meshcore/rak4631_ecc/nuts_mesh_frame.cpp byte-for-byte.
 */

export const FRAME_MAGIC = new TextEncoder().encode("MOO/NUTS");
export const FRAME_VERSION = 0x01;
export const FRAME_HEADER_BYTES = 11;
export const LORA_MAX_PACKET_BYTES = 160;
export const FRAME_MAX_PAYLOAD = LORA_MAX_PACKET_BYTES - FRAME_HEADER_BYTES;

export const enum FrameType {
  HELLO = 0x01,
  CHALLENGE = 0x02,
  AUTH = 0x03,
  TX = 0x04,
  RX = 0x05,
  AUTH_OK = 0x06,
  AUTH_ERR = 0x07,
}

export interface DecodedMeshFrame {
  type: FrameType;
  payload: Uint8Array;
}

export interface ParsedHelloPayload {
  pubkeyHex: string;
  callsign: string;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function encodeMeshFrame(type: FrameType, payload: Uint8Array): Uint8Array {
  const clipped = payload.byteLength > FRAME_MAX_PAYLOAD
    ? payload.subarray(0, FRAME_MAX_PAYLOAD)
    : payload;
  const out = new Uint8Array(FRAME_HEADER_BYTES + clipped.byteLength);
  out.set(FRAME_MAGIC, 0);
  out[8] = FRAME_VERSION;
  out[9] = type;
  out[10] = clipped.byteLength;
  out.set(clipped, FRAME_HEADER_BYTES);
  return out;
}

export function decodeMeshFrame(raw: Uint8Array): DecodedMeshFrame | null {
  if (raw.byteLength < FRAME_HEADER_BYTES || raw.byteLength > LORA_MAX_PACKET_BYTES) {
    return null;
  }
  for (let i = 0; i < FRAME_MAGIC.length; i++) {
    if (raw[i] !== FRAME_MAGIC[i]) return null;
  }
  if (raw[8] !== FRAME_VERSION) return null;
  const payloadLen = raw[10];
  if (payloadLen > FRAME_MAX_PAYLOAD || FRAME_HEADER_BYTES + payloadLen !== raw.byteLength) {
    return null;
  }
  return {
    type: raw[9] as FrameType,
    payload: raw.slice(FRAME_HEADER_BYTES, FRAME_HEADER_BYTES + payloadLen),
  };
}

export function parseHelloPayload(payload: Uint8Array): ParsedHelloPayload | null {
  if (payload.byteLength < 67) return null;
  const pubkey = payload.subarray(0, 64);
  const callsignLen = payload[64];
  if (callsignLen < 2 || callsignLen > 16 || 65 + callsignLen !== payload.byteLength) {
    return null;
  }
  const callsign = new TextDecoder().decode(payload.subarray(65, 65 + callsignLen));
  return {
    pubkeyHex: bytesToHex(pubkey),
    callsign,
  };
}

export interface CompanionSerialFrame {
  frame: DecodedMeshFrame;
  rssi: number;
  snr: number;
  hops: number;
}

/**
 * Parse a companion serial line emitted by the USB-tethered RAK4631 gateway:
 *   FRAME <hex> [RSSI=<dbm>] [SNR=<db>] [HOPS=<n>]
 */
export function parseCompanionSerialLine(line: string): CompanionSerialFrame | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("FRAME ")) return null;
  const tokens = trimmed.slice(6).trim().split(/\s+/);
  if (tokens.length === 0) return null;

  let raw: Uint8Array;
  try {
    raw = hexToBytes(tokens[0]);
  } catch {
    return null;
  }
  const frame = decodeMeshFrame(raw);
  if (!frame) return null;

  let rssi = -92;
  let snr = 8;
  let hops = 1;
  for (let i = 1; i < tokens.length; i++) {
    const [k, v] = tokens[i].split("=");
    if (!k || v === undefined) continue;
    const num = Number.parseInt(v, 10);
    if (!Number.isFinite(num)) continue;
    const upper = k.toUpperCase();
    if (upper === "RSSI") rssi = num;
    else if (upper === "SNR") snr = num;
    else if (upper === "HOPS") hops = Math.max(0, num);
  }
  return { frame, rssi, snr, hops };
}

export function formatCompanionSerialFrame(type: FrameType, payload: Uint8Array): string {
  const bytes = encodeMeshFrame(type, payload);
  return `FRAME ${bytesToHex(bytes)}\n`;
}
