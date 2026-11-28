#pragma once

#include <stddef.h>
#include <stdint.h>

namespace nuts_ecc {

// WisBlock RAK4631 (nRF52840) + ATECC608A I2C defaults
constexpr uint8_t ATECC608A_I2C_ADDR = 0x60; // 7-bit address (0xC0 write / 0xC1 read)
constexpr uint8_t ATECC608A_KEY_SLOT = 0x00; // Slot 0: locked ECDSA P-256 private key

// EU868 MeshCore LoRa radio defaults
constexpr float LORA_FREQ_MHZ = 868.1f;
constexpr size_t LORA_MAX_PACKET_BYTES = 160;

// Compact MeshCore direct-message framing ("MOO/NUTS" magic)
constexpr uint8_t FRAME_MAGIC[8] = { 'M', 'O', 'O', '/', 'N', 'U', 'T', 'S' };
constexpr uint8_t FRAME_VERSION = 0x01;
constexpr size_t FRAME_HEADER_BYTES = 11; // 8 magic + 1 ver + 1 type + 1 payload_len
constexpr size_t FRAME_MAX_PAYLOAD = LORA_MAX_PACKET_BYTES - FRAME_HEADER_BYTES;

constexpr size_t P256_PUBKEY_RAW_BYTES = 64; // X(32) || Y(32) from ATECC608A
constexpr size_t P256_SIG_RAW_BYTES = 64;    // R(32) || S(32) from ATECC608A
constexpr size_t CHALLENGE_NONCE_BYTES = 32;
constexpr size_t SHA256_DIGEST_BYTES = 32;
constexpr size_t CALLSIGN_MAX_BYTES = 16;

enum class FrameType : uint8_t {
  HELLO     = 0x01, // payload: pubkey(64) || callsign_len(1) || callsign(2..16)
  CHALLENGE = 0x02, // payload: nonce(32)
  AUTH      = 0x03, // payload: sig_r_s(64)
  TX        = 0x04, // payload: utf8_line(1..149)
  RX        = 0x05, // payload: utf8_line(1..149)
  AUTH_OK   = 0x06, // payload: pubkey_fp(16)
  AUTH_ERR  = 0x07, // payload: reason_utf8
};

} // namespace nuts_ecc
