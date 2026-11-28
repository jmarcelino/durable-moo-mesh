import type { RadioTelemetry } from "./ecc-auth";

export const LORA_MTU_BYTES = 160;

export type MeshInboundMessage =
  | { type: "hello"; pubkeyHex: string; callsign: string; telemetry: RadioTelemetry }
  | { type: "auth"; sigHex: string }
  | { type: "tx"; text: string }
  | { type: "telemetry"; telemetry: RadioTelemetry }
  | { type: "ping" }
  | { type: "invalid"; reason: string };

function parseIntOrDefault(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Parse a single line from the MeshCore gateway bridge over /nuts/mesh.
 *
 * Supported commands:
 *   HELLO <pubkey_hex> <callsign> [rssi] [snr] [hops]
 *   AUTH <sig_hex>
 *   TX <line>
 *   TELEMETRY <rssi> <snr> <hops>
 *   PING
 *   <raw line> (treated as TX when already authenticated)
 */
export function parseMeshLine(rawLine: string, authenticated: boolean): MeshInboundMessage {
  const line = rawLine.replace(/\r?\n$/, "").trim();
  if (!line) return { type: "invalid", reason: "Empty frame" };

  const spaceIdx = line.indexOf(" ");
  const verb = (spaceIdx === -1 ? line : line.slice(0, spaceIdx)).toUpperCase();
  const rest = spaceIdx === -1 ? "" : line.slice(spaceIdx + 1).trim();

  if (verb === "PING" && line === "PING") {
    return { type: "ping" };
  }

  if (!authenticated && verb === "HELLO") {
    const parts = rest.split(/\s+/).filter(Boolean);
    if (parts.length < 2) {
      return { type: "invalid", reason: "Usage: HELLO <pubkey_hex> <callsign> [rssi] [snr] [hops]" };
    }
    return {
      type: "hello",
      pubkeyHex: parts[0],
      callsign: parts[1],
      telemetry: {
        rssi: parseIntOrDefault(parts[2], -100),
        snr: parseIntOrDefault(parts[3], 0),
        hops: Math.max(0, parseIntOrDefault(parts[4], 0)),
      },
    };
  }

  if (!authenticated && verb === "AUTH") {
    const sigHex = rest.split(/\s+/)[0] ?? "";
    if (!sigHex) {
      return { type: "invalid", reason: "Usage: AUTH <sig_hex>" };
    }
    return { type: "auth", sigHex };
  }

  if (line.startsWith("TELEMETRY ")) {
    const parts = rest.split(/\s+/).filter(Boolean);
    if (parts.length < 3) {
      return { type: "invalid", reason: "Usage: TELEMETRY <rssi> <snr> <hops>" };
    }
    return {
      type: "telemetry",
      telemetry: {
        rssi: parseIntOrDefault(parts[0], -100),
        snr: parseIntOrDefault(parts[1], 0),
        hops: Math.max(0, parseIntOrDefault(parts[2], 0)),
      },
    };
  }

  if (line.startsWith("TX ")) {
    if (!rest) return { type: "invalid", reason: "Usage: TX <message>" };
    return { type: "tx", text: rest };
  }

  if (authenticated) {
    return { type: "tx", text: line };
  }

  return { type: "invalid", reason: "Unauthenticated; send HELLO <pubkey_hex> <callsign> [rssi] [snr] [hops]" };
}

/**
 * Split arbitrary UTF-8 output from NUTS into LoRa-safe RX lines (each <= 160 bytes).
 */
export function splitLoraLines(text: string): string[] {
  const encoder = new TextEncoder();
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trimEnd();
    if (!trimmed) continue;
    if (encoder.encode(trimmed).byteLength <= LORA_MTU_BYTES) {
      out.push(trimmed);
      continue;
    }
    // Hard-wrap UTF-8 safely inside 160 bytes
    let current = "";
    for (const ch of trimmed) {
      const candidate = current + ch;
      if (encoder.encode(candidate).byteLength > LORA_MTU_BYTES) {
        if (current) out.push(current);
        current = ch;
      } else {
        current = candidate;
      }
    }
    if (current) out.push(current);
  }
  return out;
}

export function formatChallenge(nonceHex: string): string {
  return `CHALLENGE ${nonceHex}`;
}

export function formatAuthOk(callsign: string, pubkeyFp: string): string {
  return `AUTH_OK ${callsign} ${pubkeyFp}`;
}

export function formatAuthErr(reason: string): string {
  return `AUTH_ERR ${reason.replace(/[\r\n]+/g, " ")}`;
}

export function formatRxLine(line: string): string {
  return `RX ${line}`;
}
