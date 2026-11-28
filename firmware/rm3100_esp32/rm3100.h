// rm3100.h — minimal PNI RM3100 driver over I2C, single-measurement (POLL) mode.
#pragma once
#include <Arduino.h>
#include <Wire.h>

namespace rm3100 {

constexpr uint8_t  ADDR        = 0x20;    // SA0 = SA1 = GND
constexpr uint16_t CYCLE_COUNT = 400;     // fixed; ~7 nT resolution
constexpr float    GAIN        = 150.0f;  // LSB per uT at 400 cycles (75 @ 200)
constexpr float    MAX_UT      = 800.0f;  // sensor range

constexpr uint8_t REG_POLL   = 0x00;
constexpr uint8_t REG_CMM    = 0x01;
constexpr uint8_t REG_CCX    = 0x04;
constexpr uint8_t REG_MX     = 0x24;
constexpr uint8_t REG_BIST   = 0x33;
constexpr uint8_t REG_STATUS = 0x34;
constexpr uint8_t REG_REVID  = 0x36;

inline bool writeRegs(uint8_t reg, const uint8_t *data, size_t n) {
  Wire.beginTransmission(ADDR);
  Wire.write(reg);
  Wire.write(data, n);
  return Wire.endTransmission() == 0;
}
inline bool writeReg(uint8_t reg, uint8_t v) { return writeRegs(reg, &v, 1); }

inline bool readRegs(uint8_t reg, uint8_t *buf, size_t n) {
  Wire.beginTransmission(ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;   // repeated start
  if (Wire.requestFrom(ADDR, (uint8_t)n) != n) return false;
  for (size_t i = 0; i < n; i++) buf[i] = Wire.read();
  return true;
}

inline int32_t s24(const uint8_t *b) {
  int32_t v = ((int32_t)b[0] << 16) | ((int32_t)b[1] << 8) | b[2];
  if (v & 0x800000) v |= 0xFF000000;
  return v;
}

inline bool present() {
  Wire.beginTransmission(ADDR);
  return Wire.endTransmission() == 0;
}

// Built-in self-test. Returns the BIST register (bits 4-6 = X/Y/Z ok), or 0 on bus failure.
inline uint8_t selfTest() {
  uint8_t st = 0, bist = 0, junk[9];
  if (!writeReg(REG_BIST, 0x8F)) return 0;     // STE=1, 120 us timeout, 4 LR periods
  writeReg(REG_POLL, 0x70);
  uint32_t t0 = millis();
  while (millis() - t0 < 100) {
    if (readRegs(REG_STATUS, &st, 1) && (st & 0x80)) break;
    delay(1);
  }
  readRegs(REG_BIST, &bist, 1);
  writeReg(REG_BIST, 0x00);                    // leave self-test mode
  readRegs(REG_MX, junk, 9);                   // clear DRDY
  return bist;
}

// Probe, stop continuous mode, set cycle counts. Returns REVID (0 if absent).
inline uint8_t begin() {
  if (!present()) return 0;
  uint8_t rev = 0;
  if (!readRegs(REG_REVID, &rev, 1)) return 0;
  writeReg(REG_CMM, 0x00);                     // POLL mode only
  uint8_t cc[6] = {(uint8_t)(CYCLE_COUNT >> 8), (uint8_t)CYCLE_COUNT,
                   (uint8_t)(CYCLE_COUNT >> 8), (uint8_t)CYCLE_COUNT,
                   (uint8_t)(CYCLE_COUNT >> 8), (uint8_t)CYCLE_COUNT};
  if (!writeRegs(REG_CCX, cc, 6)) return 0;
  return rev;
}

inline bool startPoll() { return writeReg(REG_POLL, 0x70); }   // single measurement, X|Y|Z

// -1 = bus error, 0 = not ready, 1 = ready
inline int dataReady() {
  uint8_t st;
  if (!readRegs(REG_STATUS, &st, 1)) return -1;
  return (st & 0x80) ? 1 : 0;
}

inline bool readUT(float &x, float &y, float &z) {
  uint8_t b[9];
  if (!readRegs(REG_MX, b, 9)) return false;
  x = s24(&b[0]) / GAIN;
  y = s24(&b[3]) / GAIN;
  z = s24(&b[6]) / GAIN;
  return true;
}

}  // namespace rm3100
