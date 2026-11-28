#pragma once

#include <stddef.h>
#include <stdint.h>

namespace nuts_ecc {

// Zero-heap FIPS 180-4 SHA-256 context for nRF52840 / RAK4631.
class Sha256Static {
public:
  void init();
  void update(const uint8_t *data, size_t len);
  void finish(uint8_t out_digest[32]);

  static void hashChallenge(
      const uint8_t nonce[32],
      const uint8_t pubkey[64],
      uint8_t out_digest[32]);

private:
  void transform(const uint8_t block[64]);

  uint32_t state_[8];
  uint64_t bit_len_;
  uint8_t buffer_[64];
  size_t buffer_len_;
};

} // namespace nuts_ecc
