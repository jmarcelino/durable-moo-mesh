import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { WASI } from "node:wasi";

const wasmBytes = await readFile(new URL("../nuts-wasm/dist/nuts.wasm", import.meta.url));
const module = await WebAssembly.compile(wasmBytes);

console.log("nuts.wasm imports:", WebAssembly.Module.imports(module).map((i) => `${i.module}.${i.name}`));

async function createNutsRuntime(initialVfs = new Map()) {
  const wasi = new WASI({ version: "preview1" });
  const imports = wasi.getImportObject();
  imports.env = {
    emscripten_notify_memory_growth() {},
  };
  const instance = await WebAssembly.instantiate(module, imports);
  wasi.initialize(instance);

  const exports = instance.exports;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  function mem() {
    return new Uint8Array(exports.memory.buffer);
  }

  function withCString(str, fn) {
    const bytes = encoder.encode(str);
    const ptr = exports.nuts_alloc(bytes.length + 1);
    const view = new Uint8Array(exports.memory.buffer, ptr, bytes.length + 1);
    view.set(bytes);
    view[bytes.length] = 0;
    try {
      return fn(ptr);
    } finally {
      exports.nuts_free(ptr);
    }
  }

  function withBytes(bytes, fn) {
    const ptr = exports.nuts_alloc(bytes.length || 1);
    if (bytes.length > 0) {
      new Uint8Array(exports.memory.buffer, ptr, bytes.length).set(bytes);
    }
    try {
      return fn(ptr, bytes.length);
    } finally {
      exports.nuts_free(ptr);
    }
  }

  function readCString(ptr) {
    const bytes = mem();
    let end = ptr;
    while (bytes[end] !== 0) end++;
    return decoder.decode(bytes.subarray(ptr, end));
  }

  for (const [path, data] of initialVfs.entries()) {
    withCString(path, (pPtr) =>
      withBytes(data, (dPtr, len) => exports.nuts_vfs_import_file(pPtr, dPtr, len)),
    );
  }

  assert.equal(exports.nuts_init(), 1);
  assert.equal(exports.nuts_tick(1_700_000_000), 1);

  function connect(clientId, label, isRadio) {
    return withCString(label, (lPtr) => exports.nuts_connect(clientId, lPtr, isRadio ? 1 : 0));
  }

  function rx(clientId, text) {
    const bytes = encoder.encode(text);
    return withBytes(bytes, (ptr, len) => exports.nuts_rx(clientId, ptr, len));
  }

  function popTx(clientId) {
    const out = [];
    const bufPtr = exports.nuts_alloc(4096);
    try {
      for (;;) {
        const n = exports.nuts_tx_pop(clientId, bufPtr, 4096);
        if (n <= 0) break;
        out.push(decoder.decode(new Uint8Array(exports.memory.buffer, bufPtr, n)));
      }
    } finally {
      exports.nuts_free(bufPtr);
    }
    return out.join("");
  }

  function authEcc(clientId, fp, callsign, rssi, snr, hops) {
    return withCString(fp, (fpPtr) =>
      withCString(callsign, (cPtr) => exports.nuts_auth_ecc(clientId, fpPtr, cPtr, rssi, snr, hops)),
    );
  }

  function harvestDirty(vfsMap) {
    const count = exports.nuts_vfs_get_dirty_count();
    for (let i = 0; i < count; i++) {
      const path = readCString(exports.nuts_vfs_get_dirty_path(i));
      const size = exports.nuts_vfs_get_dirty_size(i);
      if (size < 0) {
        vfsMap.delete(path);
      } else {
        const dataPtr = exports.nuts_vfs_get_dirty_data(i);
        vfsMap.set(path, new Uint8Array(exports.memory.buffer.slice(dataPtr, dataPtr + size)));
      }
    }
    exports.nuts_vfs_flush_dirty();
    return count;
  }

  function radioStatusJson() {
    const ptr = exports.nuts_alloc(4096);
    try {
      const n = exports.nuts_radio_status_json(ptr, 4096);
      return decoder.decode(new Uint8Array(exports.memory.buffer, ptr, n));
    } finally {
      exports.nuts_free(ptr);
    }
  }

  function popBridgeEvents() {
    const events = [];
    const ptr = exports.nuts_alloc(1024);
    try {
      for (;;) {
        const n = exports.nuts_bridge_pop(ptr, 1024);
        if (n <= 0) break;
        events.push(JSON.parse(decoder.decode(new Uint8Array(exports.memory.buffer, ptr, n))));
      }
    } finally {
      exports.nuts_free(ptr);
    }
    return events;
  }

  function bridgeInject(room, sender, text, isEmote = false) {
    return withCString(room, (rPtr) =>
      withCString(sender, (sPtr) =>
        withCString(text, (tPtr) => exports.nuts_bridge_inject(rPtr, sPtr, tPtr, isEmote ? 1 : 0)),
      ),
    );
  }

  function bridgeSmail(sender, target, text) {
    return withCString(sender, (sPtr) =>
      withCString(target, (uPtr) =>
        withCString(text, (tPtr) => exports.nuts_bridge_smail(sPtr, uPtr, tPtr)),
      ),
    );
  }

  function usersJson() {
    const ptr = exports.nuts_alloc(8192);
    try {
      const n = exports.nuts_users_json(ptr, 8192);
      return JSON.parse(decoder.decode(new Uint8Array(exports.memory.buffer, ptr, n)));
    } finally {
      exports.nuts_free(ptr);
    }
  }

  return {
    exports,
    connect,
    rx,
    popTx,
    authEcc,
    harvestDirty,
    radioStatusJson,
    popBridgeEvents,
    bridgeInject,
    bridgeSmail,
    usersJson,
  };
}

