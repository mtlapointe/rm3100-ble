// frame.h — SLIP-style framing with CRC-16/CCITT-FALSE (Umbra MSS convention)
// FEND 0x7E, FESC 0x7D, 0x7E -> 7D 5E, 0x7D -> 7D 5D, CRC little-endian. See docs/PROTOCOL.md.
#pragma once
#include <Arduino.h>

namespace frame {

constexpr uint8_t FEND  = 0x7E;
constexpr uint8_t FESC  = 0x7D;
constexpr uint8_t TFEND = 0x5E;
constexpr uint8_t TFESC = 0x5D;

constexpr size_t MAX_BODY = 128;                       // unescaped bytes incl. CRC
constexpr size_t encodedMax(size_t n) { return 2 * (n + 2) + 2; }

inline uint16_t crc16(const uint8_t *d, size_t n, uint16_t crc = 0xFFFF) {
  for (size_t i = 0; i < n; i++) {
    crc ^= (uint16_t)d[i] << 8;
    for (int b = 0; b < 8; b++) crc = (crc & 0x8000) ? (uint16_t)((crc << 1) ^ 0x1021) : (uint16_t)(crc << 1);
  }
  return crc;
}

// Encode an unescaped packet into `out` (size >= encodedMax(n)). Returns bytes written.
inline size_t encode(const uint8_t *pkt, size_t n, uint8_t *out) {
  size_t k = 0;
  auto put = [&](uint8_t b) {
    if (b == FEND)      { out[k++] = FESC; out[k++] = TFEND; }
    else if (b == FESC) { out[k++] = FESC; out[k++] = TFESC; }
    else                  out[k++] = b;
  };
  uint16_t crc = crc16(pkt, n);
  out[k++] = FEND;
  for (size_t i = 0; i < n; i++) put(pkt[i]);
  put(crc & 0xFF);
  put(crc >> 8);
  out[k++] = FEND;
  return k;
}

// Byte-at-a-time stream decoder. push() returns true when a CRC-valid packet is ready;
// then packet()/length() give the unescaped packet without its CRC.
class Decoder {
 public:
  bool push(uint8_t b) {
    if (b == FEND) {
      bool ok = false;
      if (synced_ && !bad_ && len_ >= 3) {
        uint16_t rx = buf_[len_ - 2] | (uint16_t)buf_[len_ - 1] << 8;
        if (crc16(buf_, len_ - 2) == rx) { pktLen_ = len_ - 2; ok = true; }
        else crcErrors++;
      } else if (synced_ && bad_) {
        crcErrors++;
      }
      synced_ = true; len_ = 0; esc_ = false; bad_ = false;
      return ok;
    }
    if (!synced_ || bad_) return false;                 // ignore pre-sync junk (boot banner)
    if (b == FESC) { esc_ = true; return false; }
    if (esc_) {
      esc_ = false;
      if (b == TFEND) b = FEND;
      else if (b == TFESC) b = FESC;
      else { bad_ = true; return false; }
    }
    if (len_ >= MAX_BODY) { bad_ = true; return false; }
    buf_[len_++] = b;
    return false;
  }
  const uint8_t *packet() const { return buf_; }
  size_t length() const { return pktLen_; }
  uint32_t crcErrors = 0;

 private:
  uint8_t buf_[MAX_BODY];
  size_t len_ = 0, pktLen_ = 0;
  bool esc_ = false, bad_ = false, synced_ = false;
};

}  // namespace frame
