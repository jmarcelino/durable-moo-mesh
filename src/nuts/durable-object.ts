import { DurableObject } from "cloudflare:workers";
import {
  formatMooPresenceForNuts,
  type NutsBridgeEvent,
  type NutsPresenceSnapshot,
} from "../bridge";
import { validateWebSocketRequest } from "../http";
import { EccChallengeStore } from "./ecc-auth";
import {
  formatAuthErr,
  formatAuthOk,
  formatChallenge,
  formatRxLine,
  parseMeshLine,
  splitLoraLines,
} from "./mesh-protocol";
import { NutsWasmRuntime, type RadioNodeStatus } from "./wasm-runtime";

const TICK_INTERVAL_MS = 60_000;
const MAX_WS_FRAME_BYTES = 8192;

interface WebClientSession {
  clientId: number;
  socket: WebSocket;
  rawMode: boolean;
  closed: boolean;
}

interface MeshClientSession {
  sessionKey: string;
  socket: WebSocket;
  clientId: number | null;
  callsign: string | null;
  pubkeyFp: string | null;
  authenticated: boolean;
  closed: boolean;
}

export interface RadioEventPayload {
  type: "radio_event";
  kind: "join" | "leave" | "tx" | "smail";
  callsign: string;
  pubkey_fp?: string;
  rssi?: number;
  snr?: number;
  hops?: number;
  preview?: string;
  ts: number;
}

export interface RadioStatusPayload {
  type: "radio_status";
  gatewayOnline: boolean;
  frequencyMhz: number;
  nodes: RadioNodeStatus[];
  ts: number;
}

function validateMeshUpgrade(request: Request): Response | undefined {
  if (request.method !== "GET") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET" } });
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return new Response("WebSocket upgrade required", {
      status: 426,
      headers: { Upgrade: "websocket" },
    });
  }
  return undefined;
}