const persistedVfs = new Map();
const rt = await createNutsRuntime(persistedVfs);

// 1. Web client connects, registers, explores RCCN rooms
assert.equal(rt.connect(1, "web-crt", false), 1);
const banner = rt.popTx(1);
assert.match(banner, /Um mundo para descobrir/);
assert.match(banner, /cyberia/);
assert.match(banner, /Give me a name:/);

rt.rx(1, "celso\n");
assert.match(rt.popTx(1), /Choose a password/);
rt.rx(1, "aveiro95\n");
const loginOut = rt.popTx(1);
assert.match(loginOut, /\[ rccn \] Backbone RCCN \/ FCCN Gateway/);

rt.rx(1, ".map\n");
const mapOut = rt.popTx(1);
for (const room of ["rccn", "ist", "ua", "lnec", "radio"]) {
  assert.match(mapOut, new RegExp(`\\b${room}\\b`), `missing room ${room}`);
}

// 2. MeshCore radio user authenticates via ATECC608A auto-login hook
assert.equal(rt.connect(2, "mesh-gw-eu868", true), 1);
assert.equal(rt.authEcc(2, "a1b2c3d4e5f60708", "CT1RCCN", -94, 8, 2), 1);
const radioWelcome = rt.popTx(2);
assert.match(radioWelcome, /NUTS 3\.3\.3 OK CT1RCCN \[radio\]/);
assert.ok(!/~(OL|FR|FG|FB|FY|FT|FM|FW|RS)/.test(radioWelcome), "tilde codes must be stripped for radio");
for (const line of radioWelcome.split("\n").filter(Boolean)) {
  assert.ok(Buffer.byteLength(line, "utf8") + 1 <= 160, `radio line exceeds 160 bytes: ${line.length}`);
}

// 3. .examine shows ATECC608A telemetry fields
rt.rx(1, ".examine CT1RCCN\n");
const examOut = rt.popTx(1);
assert.match(examOut, /\.pubkey_fp:.*a1b2c3d4e5f60708/);
assert.match(examOut, /\.rssi:\s+-94 dBm/);
assert.match(examOut, /\.snr:\s+8 dB/);
assert.match(examOut, /\.hops:\s+2/);

