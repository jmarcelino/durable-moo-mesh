# `durable-nuts` — WASM NUTS 3.3.3 + MeshCore 868MHz LoRa + ATECC608A

`durable-nuts-mesh` extends [`celso/durable-moo`](README.md) on the `nuts` branch with **Neil's Unix Talk Server (NUTS 3.3.3)** compiled to standalone WebAssembly running inside a SQLite-backed Cloudflare Durable Object (`NutsDurableObject`), bridged to off-grid **MeshCore** 868MHz LoRa radios (**RAK4631 / nRF52840**) authenticated with **Microchip ATECC608A** hardware ECDSA P-256 secure elements.

All existing `durable-moo` functionality (LambdaMOO TCP port `7777`, `/ws`, `/` Rioterm client, `GameWorld` Durable Object) remains untouched and runs side-by-side in the same Worker.

---

## Architecture

```
                         +--------------------------------------------------+
                         |          Cloudflare Worker (src/index.ts)        |
                         |   /nuts, /nuts.html  -> ASSETS (CRT VT100 UI)    |
                         |   /nuts/ws           -> NutsDurableObject        |
                         |   /nuts/mesh         -> NutsDurableObject        |
                         |   /nuts/status       -> NutsDurableObject (JSON) |
                         +-------------------------+------------------------+
                                                   |
                                                   v
+-----------------------------+     +-----------------------------------------------+
| Browser 1996 VT100/CRT UI   | WS  | NutsDurableObject (src/nuts/durable-object.ts)|
| web/nuts.html + nuts-crt.js |<--->|  - Web Crypto API ECDSA P-256 verifier        |
|  - TransportAdapter         |     |    (zero deps, 30s single-use nonce cache)    |
|  - Tilde (~OL/~FR/...) ANSI |     |  - nuts.wasm (nuts333.c + virtual sockets)    |
|  - Radio Monitor + WebAudio |     |  - Dirty-tracked VFS -> DO SQLite (nuts_vfs)  |
+-----------------------------+     +-----------------------+-----------------------+
                                                            ^
                                                            | WSS /nuts/mesh
                                                            | HELLO -> CHALLENGE -> AUTH -> RX/TX
                                                            v
                                    +-----------------------------------------------+
                                    | USB Serial-to-WS Bridge (meshcore/bridge/)    |
                                    |  MOO/NUTS binary framing (<= 160B LoRa MTU)   |
                                    +-----------------------+-----------------------+
                                                            ^
                                                            | 868.1MHz EU868 LoRa
                                                            v
                                    +-----------------------------------------------+
                                    | RAK4631 (nRF52840) + ATECC608A (I2C 0x60)     |
                                    |  meshcore/rak4631_ecc/ (zero heap alloc C++)  |
                                    |  Slot 0 P-256 hardware sign SHA256(nonce||pk) |
                                    +-----------------------------------------------+
```

---

## Historical Context & Portuguese Internet Archaeology

### RCCN (Rede de Cálculo Científico Nacional)
In the mid-1990s, before commercial dial-up ISPs and the graphical World Wide Web reached most Portuguese homes, university computer labs linked through **FCCN / RCCN (Rede de Cálculo Científico Nacional)** were the beating heart of Portugal's early online community. Sitting in front of SunOS SPARCstations, DECstations, and VT100/VT220 terminals between lectures—often over 64 kbps academic links—students built two distinct, lively Telnet social subcultures.

### Universidade de Aveiro & Minho (MOO Culture)
In the north of Portugal, object-oriented **LambdaMOO** worlds captured the imagination of Unix hackers and students. **Universidade do Minho** launched ***MOOsaico*** in 1994—one of the iconic Portuguese-speaking MOOs—while **Universidade de Aveiro** fostered a remarkably inventive Unix, Telnet, and early Web pioneering scene where Celso Martinho and the **SAPO** team emerged in 1995. That northern Unix/MOO lineage is what `durable-moo` celebrates.

