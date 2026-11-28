/**
 * Cross-world bridge protocol between GameWorld (LambdaMOO) and
 * NutsDurableObject (NUTS 3.3.3 + MeshCore 868MHz LoRa) over Durable Object RPC.
 */

export interface NutsBridgeEvent {
  kind: "say" | "emote" | "shout" | "moo" | "moowho" | "join" | "leave";
  room: string;
  client_id: number;
  sender: string;
  hw_auth: number;
  pubkey_fp: string;
  rssi: number;
  snr: number;
  hops: number;
  text: string;
}

export interface NutsUserPresence {
  name: string;
  room: string;
  level: string;
  hw_auth: number;
  pubkey_fp: string;
  rssi: number;
  snr: number;
  hops: number;
}

export interface NutsPresenceSnapshot {
  gatewayOnline: boolean;
  users: NutsUserPresence[];
}

export interface MooPresenceSnapshot {
  players: Array<{ name: string; transport: "tcp" | "ws" }>;
}

export type MooBridgeAction =
  | { type: "relay"; targetRoom: "ua" | "radio" | "*"; text: string; intercept: boolean }
  | { type: "smail"; targetUser: string; text: string }
  | { type: "nutswho"; radioOnly: boolean }
  | { type: "none" };

/**
 * Inspect a LambdaMOO player's input line for bridge commands or ambient speech.
 *
 * Intercepted bridge commands (handled directly without touching LambdaCore.db):
 *   @nuts <message>          -> relay to NUTS 'ua' & 'radio' rooms
 *   @radio <message>         -> relay specifically to NUTS 'radio' (MeshCore LoRa) room
 *   @smail <user> <message>  -> queue store-and-forward NUTS .smail (delivers over LoRa!)
 *   @nutswho                 -> list all online NUTS + MeshCore LoRa users
 *   @radiowho                -> list ATECC608A-authenticated MeshCore LoRa nodes
 *
 * Ambient MOO speech (intercept: false — still executes normally in LambdaMOO):
 *   "<message>  or  say <message>  -> mirrored into NUTS 'ua' (Aveiro MOO Bridge)
 */
export function parseMooBridgeCommand(rawLine: string): MooBridgeAction {
  const line = rawLine.trim();
  if (!line) return { type: "none" };

  const lower = line.toLowerCase();

  if (lower === "@nutswho") {
    return { type: "nutswho", radioOnly: false };
  }
  if (lower === "@radiowho") {
    return { type: "nutswho", radioOnly: true };
  }
  if (lower.startsWith("@nuts ")) {
    const text = line.slice(6).trim();
    if (text) return { type: "relay", targetRoom: "*", text, intercept: true };
  }
  if (lower.startsWith("@radio ")) {
    const text = line.slice(7).trim();
    if (text) return { type: "relay", targetRoom: "radio", text, intercept: true };
  }
  if (lower.startsWith("@smail ")) {
    const rest = line.slice(7).trim();
    const sp = rest.indexOf(" ");
    if (sp > 0) {
      const targetUser = rest.slice(0, sp).trim();
      const text = rest.slice(sp + 1).trim();
      if (targetUser && text) return { type: "smail", targetUser, text };
    }
  }

  // Ambient mirror of normal MOO speech into NUTS 'ua' (Aveiro MOO Bridge)
  if (line.startsWith("\"") && line.length > 1) {
    const text = line.slice(1).trim();
    if (text) return { type: "relay", targetRoom: "ua", text, intercept: false };
  }
  if (lower.startsWith("say ") && line.length > 4) {
    const text = line.slice(4).trim();
    if (text) return { type: "relay", targetRoom: "ua", text, intercept: false };
  }

  return { type: "none" };
}

/**
 * Extract a player's login name from standard LambdaMOO `connect <user> ...`
 * or `create <user> ...` lines so bridge relays show their MOO character name.
 */
