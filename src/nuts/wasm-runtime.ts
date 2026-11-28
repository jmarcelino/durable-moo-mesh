import nutsModule from "../../nuts-wasm/dist/nuts.wasm";
import type { NutsBridgeEvent, NutsUserPresence } from "../bridge";

export interface RadioNodeStatus {
  callsign: string;
  room: string;
  pubkey_fp: string;
  rssi: number;
  snr: number;
  hops: number;
  unread_mail: number;
}

export interface DirtyVfsFile {
  path: string;
  data: Uint8Array | null; // null => deleted
}

interface NutsExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  _initialize(): void;
  nuts_init(): number;
  nuts_tick(nowEpoch: number): number;
  nuts_connect(clientId: number, remoteLabelPtr: number, isMeshRadio: number): number;
  nuts_disconnect(clientId: number): number;
  nuts_rx(clientId: number, dataPtr: number, len: number): number;
  nuts_tx_pop(clientId: number, outBufPtr: number, maxLen: number): number;
  nuts_auth_ecc(
    clientId: number,
    pubkeyFpPtr: number,
    callsignPtr: number,
    rssi: number,
    snr: number,
    hops: number,
  ): number;
  nuts_deliver_smail(clientId: number): number;
  nuts_client_is_closed(clientId: number): number;
  nuts_radio_status_json(outBufPtr: number, maxLen: number): number;
  nuts_users_json(outBufPtr: number, maxLen: number): number;
  nuts_bridge_pop(outBufPtr: number, maxLen: number): number;
  nuts_bridge_inject(roomPtr: number, senderPtr: number, textPtr: number, isEmote: number): number;
  nuts_bridge_notice(clientId: number, textPtr: number): number;
  nuts_bridge_smail(senderPtr: number, targetPtr: number, textPtr: number): number;
  nuts_alloc(size: number): number;
  nuts_free(ptr: number): void;
  nuts_vfs_clear_all(): void;
  nuts_vfs_import_file(pathPtr: number, dataPtr: number, len: number): number;
  nuts_vfs_get_dirty_count(): number;
  nuts_vfs_get_dirty_path(index: number): number;
  nuts_vfs_get_dirty_data(index: number): number;
  nuts_vfs_get_dirty_size(index: number): number;
  nuts_vfs_flush_dirty(): void;
}

const TX_POP_CHUNK = 4096;

export class NutsWasmRuntime {
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder();

  private constructor(private readonly exports: NutsExports) {}

  static async create(moduleOverride?: WebAssembly.Module): Promise<NutsWasmRuntime> {
    let memory: WebAssembly.Memory;
    const wasiImports: Record<string, (...args: never[]) => number> = {
      clock_time_get: ((_: number, __: bigint, output: number) => {
        new DataView(memory.buffer).setBigUint64(output, BigInt(Date.now()) * 1_000_000n, true);
        return 0;
      }) as (...args: never[]) => number,
      environ_get: () => 0,
      environ_sizes_get: ((count: number, size: number) => {
        const view = new DataView(memory.buffer);
        view.setUint32(count, 0, true);
        view.setUint32(size, 0, true);
        return 0;
      }) as (...args: never[]) => number,
      fd_close: () => 8,
      fd_seek: () => 8,
      fd_write: ((_: number, iovecs: number, count: number, written: number) => {
        const view = new DataView(memory.buffer);
        let length = 0;
        for (let i = 0; i < count; i++) {
          length += view.getUint32(iovecs + i * 8 + 4, true);
        }
        view.setUint32(written, length, true);
        return 0;
      }) as (...args: never[]) => number,
      proc_exit: ((code: number) => {
        throw new Error(`NUTS Wasm exited with status ${code}`);
      }) as (...args: never[]) => number,
    };

    const instance = await WebAssembly.instantiate(moduleOverride ?? nutsModule, {
      env: {
        emscripten_notify_memory_growth() {},
      },
      wasi_snapshot_preview1: wasiImports,
    });

    const exports = instance.exports as NutsExports;
    memory = exports.memory;
    exports._initialize();
    return new NutsWasmRuntime(exports);
  }

  importVfsFile(path: string, data: Uint8Array): void {
    this.withCString(path, (pPtr) => {
      this.withBytes(data, (dPtr, len) => {
        this.exports.nuts_vfs_import_file(pPtr, dPtr, len);
      });
    });
  }

  init(): void {
    if (!this.exports.nuts_init()) {
      throw new Error("nuts_init() failed");
    }
  }

  tick(nowEpoch = Math.floor(Date.now() / 1000)): void {
    this.exports.nuts_tick(nowEpoch >>> 0);
  }

  connect(clientId: number, remoteLabel: string, isMeshRadio: boolean): boolean {
    return this.withCString(remoteLabel, (labelPtr) =>
      this.exports.nuts_connect(clientId, labelPtr, isMeshRadio ? 1 : 0) === 1,
    );
  }

  disconnect(clientId: number): boolean {
    return this.exports.nuts_disconnect(clientId) === 1;
  }

  rx(clientId: number, data: Uint8Array): number {
    return this.withBytes(data, (ptr, len) => this.exports.nuts_rx(clientId, ptr, len));
  }

