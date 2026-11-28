#pragma once

#include <stddef.h>
#include <stdint.h>

#include "nuts_ecc_config.h"

namespace nuts_ecc {

// Minimal I2C bus abstraction so the ATECC608A driver runs on RAK4631 Arduino Wire
// and compiles cleanly in host unit tests with zero dynamic allocation.
struct I2cBus {
  bool (*write)(uint8_t addr7, const uint8_t *data, size_t len, void *ctx);
  bool (*read)(uint8_t addr7, uint8_t *out, size_t len, void *ctx);
  void (*delay_ms)(uint32_t ms, void *ctx);
  void *ctx;
};

class Atecc608aDriver {
public:
  Atecc608aDriver(I2cBus bus, uint8_t i2c_addr = ATECC608A_I2C_ADDR);

  // Wake device from sleep and verify 0x11 status token.
  bool wake();

  // Put ATECC608A back into ultra-low-power sleep (<150nA).
  bool sleep();

  // Read 64-byte raw P-256 public key (X || Y) derived from private key in `slot`
  // via GenKey (Mode 0x00: compute public key only). Private key never leaves chip.
  bool readPublicKey(uint8_t slot, uint8_t out_pubkey64[P256_PUBKEY_RAW_BYTES]);

  // Sign a 32-byte SHA-256 digest using private key in `slot` via:
  //   1. Nonce (Mode 0x03 pass-through -> TempKey)
  //   2. Sign  (Mode 0x80 external TempKey -> raw 64-byte R || S)
  bool signDigest(
      uint8_t slot,
      const uint8_t digest32[SHA256_DIGEST_BYTES],
      uint8_t out_sig64[P256_SIG_RAW_BYTES]);

  // Microchip ATECC608A CRC-16 (poly 0x8005, little-endian output).
  static uint16_t computeCrc16(const uint8_t *data, size_t len);

private:
  bool transact(
      uint8_t opcode,
      uint8_t param1,
      uint16_t param2,
      const uint8_t *payload,
      size_t payload_len,
      uint32_t exec_delay_ms,
      uint8_t *resp_out,
      size_t expected_resp_len);

  I2cBus bus_;
  uint8_t i2c_addr_;
  uint8_t tx_buf_[80];
  uint8_t rx_buf_[80];
};

} // namespace nuts_ecc