export function extractMooLoginName(rawLine: string): string | null {
  const trimmed = rawLine.trim();
  const match = /^(?:co|con|conn|conne|connec|connect|cr|cre|crea|creat|create)\s+([A-Za-z0-9_-]{2,24})\b/i.exec(trimmed);
  return match ? match[1] : null;
}

/**
 * Format an inbound NUTS/MeshCore event for display inside LambdaMOO terminals.
 */
export function formatBridgeEventForMoo(event: NutsBridgeEvent): string | null {
  const isRadio = Boolean(event.hw_auth);
  const radioTag = isRadio
    ? `RCCN/LoRa ${event.sender} (${event.rssi}dBm, ${event.hops}h)`
    : `NUTS/${event.room} ${event.sender}`;

  if (event.kind === "say" || event.kind === "moo") {
    const prefix = event.kind === "moo" && !isRadio ? `${radioTag} -> MOO` : radioTag;
    return `[${prefix}] ${event.text}\r\n`;
  }
  if (event.kind === "emote") {
    return `[${radioTag}] * ${event.sender} ${event.text}\r\n`;
  }
  if (event.kind === "shout") {
    return `[${radioTag} SHOUT] ${event.text}\r\n`;
  }
  if (event.kind === "join") {
    if (isRadio) {
      return `[RCCN/LoRa] *** ${event.sender} (ATECC608A ${event.pubkey_fp}, ${event.rssi}dBm, SNR ${event.snr}dB, ${event.hops}h) joined ${event.room} ***\r\n`;
    }
    return `[NUTS/${event.room}] >>> ${event.sender} entered the Aveiro/Radio bridge.\r\n`;
  }
  if (event.kind === "leave") {
    if (isRadio) {
      return `[RCCN/LoRa] *** ${event.sender} left ${event.room} ***\r\n`;
    }
    return `[NUTS/${event.room}] <<< ${event.sender} left ${event.room}.\r\n`;
  }
  return null;
}

export function formatNutsPresenceForMoo(snapshot: NutsPresenceSnapshot, radioOnly: boolean): string {
  const list = radioOnly ? snapshot.users.filter((u) => u.hw_auth === 1) : snapshot.users;
  const header = radioOnly
    ? "--- MeshCore 868MHz LoRa Nodes (ATECC608A Verified) ---"
    : "--- RCCN Bridge: NUTS 3.3.3 & MeshCore LoRa Users ---";
  const lines = [
    header,
    `Gateway (/nuts/mesh): ${snapshot.gatewayOnline ? "ONLINE" : "STANDBY"}`,
  ];
  if (list.length === 0) {
    lines.push(radioOnly ? "  (No LoRa radio nodes online)" : "  (No NUTS or LoRa users online)");
  } else {
    for (const u of list) {
      if (u.hw_auth) {
        lines.push(`  [LoRa] ${u.name} in ${u.room} | ATECC608A:${u.pubkey_fp} | ${u.rssi}dBm SNR:${u.snr}dB ${u.hops}h`);
      } else {
        lines.push(`  [NUTS] ${u.name} (${u.level}) in ${u.room}`);
      }
    }
  }
  lines.push("Bridge commands: @nuts <msg>, @radio <msg>, @smail <user> <msg>, @nutswho, @radiowho");
  return lines.join("\r\n") + "\r\n";
}

export function formatMooPresenceForNuts(snapshot: MooPresenceSnapshot): string {
  const lines = ["~OL~FM--- LambdaMOO Players (Aveiro Bridge) ---~RS"];
  if (snapshot.players.length === 0) {
    lines.push("  (No LambdaMOO players currently connected)");
  } else {
    for (const p of snapshot.players) {
      lines.push(`  ~OL${p.name}~RS (${p.transport.toUpperCase()})`);
    }
  }
  lines.push("~FTUse .moo <message> to speak to LambdaMOO, or visit room 'ua'.~RS");
  return lines.join("\n") + "\n";
}
