#include "atecc608a_driver.h"

#include <string.h>

namespace nuts_ecc {

namespace {

constexpr uint8_t WORD_ADDR_SLEEP   = 0x01;
constexpr uint8_t WORD_ADDR_COMMAND = 0x03;

constexpr uint8_t OP_NONCE  = 0x16;
constexpr uint8_t OP_GENKEY = 0x40;
constexpr uint8_t OP_SIGN   = 0x41;

constexpr uint8_t NONCE_MODE_PASSTHROUGH = 0x03;
constexpr uint8_t GENKEY_MODE_PUBKEY     = 0x00;
constexpr uint8_t SIGN_MODE_EXTERNAL     = 0x80;

} // namespace

Atecc608aDriver::Atecc608aDriver(I2cBus bus, uint8_t i2c_addr)
    : bus_(bus), i2c_addr_(i2c_addr) {
  memset(tx_buf_, 0, sizeof(tx_buf_));
  memset(rx_buf_, 0, sizeof(rx_buf_));
}

uint16_t Atecc608aDriver::computeCrc16(const uint8_t *data, size_t len) {
  uint16_t crc = 0x0000u;
  constexpr uint16_t poly = 0x8005u;
  for (size_t i = 0; i < len; ++i) {
    for (uint8_t shift = 0x01u; shift > 0u; shift <<= 1) {
      const uint8_t data_bit = (data[i] & shift) ? 1u : 0u;
      const uint8_t crc_bit = static_cast<uint8_t>(crc >> 15);
      crc <<= 1;
      if (data_bit != crc_bit) {
        crc ^= poly;
      }
    }
  }
  return crc;
}

bool Atecc608aDriver::wake() {
  // Send 0x00 to general-call address 0x00 to hold SDA low >= 60us (tWLO).
  const uint8_t zero = 0x00;
  bus_.write(0x00, &zero, 1, bus_.ctx);
  bus_.delay_ms(2, bus_.ctx); // tWHI >= 1.5ms

  uint8_t token[4] = { 0, 0, 0, 0 };
  if (!bus_.read(i2c_addr_, token, sizeof(token), bus_.ctx)) {
    return false;
  }
  // Expected wake response: count=0x04, status=0x11, crc=0x33,0x43
  if (token[0] != 0x04 || token[1] != 0x11) {
    return false;
  }
  const uint16_t expected_crc = computeCrc16(token, 2);
  const uint16_t got_crc = static_cast<uint16_t>(token[2]) | (static_cast<uint16_t>(token[3]) << 8);
  return expected_crc == got_crc;
}

bool Atecc608aDriver::sleep() {
  const uint8_t word = WORD_ADDR_SLEEP;
  return bus_.write(i2c_addr_, &word, 1, bus_.ctx);
}

bool Atecc608aDriver::transact(
    uint8_t opcode,
    uint8_t param1,
    uint16_t param2,
    const uint8_t *payload,
    size_t payload_len,
    uint32_t exec_delay_ms,
    uint8_t *resp_out,
    size_t expected_resp_len) {
  // Packet: [word_addr=0x03][count][opcode][param1][param2_lo][param2_hi][payload...][crc_lo][crc_hi]
  const size_t count = 1 + 1 + 1 + 2 + payload_len + 2;
  if (count + 1 > sizeof(tx_buf_) || expected_resp_len + 3 > sizeof(rx_buf_)) {
    return false;
  }

  tx_buf_[0] = WORD_ADDR_COMMAND;
  tx_buf_[1] = static_cast<uint8_t>(count);
  tx_buf_[2] = opcode;
  tx_buf_[3] = param1;
  tx_buf_[4] = static_cast<uint8_t>(param2 & 0xffu);
  tx_buf_[5] = static_cast<uint8_t>((param2 >> 8) & 0xffu);
  if (payload_len > 0 && payload != nullptr) {
    memcpy(&tx_buf_[6], payload, payload_len);
  }
  const uint16_t crc = computeCrc16(&tx_buf_[1], count - 2);
  tx_buf_[count - 1] = static_cast<uint8_t>(crc & 0xffu);
  tx_buf_[count]     = static_cast<uint8_t>((crc >> 8) & 0xffu);

  if (!bus_.write(i2c_addr_, tx_buf_, count + 1, bus_.ctx)) {
    return false;
  }

  bus_.delay_ms(exec_delay_ms, bus_.ctx);

  const size_t rx_total = expected_resp_len + 3; // [count][data...][crc_lo][crc_hi]
  if (!bus_.read(i2c_addr_, rx_buf_, rx_total, bus_.ctx)) {
    return false;
  }

  if (rx_buf_[0] != static_cast<uint8_t>(rx_total)) {
    return false;
  }
  const uint16_t resp_crc = computeCrc16(rx_buf_, rx_total - 2);
  const uint16_t got_crc =
      static_cast<uint16_t>(rx_buf_[rx_total - 2]) |
      (static_cast<uint16_t>(rx_buf_[rx_total - 1]) << 8);
  if (resp_crc != got_crc) {
    return false;
  }

  if (resp_out != nullptr && expected_resp_len > 0) {
    memcpy(resp_out, &rx_buf_[1], expected_resp_len);
  }
  return true;
}

bool Atecc608aDriver::readPublicKey(uint8_t slot, uint8_t out_pubkey64[P256_PUBKEY_RAW_BYTES]) {
  return transact(
      OP_GENKEY,
      GENKEY_MODE_PUBKEY,
      static_cast<uint16_t>(slot),
      nullptr,
      0,
      115, // GenKey max execution time
      out_pubkey64,
      P256_PUBKEY_RAW_BYTES);
}

bool Atecc608aDriver::signDigest(
    uint8_t slot,
    const uint8_t digest32[SHA256_DIGEST_BYTES],
    uint8_t out_sig64[P256_SIG_RAW_BYTES]) {
  uint8_t status = 0xff;
  // Step 1: Load 32-byte digest into TempKey via Nonce pass-through
  if (!transact(
          OP_NONCE,
          NONCE_MODE_PASSTHROUGH,
          0x0000u,
          digest32,
          SHA256_DIGEST_BYTES,
          10,
          &status,
          1)) {
    return false;
  }
  if (status != 0x00) {
    return false;
  }

  // Step 2: Hardware ECDSA P-256 Sign over TempKey using private key in `slot`
  return transact(
      OP_SIGN,
      SIGN_MODE_EXTERNAL,
      static_cast<uint16_t>(slot),
      nullptr,
      0,
      70, // Sign max execution time
      out_sig64,
      P256_SIG_RAW_BYTES);
}

} // namespace nuts_ecc