export class NutsDurableObject extends DurableObject<Env> {
  private runtime!: NutsWasmRuntime;
  private readonly ready: Promise<void>;
  private readonly challenges = new EccChallengeStore();
  private readonly webClients = new Map<number, WebClientSession>();
  private readonly monitorClients = new Set<WebSocket>();
  private readonly meshClients = new Map<string, MeshClientSession>();
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();
  private nextClientId = 1;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ready = ctx.blockConcurrencyWhile(async () => this.initialize());
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === "/nuts/status") {
      await this.ready;
      const payload = {
        server: "NUTS 3.3.3-wasm",
        network: "RCCN/FCCN 1996",
        gatewayOnline: this.meshClients.size > 0,
        webClients: this.webClients.size,
        radioNodes: this.runtime.getRadioStatus(),
      };
      return Response.json(payload);
    }

    if (url.pathname === "/nuts/ws") {
      const invalid = validateWebSocketRequest(request);
      if (invalid) return invalid;
      await this.ready;
      return this.acceptWebClient(url.searchParams.get("raw") === "1");
    }

    if (url.pathname === "/nuts/monitor") {
      const invalid = validateWebSocketRequest(request);
      if (invalid) return invalid;
      await this.ready;
      return this.acceptMonitorClient();
    }

    if (url.pathname === "/nuts/mesh") {
      const invalid = validateMeshUpgrade(request);
      if (invalid) return invalid;
      await this.ready;
      return this.acceptMeshClient();
    }

    return new Response("Not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.ready;
    this.runtime.tick(Math.floor(Date.now() / 1000));
    this.flushAllOutputs();
    this.dispatchBridgeEvents();
    this.persistDirtyVfs();
    this.scheduleNextTick();
  }

  /** Durable Object RPC: relay speech from LambdaMOO into NUTS ('ua', 'radio', or '*'). */
  async relayFromMoo(
    roomName: string,
    sender: string,
    text: string,
    isEmote = false,
  ): Promise<number> {
    await this.ready;
    this.runtime.tick(Math.floor(Date.now() / 1000));
    const delivered = this.runtime.bridgeInject(roomName, sender, text, isEmote);
    this.flushAllOutputs();
    return delivered;
  }

  /** Durable Object RPC: queue a persistent store-and-forward NUTS .smail from LambdaMOO. */
  async sendSmailFromMoo(sender: string, targetUser: string, text: string): Promise<boolean> {
    await this.ready;
    this.runtime.tick(Math.floor(Date.now() / 1000));
    const queued = this.runtime.bridgeSmail(sender, targetUser, text);
    if (queued) {
      this.flushAllOutputs();
      this.persistDirtyVfs();
      this.broadcastRadioStatus();
    }
    return queued;
  }

  /** Durable Object RPC: return online NUTS & MeshCore LoRa users for MOO @nutswho / @radiowho. */
  async getBridgePresence(): Promise<NutsPresenceSnapshot> {
    await this.ready;
    return {
      gatewayOnline: this.meshClients.size > 0,
      users: this.runtime.getUsers(),
    };
  }

  private async initialize(): Promise<void> {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS nuts_vfs (
        path TEXT PRIMARY KEY,
        content BLOB NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.runtime = await NutsWasmRuntime.create();

    const rows = this.ctx.storage.sql
      .exec<{ path: string; content: ArrayBuffer }>("SELECT path, content FROM nuts_vfs")
      .toArray();
    for (const row of rows) {
      this.runtime.importVfsFile(row.path, new Uint8Array(row.content));
    }

    this.runtime.init();
    this.runtime.tick(Math.floor(Date.now() / 1000));
    this.persistDirtyVfs();
  }

  private acceptWebClient(rawMode: boolean): Response {
    const [client, server] = Object.values(new WebSocketPair());
    server.binaryType = "arraybuffer";
    server.accept();

    const clientId = this.nextClientId++;
    const session: WebClientSession = { clientId, socket: server, rawMode, closed: false };
    this.webClients.set(clientId, session);

    if (!this.runtime.connect(clientId, rawMode ? "v34-raw" : "web-crt", false)) {
      this.webClients.delete(clientId);
      server.close(1013, "Talker is full");
      return new Response(null, { status: 101, webSocket: client });
    }

    server.addEventListener("message", (event) => {
      if (session.closed) return;
      try {
        if (event.data instanceof ArrayBuffer) {
          if (event.data.byteLength > MAX_WS_FRAME_BYTES) {
            this.closeWebSession(session, 1009, "Input frame too large");
            return;
          }
          this.handleWebBytes(session, new Uint8Array(event.data));
        } else if (typeof event.data === "string") {
          if (event.data.length > MAX_WS_FRAME_BYTES) {
            this.closeWebSession(session, 1009, "Input frame too large");
            return;
          }
          // JSON control frames stay separate from the raw VT100/V.34 byte stream
          if (!session.rawMode && event.data.startsWith("{")) {
            this.handleWebControl(session, event.data);
          } else {
            this.handleWebBytes(session, this.encoder.encode(event.data));
          }
        }
      } catch {
        this.closeWebSession(session, 1011, "Session error");
      }
    });

    server.addEventListener("close", () => this.cleanupWebSession(session));
    server.addEventListener("error", () => this.cleanupWebSession(session));

    this.flushAllOutputs();
    this.persistDirtyVfs();
    if (!rawMode) {
      this.sendRadioStatusTo(session);
    }
    this.scheduleNextTick();

    return new Response(null, { status: 101, webSocket: client });
  }

  private handleWebControl(session: WebClientSession, rawJson: string): void {
    try {
      const parsed = JSON.parse(rawJson) as { type?: string };
      if (parsed.type === "radio_status") {
        this.sendRadioStatusTo(session);
      } else if (parsed.type === "ping") {
        session.socket.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      }
    } catch {
      // Ignore malformed control messages
    }
  }

  private handleWebBytes(session: WebClientSession, bytes: Uint8Array): void {
    this.runtime.tick(Math.floor(Date.now() / 1000));
    this.runtime.rx(session.clientId, bytes);
    this.flushAllOutputs();
    this.dispatchBridgeEvents();
    this.persistDirtyVfs();
    this.broadcastRadioStatus();
  }

  private acceptMeshClient(): Response {
    const [client, server] = Object.values(new WebSocketPair());
    server.binaryType = "arraybuffer";
    server.accept();

    const sessionKey = crypto.randomUUID();
    const session: MeshClientSession = {
      sessionKey,
      socket: server,
      clientId: null,
      callsign: null,
      pubkeyFp: null,
      authenticated: false,
      closed: false,
    };
    this.meshClients.set(sessionKey, session);

    server.addEventListener("message", (event) => {
      if (session.closed) return;
      const text = typeof event.data === "string"
        ? event.data
        : event.data instanceof ArrayBuffer
          ? this.decoder.decode(new Uint8Array(event.data))
          : "";
      if (!text || text.length > MAX_WS_FRAME_BYTES) return;
      void this.handleMeshFrames(session, text);
    });

    server.addEventListener("close", () => this.cleanupMeshSession(session));
    server.addEventListener("error", () => this.cleanupMeshSession(session));

    this.broadcastRadioStatus();
    this.scheduleNextTick();

    return new Response(null, { status: 101, webSocket: client });
  }

  private async handleMeshFrames(session: MeshClientSession, payload: string): Promise<void> {
    const lines = payload.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    for (const line of lines) {
      if (session.closed) return;
      const msg = parseMeshLine(line, session.authenticated);

      if (msg.type === "ping") {
        this.sendMeshText(session, "PONG");
        continue;
      }

      if (msg.type === "invalid") {
        this.sendMeshText(session, formatAuthErr(msg.reason));
        continue;
      }

      if (msg.type === "hello") {
        try {
          const challenge = this.challenges.issue(
            session.sessionKey,
            msg.pubkeyHex,
            msg.callsign,
            msg.telemetry,
          );
          this.sendMeshText(session, formatChallenge(challenge.nonceHex));
        } catch (error) {
          this.sendMeshText(session, formatAuthErr(error instanceof Error ? error.message : String(error)));
        }
        continue;
      }

      if (msg.type === "auth") {
        try {
          const identity = await this.challenges.verify(session.sessionKey, msg.sigHex);
          this.runtime.tick(Math.floor(Date.now() / 1000));

          if (session.clientId !== null) {
            this.runtime.disconnect(session.clientId);
          }

          const clientId = this.nextClientId++;
          const connected = this.runtime.connect(clientId, `lora:${identity.callsign}`, true);
          if (!connected) {
            this.sendMeshText(session, formatAuthErr("Talker session table full"));
            continue;
          }

          const authed = this.runtime.authEcc(
            clientId,
            identity.pubkeyFp,
            identity.callsign,
            identity.telemetry.rssi,
            identity.telemetry.snr,
            identity.telemetry.hops,
          );
          if (!authed) {
            const errBytes = this.runtime.txPopAll(clientId);
            this.runtime.disconnect(clientId);
            const reason = this.decoder.decode(errBytes).trim() || "Hardware identity rejected";
            this.sendMeshText(session, reason.startsWith("AUTH_ERR") ? reason : formatAuthErr(reason));
            continue;
          }

          session.clientId = clientId;
          session.callsign = identity.callsign;
          session.pubkeyFp = identity.pubkeyFp;
          session.authenticated = true;

          this.sendMeshText(session, formatAuthOk(identity.callsign, identity.pubkeyFp));

          // Flush welcome + automatic store-and-forward .smail delivery
          const hadSmail = this.flushMeshClientOutput(session);
          this.flushAllOutputs();
          this.dispatchBridgeEvents();
          this.persistDirtyVfs();

          this.broadcastRadioStatus();
          this.broadcastRadioEvent({
            type: "radio_event",
            kind: hadSmail ? "smail" : "join",
            callsign: identity.callsign,
            pubkey_fp: identity.pubkeyFp,
            rssi: identity.telemetry.rssi,
            snr: identity.telemetry.snr,
            hops: identity.telemetry.hops,
            ts: Date.now(),
          });
        } catch (error) {
          this.sendMeshText(session, formatAuthErr(error instanceof Error ? error.message : String(error)));
        }
        continue;
      }

      if (msg.type === "telemetry") {
        if (session.authenticated && session.clientId !== null && session.callsign && session.pubkeyFp) {
          // Refresh telemetry on live session via authEcc telemetry update is unnecessary if already logged in;
          // re-broadcast current status for Radio Monitor visibility.
          this.broadcastRadioStatus();
        }
        continue;
      }

      if (msg.type === "tx") {
        if (!session.authenticated || session.clientId === null) {
          this.sendMeshText(session, formatAuthErr("Not authenticated"));
          continue;
        }
        this.runtime.tick(Math.floor(Date.now() / 1000));
        this.runtime.rx(session.clientId, this.encoder.encode(msg.text + "\n"));
        const isSmail = msg.text.trim().toLowerCase().startsWith(".smail");
        this.flushAllOutputs();
        this.dispatchBridgeEvents();
        this.persistDirtyVfs();
        this.broadcastRadioStatus();
        if (session.callsign) {
          this.broadcastRadioEvent({
            type: "radio_event",
            kind: isSmail ? "smail" : "tx",
            callsign: session.callsign,
            pubkey_fp: session.pubkeyFp ?? undefined,
            preview: msg.text.slice(0, 80),
            ts: Date.now(),
          });
        }
      }
    }
  }

  private flushAllOutputs(): void {
    for (const session of [...this.webClients.values()]) {
      if (session.closed) continue;
      const bytes = this.runtime.txPopAll(session.clientId);
      if (bytes.byteLength > 0) {
        try {
          session.socket.send(bytes);
        } catch {
          this.cleanupWebSession(session);
          continue;
        }
      }
      if (this.runtime.isClientClosed(session.clientId)) {
        this.closeWebSession(session, 1000, "Talker closed session");
      }
    }

    for (const session of [...this.meshClients.values()]) {
      if (session.closed || session.clientId === null) continue;
      const hadSmail = this.flushMeshClientOutput(session);
      if (hadSmail && session.callsign) {
        this.broadcastRadioEvent({
          type: "radio_event",
          kind: "smail",
          callsign: session.callsign,
          pubkey_fp: session.pubkeyFp ?? undefined,
          ts: Date.now(),
        });
      }
      if (this.runtime.isClientClosed(session.clientId)) {
        this.cleanupMeshSession(session);
      }
    }
  }

  private flushMeshClientOutput(session: MeshClientSession): boolean {
    if (session.clientId === null || session.closed) return false;
    const bytes = this.runtime.txPopAll(session.clientId);
    if (bytes.byteLength === 0) return false;

    const text = this.decoder.decode(bytes);
    let sawSmail = false;
    for (const line of splitLoraLines(text)) {
      if (line.includes("[SMAIL from ")) sawSmail = true;
      this.sendMeshText(session, formatRxLine(line));
    }
    return sawSmail;
  }

  private sendMeshText(session: MeshClientSession, line: string): void {
    if (session.closed) return;
    try {
      session.socket.send(line);
    } catch {
      this.cleanupMeshSession(session);
    }
  }

  private persistDirtyVfs(): void {
    const dirty = this.runtime.harvestDirtyFiles();
    if (dirty.length === 0) return;

    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      for (const file of dirty) {
        if (file.data === null) {
          this.ctx.storage.sql.exec("DELETE FROM nuts_vfs WHERE path = ?", file.path);
        } else {
          this.ctx.storage.sql.exec(
            `INSERT INTO nuts_vfs (path, content, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT (path) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at`,
            file.path,
            file.data,
            now,
          );
        }
      }
    });
  }

  private acceptMonitorClient(): Response {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    this.monitorClients.add(server);

    const sendCurrent = () => {
      try {
        server.send(JSON.stringify(this.buildRadioStatusPayload()));
      } catch {
        this.monitorClients.delete(server);
      }
    };

    server.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      try {
        const msg = JSON.parse(event.data) as { type?: string };
        if (msg.type === "radio_status") sendCurrent();
        else if (msg.type === "ping") server.send(JSON.stringify({ type: "pong", ts: Date.now() }));
      } catch {
        // ignore malformed control message
      }
    });
    server.addEventListener("close", () => this.monitorClients.delete(server));
    server.addEventListener("error", () => this.monitorClients.delete(server));

    sendCurrent();
    return new Response(null, { status: 101, webSocket: client });
  }

  private buildRadioStatusPayload(): RadioStatusPayload {
    return {
      type: "radio_status",
      gatewayOnline: this.meshClients.size > 0,
      frequencyMhz: 868.1,
      nodes: this.runtime.getRadioStatus(),
      ts: Date.now(),
    };
  }

  private sendRadioStatusTo(session: WebClientSession): void {
    if (session.closed || session.rawMode) return;
    const payload = this.buildRadioStatusPayload();
    try {
      session.socket.send(JSON.stringify(payload));
    } catch {
      this.cleanupWebSession(session);
    }
  }

  private broadcastRadioStatus(): void {
    const serialized = JSON.stringify(this.buildRadioStatusPayload());
    for (const session of this.webClients.values()) {
      if (session.closed || session.rawMode) continue;
      try {
        session.socket.send(serialized);
      } catch {
        this.cleanupWebSession(session);
      }
    }
    for (const socket of [...this.monitorClients]) {
      try {
        socket.send(serialized);
      } catch {
        this.monitorClients.delete(socket);
      }
    }
  }

  private broadcastRadioEvent(event: RadioEventPayload): void {
    const serialized = JSON.stringify(event);
    for (const session of this.webClients.values()) {
      if (session.closed || session.rawMode) continue;
      try {
        session.socket.send(serialized);
      } catch {
        this.cleanupWebSession(session);
      }
    }
    for (const socket of [...this.monitorClients]) {
      try {
        socket.send(serialized);
      } catch {
        this.monitorClients.delete(socket);
      }
    }
  }

  private closeWebSession(session: WebClientSession, code: number, reason: string): void {
    if (session.closed) return;
    try {
      session.socket.close(code, reason);
    } catch {
      // Socket already closed
    }
    this.cleanupWebSession(session);
  }

  private cleanupWebSession(session: WebClientSession): void {
    if (session.closed) return;
    session.closed = true;
    this.webClients.delete(session.clientId);
    this.runtime.disconnect(session.clientId);
    this.flushAllOutputs();
    this.dispatchBridgeEvents();
    this.persistDirtyVfs();
  }

  private cleanupMeshSession(session: MeshClientSession): void {
    if (session.closed) return;
    session.closed = true;
    this.challenges.clear(session.sessionKey);
    this.meshClients.delete(session.sessionKey);
    const callsign = session.callsign;
    const pubkeyFp = session.pubkeyFp;
    if (session.clientId !== null) {
      this.runtime.disconnect(session.clientId);
      session.clientId = null;
      this.flushAllOutputs();
      this.dispatchBridgeEvents();
      this.persistDirtyVfs();
    }
    this.broadcastRadioStatus();
    if (callsign) {
      this.broadcastRadioEvent({
        type: "radio_event",
        kind: "leave",
        callsign,
        pubkey_fp: pubkeyFp ?? undefined,
        ts: Date.now(),
      });
    }
  }

  private dispatchBridgeEvents(): void {
    const events = this.runtime.popBridgeEvents();
    if (events.length === 0 || !this.env?.GAME_WORLD) return;

    const gameWorld = this.env.GAME_WORLD.getByName("default");
    for (const event of events) {
      if (event.kind === "moowho") {
        this.ctx.waitUntil(this.handleMooWhoRequest(event));
      } else {
        this.ctx.waitUntil(gameWorld.relayFromNuts(event).catch(() => {}));
      }
    }
  }

  private async handleMooWhoRequest(event: NutsBridgeEvent): Promise<void> {
    try {
      const snapshot = await this.env.GAME_WORLD.getByName("default").getMooPresence();
      const text = formatMooPresenceForNuts(snapshot);
      if (this.runtime.bridgeNotice(event.client_id, text)) {
        this.flushAllOutputs();
      }
    } catch {
      if (this.runtime.bridgeNotice(event.client_id, "~FR[MOO Bridge] LambdaMOO unavailable.~RS\n")) {
        this.flushAllOutputs();
      }
    }
  }

  private scheduleNextTick(): void {
    if (this.webClients.size === 0 && this.meshClients.size === 0) {
      this.ctx.waitUntil(this.ctx.storage.deleteAlarm());
    } else {
      this.ctx.waitUntil(this.ctx.storage.setAlarm(Date.now() + TICK_INTERVAL_MS));
    }
  }
}
