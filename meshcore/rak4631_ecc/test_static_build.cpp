#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "atecc608a_driver.h"
#include "nuts_mesh_frame.h"
#include "sha256_static.h"

// Trap any accidental dynamic heap allocation in the embedded C++ code!
void *operator new(size_t) {
  fprintf(stderr, "FATAL: dynamic operator new called in embedded code!\n");
  abort();
}
void *operator new[](size_t) {
  fprintf(stderr, "FATAL: dynamic operator new[] called in embedded code!\n");
  abort();
}

namespace {

using namespace nuts_ecc;

struct MockI2cState {
  uint8_t last_cmd[80];
  size_t last_cmd_len = 0;
  uint8_t fake_pubkey[64];
  uint8_t fake_sig[64];
  bool awake = false;
};

bool mockWrite(uint8_t addr7, const uint8_t *data, size_t len, void *ctx) {
  auto *st = static_cast<MockI2cState *>(ctx);
  if (addr7 == 0x00) {
    st->awake = true;
    st->last_cmd_len = 0;
    return true;
  }
  if (len == 1 && data[0] == 0x01) {
    st->awake = false;
    return true;
  }
  if (len <= sizeof(st->last_cmd)) {
    memcpy(st->last_cmd, data, len);
    st->last_cmd_len = len;
  }
  return true;
}

bool mockRead(uint8_t, uint8_t *out, size_t len, void *ctx) {
  auto *st = static_cast<MockI2cState *>(ctx);
  if (!st->awake) return false;

  if (st->last_cmd_len == 0 && len == 4) {
    // Wake token: 04 11 33 43
    out[0] = 0x04;
    out[1] = 0x11;
    const uint16_t crc = Atecc608aDriver::computeCrc16(out, 2);
    out[2] = static_cast<uint8_t>(crc & 0xffu);
    out[3] = static_cast<uint8_t>((crc >> 8) & 0xffu);
    return true;
  }

  const uint8_t op = st->last_cmd[2];
  if (op == 0x40 && len == 67) {
    // GenKey response
    out[0] = 67;
    memcpy(&out[1], st->fake_pubkey, 64);
    const uint16_t crc = Atecc608aDriver::computeCrc16(out, 65);
    out[65] = static_cast<uint8_t>(crc & 0xffu);
    out[66] = static_cast<uint8_t>((crc >> 8) & 0xffu);
    return true;
  }
  if (op == 0x16 && len == 4) {
    // Nonce passthrough OK
    out[0] = 4;
    out[1] = 0x00;
    const uint16_t crc = Atecc608aDriver::computeCrc16(out, 2);
    out[2] = static_cast<uint8_t>(crc & 0xffu);
    out[3] = static_cast<uint8_t>((crc >> 8) & 0xffu);
    return true;
  }
  if (op == 0x41 && len == 67) {
    // Sign response
    out[0] = 67;
    memcpy(&out[1], st->fake_sig, 64);
    const uint16_t crc = Atecc608aDriver::computeCrc16(out, 65);
    out[65] = static_cast<uint8_t>(crc & 0xffu);
    out[66] = static_cast<uint8_t>((crc >> 8) & 0xffu);
    return true;
  }
  return false;
}

void mockDelay(uint32_t, void *) {}

} // namespace

int main() {
  using namespace nuts_ecc;

  // 1. Verify FIPS 180-4 SHA-256("abc")
  static const uint8_t abc[3] = { 'a', 'b', 'c' };
  static const uint8_t expected_abc[32] = {
    0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea,
    0x41, 0x41, 0x40, 0xde, 0x5d, 0xae, 0x22, 0x23,
    0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c,
    0xb4, 0x10, 0xff, 0x61, 0xf2, 0x00, 0x15, 0xad
  };
  uint8_t digest[32];
  Sha256Static sha;
  sha.init();
  sha.update(abc, 3);
  sha.finish(digest);
  assert(memcmp(digest, expected_abc, 32) == 0);

  // 2. Verify ATECC608A CRC-16 on wake packet [0x04, 0x11] -> 0x4333 (bytes 0x33, 0x43)
  static const uint8_t wake_hdr[2] = { 0x04, 0x11 };
  const uint16_t wake_crc = Atecc608aDriver::computeCrc16(wake_hdr, 2);
  assert((wake_crc & 0xffu) == 0x33u);
  assert(((wake_crc >> 8) & 0xffu) == 0x43u);

  // 3. Verify ATECC608A GenKey + Nonce + Sign with mock I2C
  MockI2cState mock;
  for (size_t i = 0; i < 64; ++i) {
    mock.fake_pubkey[i] = static_cast<uint8_t>(i + 1);
    mock.fake_sig[i] = static_cast<uint8_t>(0xa0 + (i & 0x3f));
  }
  I2cBus bus = { mockWrite, mockRead, mockDelay, &mock };
  Atecc608aDriver drv(bus);
  assert(drv.wake());
  uint8_t pub[64];
  assert(drv.readPublicKey(0, pub));
  assert(memcmp(pub, mock.fake_pubkey, 64) == 0);

  uint8_t nonce[32];
  memset(nonce, 0x42, sizeof(nonce));
  uint8_t challenge_digest[32];
  Sha256Static::hashChallenge(nonce, pub, challenge_digest);

  uint8_t sig[64];
  assert(drv.signDigest(0, challenge_digest, sig));
  assert(memcmp(sig, mock.fake_sig, 64) == 0);
  assert(drv.sleep());

  // 4. Verify compact MOO/NUTS frame codec (<= 160 bytes)
  uint8_t pkt[LORA_MAX_PACKET_BYTES];
  DecodedFrame decoded;

  const size_t hello_len = NutsMeshFrame::encodeHello(pub, "CT1RCCN", pkt);
  assert(hello_len == FRAME_HEADER_BYTES + 64 + 1 + 7);
  assert(hello_len <= LORA_MAX_PACKET_BYTES);
  assert(NutsMeshFrame::decode(pkt, hello_len, decoded));
  assert(decoded.type == FrameType::HELLO);
  assert(memcmp(decoded.payload, pub, 64) == 0);

  const size_t auth_len = NutsMeshFrame::encodeAuth(sig, pkt);
  assert(auth_len == FRAME_HEADER_BYTES + 64);
  assert(NutsMeshFrame::decode(pkt, auth_len, decoded));
  assert(decoded.type == FrameType::AUTH);
  assert(memcmp(decoded.payload, sig, 64) == 0);

  printf("rak4631_ecc static C++ unit test PASSED (zero heap allocations)\n");
  return 0;
}
