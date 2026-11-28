#include "nuts_mesh_frame.h"

#include <string.h>

namespace nuts_ecc {

namespace {

size_t writeHeader(FrameType type, size_t payload_len, uint8_t out_buf[LORA_MAX_PACKET_BYTES]) {
  memcpy(out_buf, FRAME_MAGIC, sizeof(FRAME_MAGIC));
  out_buf[8] = FRAME_VERSION;
  out_buf[9] = static_cast<uint8_t>(type);
  out_buf[10] = static_cast<uint8_t>(payload_len);
  return FRAME_HEADER_BYTES;
}

} // namespace

size_t NutsMeshFrame::encodeHello(
    const uint8_t pubkey64[P256_PUBKEY_RAW_BYTES],
    const char *callsign,
    uint8_t out_buf[LORA_MAX_PACKET_BYTES]) {
  size_t clen = callsign ? strlen(callsign) : 0;
  if (clen < 2 || clen > CALLSIGN_MAX_BYTES) return 0;

  const size_t payload_len = P256_PUBKEY_RAW_BYTES + 1 + clen;
  if (payload_len > FRAME_MAX_PAYLOAD) return 0;

  size_t pos = writeHeader(FrameType::HELLO, payload_len, out_buf);
  memcpy(&out_buf[pos], pubkey64, P256_PUBKEY_RAW_BYTES);
  pos += P256_PUBKEY_RAW_BYTES;
  out_buf[pos++] = static_cast<uint8_t>(clen);
  memcpy(&out_buf[pos], callsign, clen);
  pos += clen;
  return pos;
}

size_t NutsMeshFrame::encodeAuth(
    const uint8_t sig64[P256_SIG_RAW_BYTES],
    uint8_t out_buf[LORA_MAX_PACKET_BYTES]) {
  size_t pos = writeHeader(FrameType::AUTH, P256_SIG_RAW_BYTES, out_buf);
  memcpy(&out_buf[pos], sig64, P256_SIG_RAW_BYTES);
  pos += P256_SIG_RAW_BYTES;
  return pos;
}

size_t NutsMeshFrame::encodeTx(
    const char *text,
    size_t text_len,
    uint8_t out_buf[LORA_MAX_PACKET_BYTES]) {
  if (!text || text_len == 0) return 0;
  if (text_len > FRAME_MAX_PAYLOAD) {
    text_len = FRAME_MAX_PAYLOAD;
  }
  size_t pos = writeHeader(FrameType::TX, text_len, out_buf);
  memcpy(&out_buf[pos], text, text_len);
  pos += text_len;
  return pos;
}

size_t NutsMeshFrame::encodeChallenge(
    const uint8_t nonce32[CHALLENGE_NONCE_BYTES],
    uint8_t out_buf[LORA_MAX_PACKET_BYTES]) {
  size_t pos = writeHeader(FrameType::CHALLENGE, CHALLENGE_NONCE_BYTES, out_buf);
  memcpy(&out_buf[pos], nonce32, CHALLENGE_NONCE_BYTES);
  pos += CHALLENGE_NONCE_BYTES;
  return pos;
}

bool NutsMeshFrame::decode(
    const uint8_t *in_buf,
    size_t in_len,
    DecodedFrame &out_frame) {
  if (!in_buf || in_len < FRAME_HEADER_BYTES || in_len > LORA_MAX_PACKET_BYTES) {
    return false;
  }
  if (memcmp(in_buf, FRAME_MAGIC, sizeof(FRAME_MAGIC)) != 0) {
    return false;
  }
  if (in_buf[8] != FRAME_VERSION) {
    return false;
  }
  const size_t payload_len = static_cast<size_t>(in_buf[10]);
  if (payload_len > FRAME_MAX_PAYLOAD || FRAME_HEADER_BYTES + payload_len != in_len) {
    return false;
  }

  out_frame.type = static_cast<FrameType>(in_buf[9]);
  out_frame.payload_len = payload_len;
  if (payload_len > 0) {
    memcpy(out_frame.payload, &in_buf[FRAME_HEADER_BYTES], payload_len);
  }
  return true;
}

} // namespace nuts_ecc
