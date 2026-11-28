/*
 * durable-nuts :: MeshCore RAK4631 (nRF52840) + ATECC608A Hardware ECC Signer
 *
 * Coding discipline:
 *   - ZERO dynamic heap allocation (no malloc/calloc/realloc/new/String) after setup().
 *   - Private key remains locked inside Microchip ATECC608A Slot 0.
 *   - Signs SHA256(nonce || pubkey) in hardware and emits compact MOO/NUTS frames
 *     (<= 160 bytes) for MeshCore 868MHz LoRa direct messages to the gateway node.
 */

#include <Arduino.h>
#include <Wire.h>
#include <string.h>

#include "atecc608a_driver.h"
#include "nuts_ecc_config.h"
#include "nuts_mesh_frame.h"
#include "sha256_static.h"

using namespace nuts_ecc;

namespace {

constexpr char NODE_CALLSIGN[] = "CT1RCCN";
constexpr uint32_t SERIAL_BAUD = 115200;

// Fixed static buffers (zero heap allocation after setup())
uint8_t g_pubkey64[P256_PUBKEY_RAW_BYTES];
uint8_t g_digest32[SHA256_DIGEST_BYTES];
uint8_t g_sig64[P256_SIG_RAW_BYTES];
uint8_t g_tx_frame[LORA_MAX_PACKET_BYTES];
uint8_t g_rx_frame[LORA_MAX_PACKET_BYTES];
char g_serial_line[512];
size_t g_serial_len = 0;
bool g_ecc_ready = false;

bool wireWrite(uint8_t addr7, const uint8_t *data, size_t len, void *) {
  Wire.beginTransmission(addr7);
  const size_t written = Wire.write(data, len);
  const uint8_t err = Wire.endTransmission(true);
  // General-call wake (addr 0x00) intentionally NACKs on ATECC608A
  if (addr7 == 0x00) return true;
  return (written == len) && (err == 0);
}

bool wireRead(uint8_t addr7, uint8_t *out, size_t len, void *) {
  const size_t got = Wire.requestFrom(static_cast<int>(addr7), static_cast<int>(len));
  if (got != len) return false;
  for (size_t i = 0; i < len; ++i) {
    out[i] = static_cast<uint8_t>(Wire.read());
  }
  return true;
}

void wireDelayMs(uint32_t ms, void *) {
  delay(ms);
}

I2cBus g_wire_bus = { wireWrite, wireRead, wireDelayMs, nullptr };
Atecc608aDriver g_atecc(g_wire_bus, ATECC608A_I2C_ADDR);

uint8_t hexNibble(char c, bool &ok) {
  if (c >= '0' && c <= '9') return static_cast<uint8_t>(c - '0');
  if (c >= 'a' && c <= 'f') return static_cast<uint8_t>(c - 'a' + 10);
  if (c >= 'A' && c <= 'F') return static_cast<uint8_t>(c - 'A' + 10);
  ok = false;
  return 0;
}

size_t hexDecode(const char *hex, uint8_t *out, size_t max_out) {
  const size_t hlen = strlen(hex);
  if (hlen == 0 || (hlen % 2) != 0 || (hlen / 2) > max_out) return 0;
  bool ok = true;
  for (size_t i = 0; i < hlen / 2; ++i) {
    const uint8_t hi = hexNibble(hex[i * 2], ok);
    const uint8_t lo = hexNibble(hex[i * 2 + 1], ok);
    if (!ok) return 0;
    out[i] = static_cast<uint8_t>((hi << 4) | lo);
  }
  return hlen / 2;
}

void printHexFrame(const char *prefix, const uint8_t *buf, size_t len) {
  static constexpr char HEX_CHARS[] = "0123456789abcdef";
  Serial.print(prefix);
  for (size_t i = 0; i < len; ++i) {
    Serial.write(HEX_CHARS[(buf[i] >> 4) & 0x0fu]);
    Serial.write(HEX_CHARS[buf[i] & 0x0fu]);
  }
  Serial.write('\n');
}

// Emit a MOO/NUTS frame to the MeshCore direct-message transport (or USB companion host).
void emitMeshFrame(const uint8_t *frame, size_t len) {
  if (len == 0 || len > LORA_MAX_PACKET_BYTES) return;
  // Format read by meshcore/bridge/bridge.ts over USB serial:
  //   FRAME <hex_bytes>
  printHexFrame("FRAME ", frame, len);
}

void sendHello() {
  if (!g_ecc_ready) return;
  const size_t n = NutsMeshFrame::encodeHello(g_pubkey64, NODE_CALLSIGN, g_tx_frame);
  if (n > 0) {
    emitMeshFrame(g_tx_frame, n);
  }
}

void handleIncomingMeshFrame(const uint8_t *raw, size_t len) {
  DecodedFrame frame;
  if (!NutsMeshFrame::decode(raw, len, frame)) {
    return;
  }

  if (frame.type == FrameType::CHALLENGE && frame.payload_len == CHALLENGE_NONCE_BYTES) {
    if (!g_ecc_ready) return;

    // 1. Compute SHA256(nonce || pubkey) locally in static RAM
    Sha256Static::hashChallenge(frame.payload, g_pubkey64, g_digest32);

    // 2. Wake ATECC608A, sign digest inside Slot 0 hardware, sleep immediately
    if (g_atecc.wake() && g_atecc.signDigest(ATECC608A_KEY_SLOT, g_digest32, g_sig64)) {
      g_atecc.sleep();
      const size_t out_len = NutsMeshFrame::encodeAuth(g_sig64, g_tx_frame);
      if (out_len > 0) {
        emitMeshFrame(g_tx_frame, out_len);
      }
    } else {
      g_atecc.sleep();
      Serial.println("ERR atecc608a_sign_failed");
    }
    return;
  }

  if (frame.type == FrameType::RX) {
    Serial.print("NUTS> ");
    Serial.write(frame.payload, frame.payload_len);
    Serial.write('\n');
    return;
  }

  if (frame.type == FrameType::AUTH_OK) {
    Serial.print("AUTH_OK ");
    Serial.write(frame.payload, frame.payload_len);
    Serial.write('\n');
    return;
  }

  if (frame.type == FrameType::AUTH_ERR) {
    Serial.print("AUTH_ERR ");
    Serial.write(frame.payload, frame.payload_len);
    Serial.write('\n');
  }
}

void processSerialLine(const char *line) {
  if (strncmp(line, "FRAME ", 6) == 0) {
    const size_t n = hexDecode(line + 6, g_rx_frame, sizeof(g_rx_frame));
    if (n > 0) handleIncomingMeshFrame(g_rx_frame, n);
    return;
  }
  if (strcmp(line, "HELLO") == 0) {
    sendHello();
    return;
  }
  if (strncmp(line, "SAY ", 4) == 0) {
    const char *msg = line + 4;
    const size_t n = NutsMeshFrame::encodeTx(msg, strlen(msg), g_tx_frame);
    if (n > 0) emitMeshFrame(g_tx_frame, n);
  }
}

} // namespace