  txPopAll(clientId: number): Uint8Array {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const bufPtr = this.exports.nuts_alloc(TX_POP_CHUNK);
    try {
      for (;;) {
        const count = this.exports.nuts_tx_pop(clientId, bufPtr, TX_POP_CHUNK);
        if (count <= 0) break;
        const copy = new Uint8Array(this.exports.memory.buffer.slice(bufPtr, bufPtr + count));
        chunks.push(copy);
        total += count;
      }
    } finally {
      this.exports.nuts_free(bufPtr);
    }

    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0];
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  authEcc(
    clientId: number,
    pubkeyFp: string,
    callsign: string,
    rssi: number,
    snr: number,
    hops: number,
  ): boolean {
    return this.withCString(pubkeyFp, (fpPtr) =>
      this.withCString(callsign, (callPtr) =>
        this.exports.nuts_auth_ecc(clientId, fpPtr, callPtr, rssi | 0, snr | 0, hops | 0) === 1,
      ),
    );
  }

  deliverSmail(clientId: number): number {
    return this.exports.nuts_deliver_smail(clientId);
  }

  isClientClosed(clientId: number): boolean {
    return this.exports.nuts_client_is_closed(clientId) === 1;
  }

  getRadioStatus(): RadioNodeStatus[] {
    const cap = 8192;
    const ptr = this.exports.nuts_alloc(cap);
    try {
      const len = this.exports.nuts_radio_status_json(ptr, cap);
      if (len <= 0) return [];
      const json = this.decoder.decode(new Uint8Array(this.exports.memory.buffer, ptr, len));
      return JSON.parse(json) as RadioNodeStatus[];
    } catch {
      return [];
    } finally {
      this.exports.nuts_free(ptr);
    }
  }

  getUsers(): NutsUserPresence[] {
    const cap = 16384;
    const ptr = this.exports.nuts_alloc(cap);
    try {
      const len = this.exports.nuts_users_json(ptr, cap);
      if (len <= 0) return [];
      const json = this.decoder.decode(new Uint8Array(this.exports.memory.buffer, ptr, len));
      return JSON.parse(json) as NutsUserPresence[];
    } catch {
      return [];
    } finally {
      this.exports.nuts_free(ptr);
    }
  }

  popBridgeEvents(): NutsBridgeEvent[] {
    const events: NutsBridgeEvent[] = [];
    const cap = 1024;
    const ptr = this.exports.nuts_alloc(cap);
    try {
      for (;;) {
        const len = this.exports.nuts_bridge_pop(ptr, cap);
        if (len <= 0) break;
        const json = this.decoder.decode(new Uint8Array(this.exports.memory.buffer, ptr, len));
        try {
          events.push(JSON.parse(json) as NutsBridgeEvent);
        } catch {
          // ignore malformed bridge event
        }
      }
    } finally {
      this.exports.nuts_free(ptr);
    }
    return events;
  }

  bridgeInject(roomName: string, sender: string, text: string, isEmote = false): number {
    return this.withCString(roomName, (rPtr) =>
      this.withCString(sender, (sPtr) =>
        this.withCString(text, (tPtr) =>
          this.exports.nuts_bridge_inject(rPtr, sPtr, tPtr, isEmote ? 1 : 0),
        ),
      ),
    );
  }

  bridgeNotice(clientId: number, text: string): boolean {
    return this.withCString(text, (tPtr) => this.exports.nuts_bridge_notice(clientId, tPtr) === 1);
  }

  bridgeSmail(sender: string, targetUser: string, text: string): boolean {
    return this.withCString(sender, (sPtr) =>
      this.withCString(targetUser, (uPtr) =>
        this.withCString(text, (tPtr) => this.exports.nuts_bridge_smail(sPtr, uPtr, tPtr) === 1),
      ),
    );
  }

  harvestDirtyFiles(): DirtyVfsFile[] {
    const count = this.exports.nuts_vfs_get_dirty_count();
    if (count <= 0) return [];
    const dirty: DirtyVfsFile[] = [];
    for (let i = 0; i < count; i++) {
      const pathPtr = this.exports.nuts_vfs_get_dirty_path(i);
      const size = this.exports.nuts_vfs_get_dirty_size(i);
      if (!pathPtr) continue;
      const path = this.readCString(pathPtr);
      if (size < 0) {
        dirty.push({ path, data: null });
      } else {
        const dataPtr = this.exports.nuts_vfs_get_dirty_data(i);
        const bytes = size > 0
          ? new Uint8Array(this.exports.memory.buffer.slice(dataPtr, dataPtr + size))
          : new Uint8Array(0);
        dirty.push({ path, data: bytes });
      }
    }
    this.exports.nuts_vfs_flush_dirty();
    return dirty;
  }

  private withCString<T>(value: string, fn: (ptr: number) => T): T {
    const bytes = this.encoder.encode(value);
    const ptr = this.exports.nuts_alloc(bytes.length + 1);
    const dst = new Uint8Array(this.exports.memory.buffer, ptr, bytes.length + 1);
    dst.set(bytes);
    dst[bytes.length] = 0;
    try {
      return fn(ptr);
    } finally {
      this.exports.nuts_free(ptr);
    }
  }

  private withBytes<T>(bytes: Uint8Array, fn: (ptr: number, len: number) => T): T {
    const ptr = this.exports.nuts_alloc(bytes.length || 1);
    if (bytes.length > 0) {
      new Uint8Array(this.exports.memory.buffer, ptr, bytes.length).set(bytes);
    }
    try {
      return fn(ptr, bytes.length);
    } finally {
      this.exports.nuts_free(ptr);
    }
  }

  private readCString(ptr: number): string {
    const bytes = new Uint8Array(this.exports.memory.buffer);
    let end = ptr;
    while (bytes[end] !== 0) end++;
    return this.decoder.decode(bytes.subarray(ptr, end));
  }
}
