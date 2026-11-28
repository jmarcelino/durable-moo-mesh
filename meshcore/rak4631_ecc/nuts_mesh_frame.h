#pragma once

#include <stddef.h>
#include <stdint.h>

#include "nuts_ecc_config.h"

namespace nuts_ecc {

struct DecodedFrame {
  FrameType type;
  uint8_t payload[FRAME_MAX_PAYLOAD];
  size_t payload_len;
};

// Static-buffer MeshCore MOO/NUTS direct-message frame codec.
// All frames strictly fit inside LORA_MAX_PACKET_BYTES (160 bytes).
class NutsMeshFrame {
public:
  static size_t encodeHello(
      const uint8_t pubkey64[P256_PUBKEY_RAW_BYTES],
      const char *callsign,
      uint8_t out_buf[LORA_MAX_PACKET_BYTES]);

  static size_t encodeAuth(
      const uint8_t sig64[P256_SIG_RAW_BYTES],
      uint8_t out_buf[LORA_MAX_PACKET_BYTES]);

  static size_t encodeTx(
      const char *text,
      size_t text_len,
      uint8_t out_buf[LORA_MAX_PACKET_BYTES]);

  static size_t encodeChallenge(
      const uint8_t nonce32[CHALLENGE_NONCE_BYTES],
      uint8_t out_buf[LORA_MAX_PACKET_BYTES]);

  static bool decode(
      const uint8_t *in_buf,
      size_t in_len,
      DecodedFrame &out_frame);
};

} // namespace nuts_ecc