void setup() {
  Serial.begin(SERIAL_BAUD);
  Wire.begin();
  Wire.setClock(100000); // 100kHz standard I2C for reliable ATECC608A wake pulse

  memset(g_pubkey64, 0, sizeof(g_pubkey64));
  memset(g_digest32, 0, sizeof(g_digest32));
  memset(g_sig64, 0, sizeof(g_sig64));

  if (g_atecc.wake() && g_atecc.readPublicKey(ATECC608A_KEY_SLOT, g_pubkey64)) {
    g_ecc_ready = true;
    g_atecc.sleep();
    Serial.println("BOOT durable-nuts RAK4631+ATECC608A OK");
    sendHello();
  } else {
    g_atecc.sleep();
    Serial.println("BOOT ERR ATECC608A not detected on I2C 0x60");
  }
}

void loop() {
  while (Serial.available() > 0) {
    const int ch = Serial.read();
    if (ch < 0) break;
    if (ch == '\r') continue;
    if (ch == '\n') {
      g_serial_line[g_serial_len] = '\0';
      if (g_serial_len > 0) {
        processSerialLine(g_serial_line);
      }
      g_serial_len = 0;
    } else if (g_serial_len + 1 < sizeof(g_serial_line)) {
      g_serial_line[g_serial_len++] = static_cast<char>(ch);
    }
  }
}