// 4. Radio status JSON lists CT1RCCN
const radioJson = JSON.parse(rt.radioStatusJson());
assert.equal(radioJson.length, 1);
assert.equal(radioJson[0].callsign, "CT1RCCN");
assert.equal(radioJson[0].rssi, -94);

// 5. Radio disconnects, web user sends long .smail, verify VFS persistence across cold start
rt.exports.nuts_disconnect(2);
const longMsg = "Ola CT1RCCN! Esta mensagem vem do IST Alameda pela RCCN 1996 e testa o wrapping automatico de 160 bytes para caber num unico pacote MeshCore LoRa 868MHz sem cortar palavras importantes.";
rt.rx(1, `.smail CT1RCCN ${longMsg}\n`);
assert.match(rt.popTx(1), /\.smail queued for CT1RCCN/);

const dirtyCount = rt.harvestDirty(persistedVfs);
assert.ok(dirtyCount > 0, "VFS should report dirty files");
assert.ok(persistedVfs.has("userfiles/ct1rccn.D"), "radio profile persisted");
assert.ok(persistedVfs.has("mailfiles/ct1rccn.M"), "smail persisted");

// 6. Cold-start a fresh WASM instance from persisted VFS, reconnect radio, verify auto .smail delivery & 160B MTU
const rt2 = await createNutsRuntime(persistedVfs);
assert.equal(rt2.connect(10, "mesh-gw-eu868", true), 1);
// Reject wrong pubkey fingerprint for existing hardware callsign
assert.equal(rt2.authEcc(10, "deadbeefcafebabe", "CT1RCCN", -90, 9, 1), 0);
assert.match(rt2.popTx(10), /AUTH_ERR pubkey fingerprint mismatch/);

// Accept matching fingerprint and auto-deliver queued .smail
assert.equal(rt2.authEcc(10, "a1b2c3d4e5f60708", "CT1RCCN", -88, 10, 1), 1);
const restoredRadioOut = rt2.popTx(10);
assert.match(restoredRadioOut, /\[SMAIL from celso\]/);
assert.ok(!/~(OL|FR|FG|FB|FY|FT|FM|FW|RS)/.test(restoredRadioOut));
for (const line of restoredRadioOut.split("\n").filter(Boolean)) {
  assert.ok(Buffer.byteLength(line, "utf8") + 1 <= 160, `delivered smail line exceeds 160 bytes: ${Buffer.byteLength(line, "utf8") + 1}`);
}

// 7. Cross-world LambdaMOO <-> NUTS / LoRa bridge hooks
const joinEvents = rt2.popBridgeEvents();
assert.ok(joinEvents.some((e) => e.kind === "join" && e.sender === "CT1RCCN" && e.hw_auth === 1));

// Radio user speaks in 'radio' -> emits outbound bridge event for LambdaMOO
rt2.rx(10, "Ola LambdaMOO do radio 868MHz!\n");
const speechEvents = rt2.popBridgeEvents();
assert.ok(speechEvents.some((e) => e.kind === "say" && e.room === "radio" && e.sender === "CT1RCCN"));

// LambdaMOO relays into 'radio' -> delivered to LoRa node with <=160B and NO echo loop
assert.equal(rt2.bridgeInject("radio", "Wizard", "Ola de Aveiro LambdaMOO!", false), 1);
const mooRelayOut = rt2.popTx(10);
assert.match(mooRelayOut, /\[MOO\] Wizard says: Ola de Aveiro LambdaMOO!/);
assert.equal(rt2.popBridgeEvents().length, 0, "injected MOO messages must not re-emit to bridge");

// LambdaMOO queues .smail -> immediately pushed over LoRa
assert.equal(rt2.bridgeSmail("Wizard", "CT1RCCN", "Mensagem do MOO via smail"), 1);
assert.match(rt2.popTx(10), /\[SMAIL from MOO:Wizard\] Mensagem do MOO via smail/);

const users = rt2.usersJson();
assert.equal(users.length, 1);
assert.equal(users[0].name, "CT1RCCN");

console.log(`NUTS WASM smoke test passed (${wasmBytes.length} byte wasm, ${persistedVfs.size} VFS files persisted)`);