### Instituto Superior Técnico (IST), LNEC & Coimbra (NUTS Talker Culture)
Further south, **Lisbon** (**IST**, **LNEC**, **FCUL**) and **Coimbra** became the undisputed heartland of **NUTS** (*Neil's Unix Talk Server*, by Neil Robertson) and **MAmNUTS** talkers:
- ***Virtual Eden*** opened at **LNEC** (*Laboratório Nacional de Engenharia Civil*) in **1992** as Portugal's first talker, later evolving into ***Portugal Virtual*** in **Coimbra (1995)**.
- ***Selva*** was born at **IST** (*Instituto Superior Técnico*, Alameda — famously associated with *Grogue*) and later merged into ***Selva Virtual***.
- Around them blossomed an entire archipelago of student-run talkers including ***Mourolandia*** and ***Tripalandia***, where tilde color codes (`~OL~FG`, `~FR`, `~FT`), room boards (`.read`/`.write`), and asynchronous `.smail` kept friendships alive across campuses.

### Why NUTS + MeshCore + ATECC608A?
Classic 1990s talkers relied on cleartext `.passwd` prompts over unencrypted Telnet sessions typed on shared university lab terminals between lectures. Pairing **NUTS 3.3.3** compiled to WebAssembly inside a **Cloudflare Durable Object** with **Microchip ATECC608A** hardware ECDSA P-256 signatures and store-and-forward `.smail` over **868MHz MeshCore LoRa** reimagines that student talker culture as a resilient, off-grid, cryptographically authenticated mesh network—where a solar-powered RAK4631 node can hop into the talker without ever transmitting a password or exposing a private key to RAM.

---

## Default RCCN 1996 World Map

The WASM core initializes five linked rooms in `roomfiles/*.R` and `roomfiles/*.B` on first boot (persisted to Durable Object SQLite `nuts_vfs` on every mutation):

| Room | Title | Exits |
| :--- | :--- | :--- |
| `rccn` | **Backbone RCCN / FCCN Gateway** *(default web/telnet entry)* | `ist`, `ua`, `lnec`, `radio` |
| `ist` | **Alameda — Terminal SunOS, Instituto Superior Técnico** | `rccn`, `lnec` |
| `ua` | **Aveiro — Ria & MOO Bridge, Universidade de Aveiro** | `rccn`, `radio` |
| `lnec` | **Eden — O Primeiro Talker, 1992** | `rccn`, `ist` |
| `radio` | **Onda Curta — MeshCore 868MHz LoRa Gateway** *(default LoRa entry)* | `rccn`, `ua` |

---

## 1. Building the WASM NUTS 3.3.3 Core (`nuts-wasm/`)

`nuts-wasm/` compiles cleanly with `-O2 -std=c11 -Wall -Wextra -Werror` to a standalone ~52 KiB WebAssembly module (`nuts-wasm/dist/nuts.wasm`) with zero BSD sockets and zero host filesystem syscalls.

### Build & Test Commands

```sh
# Build standalone nuts.wasm (uses local emcc or falls back to Emscripten Docker)
./scripts/build-nuts-wasm.sh

# Or directly via Make
make -C nuts-wasm wasm

# Run native C unit test (cc -Wall -Wextra -Werror)
make -C nuts-wasm test-native

# Run Node.js WASM ABI, RCCN map, radio 160B MTU, ATECC auto-login & VFS persistence smoke test
node scripts/smoke-nuts-wasm.mjs
```

### Exposed C / WASM ABI

- `nuts_init()` — boots NUTS 3.3.3 and seeds RCCN rooms if not restored from SQLite VFS.
- `nuts_tick(uint32_t now_epoch)` — advances server clock, login/idle timeouts, and input pumps.
- `nuts_connect(int client_id, const char* remote_label, int is_mesh_radio)` — allocates virtual socket ring buffers.
- `nuts_disconnect(int client_id)` — saves user profile and releases socket slot.
- `nuts_rx(int client_id, const uint8_t* data, size_t len)` — pushes inbound bytes into virtual RX ring buffer.
- `nuts_tx_pop(int client_id, uint8_t* out_buf, size_t max_len)` — drains outbound bytes from virtual TX ring buffer.
- `nuts_auth_ecc(int client_id, const char* pubkey_fp, const char* callsign, int rssi, int snr, int hops)` — privileged hardware auto-login hook (auto-creates bound account on first connect, enforces fingerprint match on return, populates `.pubkey_fp`/`.rssi`/`.snr`/`.hops` in `.examine <user>`, and automatically delivers unread `.smail`).
- `nuts_vfs_*` — imports persisted `userfiles/`, `roomfiles/`, `mailfiles/`, and `config` files on DO wake and harvests dirty/deleted files after each tick for atomic Durable Object SQLite commits.

When `is_mesh_radio == 1`, all NUTS tilde codes (`~OL`, `~FR`, `~FG`, `~FB`, `~FY`, `~RS`, etc.) and ANSI escapes are automatically stripped and every outbound line is wrapped to **<= 160 bytes** so every talker line fits inside a single MeshCore LoRa packet.

---

## 2. Local Development & Wrangler Deployment

```sh
# Install dependencies (if not already installed)
pnpm install --frozen-lockfile

# Build browser assets (includes web/nuts.html, web/nuts-crt.js, web/nuts-crt.css)
pnpm run build:web

# Type-check Worker + web + run unit tests + WASM smoke tests
pnpm run check

# Start local Wrangler dev server (HTTP on http://127.0.0.1:8787)
pnpm run dev
```

Open **http://127.0.0.1:8787/nuts** for the 1996 VT100/CRT terminal and **http://127.0.0.1:8787/** for Durable MOO.

### Verify MeshCore ATECC608A Auth Without Physical Hardware

With `pnpm run dev` running, launch the bridge in simulated ATECC608A P-256 mode in a second terminal:

```sh
cd meshcore/bridge
bun run bridge.ts --simulate --callsign CT1IST --rssi -91 --snr 9 --hops 1 --url ws://127.0.0.1:8787/nuts/mesh
```

You will see:
1. `CT1IST` complete the `HELLO` → `CHALLENGE` → `AUTH` ECDSA P-256 handshake against `/nuts/mesh`.
2. `CT1IST` appear live in the CRT **Radio Monitor** bar with `ATECC608A` badge, `RSSI -91dBm`, `SNR 9dB`, and `1h`.
3. A synthesized WebAudio 1-bit packet-radio squelch chirp whenever `CT1IST` joins, speaks, or receives `.smail`.
4. Typing `.examine CT1IST` in the CRT terminal displays `.pubkey_fp`, `.rssi`, `.snr`, and `.hops`.
5. Disconnect `CT1IST`, send `.smail CT1IST Ola do IST!` from the CRT terminal, reconnect `CT1IST` (or inspect `mailfiles/ct1ist.M`), and observe automatic store-and-forward `.smail` delivery.

### Deploy to Cloudflare

```sh
pnpm run build:nuts-wasm
pnpm run build:web
pnpm run check
wrangler deploy
```

`wrangler.jsonc` declares migration `v2` (`new_sqlite_classes: ["NutsDurableObject"]`) alongside `v1` (`GameWorld`).

---

## 3. ATECC608A Hardware Wiring & Slot 0 Provisioning

### WisBlock RAK4631 (nRF52840) I²C Wiring

Connect a Microchip **ATECC608A** (or SparkFun/Adafruit Qwiic ATECC608A breakout, default 7-bit I²C address `0x60`) to the RAK19007 WisBlock Base I²C header:

| ATECC608A Pin | RAK19007 / RAK4631 Pin | Notes |
| :--- | :--- | :--- |
| `VCC` | `3V3` | 3.3V regulated supply (do NOT use 5V) |
| `GND` | `GND` | Common ground |
| `SDA` | `I2C1_SDA` (P0.13) | 4.7 kΩ pull-up to 3V3 |
| `SCL` | `I2C1_SCL` (P0.14) | 4.7 kΩ pull-up to 3V3 (100 kHz for wake pulse) |

### Slot 0 Provisioning Checklist

Provision the ATECC608A once during manufacturing/bench setup (e.g., via Microchip CryptoAuthLib `cryptoauthlib` or SparkFun ATECCX08A configuration utility):
1. Configure **Slot 0** (`SlotConfig[0] = 0x83 0x20`, `KeyConfig[0] = 0x33 0x00`):
   - `IsSecret = 1` (private key never readable)
   - `ExtSign = 1` (allows `Sign` external mode over `TempKey`)
   - `KeyType = 0x4` (NIST P-256 ECC)
   - `Lockable = 1`
2. Lock the **Config Zone**, then run `GenKey(Mode=0x04, Slot=0)` to generate the NIST P-256 keypair inside the hardware TRNG.
3. Lock the **Data/OTP Zone**.
4. From this point onward, `rak4631_ecc` reads the 64-byte public key (`X || Y`) with `GenKey(Mode=0x00, Slot=0)` and signs 32-byte `SHA256(nonce || pubkey)` challenge digests with `Nonce(PassThrough)` + `Sign(External, Slot=0)`.

### Flashing the RAK4631 Firmware

```sh
cd meshcore/rak4631_ecc
pio run -t upload
```

To verify zero-heap static C++17 compilation and ATECC608A/SHA-256/frame unit tests on your host machine:

```sh
clang++ -std=c++17 -O2 -Wall -Wextra -Werror -fno-exceptions -fno-rtti \
  meshcore/rak4631_ecc/sha256_static.cpp \
  meshcore/rak4631_ecc/atecc608a_driver.cpp \
  meshcore/rak4631_ecc/nuts_mesh_frame.cpp \
  meshcore/rak4631_ecc/test_static_build.cpp \
  -o /tmp/test_rak4631_ecc && /tmp/test_rak4631_ecc
```

### Running the USB Serial-to-WebSocket Gateway Bridge

```sh
cd meshcore/bridge
bun run bridge.ts --port /dev/tty.usbmodem14101 --baud 115200 --url wss://<your-worker>.workers.dev/nuts/mesh
```

---

## 4. Cross-World Bridge (LambdaMOO ↔ NUTS 3.3.3 ↔ MeshCore LoRa)

`GameWorld` and `NutsDurableObject` communicate directly inside Cloudflare Workers via **Durable Object RPC** ([src/bridge.ts](src/bridge.ts)), uniting LambdaMOO (TCP `:7777` & `/ws`), NUTS 3.3.3 (`/nuts/ws`), and off-grid 868MHz MeshCore LoRa radios (`/nuts/mesh`):

### From LambdaMOO (`/` or `telnet :7777`)
- **`@nutswho`** — lists all online NUTS & ATECC608A-authenticated LoRa users and gateway status.
- **`@radiowho`** — lists active MeshCore LoRa nodes with `.pubkey_fp`, RSSI, SNR, and hop count.
- **`@nuts <message>`** — relays directly to NUTS's `ua` (*Aveiro MOO Bridge*) and `radio` (*Onda Curta*) rooms.
- **`@radio <message>`** — relays directly to the `radio` room and every connected 868MHz LoRa node (auto-wrapped to 160 bytes).
- **`@smail <user> <message>`** — queues a persistent NUTS `.smail` (delivered immediately if the recipient is online on LoRa, or on next ATECC608A reconnect).
- **Ambient mirror:** regular MOO `say <msg>` / `"<msg>` speech automatically mirrors into NUTS's `ua` (*Aveiro — Ria & MOO Bridge*) room while executing normally in LambdaMOO.

### From NUTS 3.3.3 (`/nuts`) & MeshCore LoRa (`/nuts/mesh`)
- **`.moo <message>`** — relays directly to all connected LambdaMOO players from any NUTS room.
- **`.moowho`** — lists currently connected LambdaMOO players (TCP and WebSocket).
- **Automatic relay:** speaking (`say`/`.emote`) or joining/leaving in `ua` or `radio`, as well as `.shout`, automatically appears in LambdaMOO terminals tagged with `[NUTS/ua ...]` or `[RCCN/LoRa <callsign> (<rssi>dBm, <hops>h)]`.

---

## 5. `TransportAdapter` Extension Point (`completely-nuts`)

`web/nuts-crt.js` isolates byte-stream I/O behind the `TransportAdapter` interface (`connect()`, `disconnect()`, `sendBytes(Uint8Array)`, `onBytes(cb)`, `onControl(cb)`, `onStateChange(cb)`):
- `WebSocketTransport` pipes binary frames to `/nuts/ws` and routes JSON telemetry to the Radio Monitor.
- `V34ModemAudioWorkletTransport` is pre-registered in `TransportRegistry` for the upcoming `completely-nuts` branch, where an in-browser V.34 AudioWorklet softmodem can connect directly to `/nuts/ws?raw=1` as a pure byte stream without modifying the CRT terminal or NUTS WASM core.
