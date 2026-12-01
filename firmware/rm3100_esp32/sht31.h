// sht31.h — minimal Sensirion SHT31-D driver over I2C, single-shot, no clock stretching.
//
// Single-shot high repeatability only: no periodic mode, no clock stretching, no alert
// thresholds. A conversion is started with startMeasurement() and the result collected
// with readResult() once CONV_MS has passed, so the caller never blocks on the bus.
//
// Proven by prototypes/sht31 (deleted with this change): the sensor NACKs or corrupts its
// reply to any command sent mid-conversion, so every other call here (heater, status,
// serial, present) must wait for an in-flight measurement to finish first.
#pragma once
#include <Arduino.h>
#include <Wire.h>

namespace sht31 {

constexpr uint8_t  ADDR    = 0x44;  // ADR floating or to GND (0x45 with ADR to 3V3)
constexpr uint32_t CONV_MS = 16;    // high-repeatability conversion, datasheet max 15 ms

constexpr uint16_t CMD_MEAS_HIGH    = 0x2400;  // single shot, high repeatability, no stretching
constexpr uint16_t CMD_SOFT_RESET   = 0x30A2;
constexpr uint16_t CMD_HEATER_ON    = 0x306D;
constexpr uint16_t CMD_HEATER_OFF   = 0x3066;
constexpr uint16_t CMD_READ_STATUS  = 0xF32D;
constexpr uint16_t CMD_CLEAR_STATUS = 0x3041;
constexpr uint16_t CMD_READ_SERIAL  = 0x3780;
constexpr uint16_t CMD_BREAK        = 0x3093;

constexpr uint16_t STATUS_HEATER = 1 << 13;    // status register bit 13

inline uint8_t crc8(const uint8_t *d, size_t n) {    // poly 0x31, init 0xFF
  uint8_t c = 0xFF;
  for (size_t i = 0; i < n; i++) {
    c ^= d[i];
    for (int b = 0; b < 8; b++) c = (c & 0x80) ? (uint8_t)((c << 1) ^ 0x31) : (uint8_t)(c << 1);
  }
  return c;
}

inline bool command(uint16_t cmd) {
  Wire.beginTransmission(ADDR);
  Wire.write((uint8_t)(cmd >> 8));
  Wire.write((uint8_t)(cmd & 0xFF));
  return Wire.endTransmission() == 0;
}

inline bool readBytes(uint8_t *buf, size_t n) {
  if (Wire.requestFrom(ADDR, (uint8_t)n) != n) return false;
  for (size_t i = 0; i < n; i++) buf[i] = Wire.read();
  return true;
}

// Address probe. Only valid while no conversion is in flight: the sensor NACKs while busy.
inline bool present() {
  Wire.beginTransmission(ADDR);
  return Wire.endTransmission() == 0;
}

inline bool startMeasurement() { return command(CMD_MEAS_HIGH); }

// Collect a finished conversion. False on a transfer error or a bad SHT31 CRC-8.
inline bool readResult(float &tC, float &rhPct) {
  uint8_t b[6];
  if (!readBytes(b, 6)) return false;
  if (crc8(b, 2) != b[2] || crc8(b + 3, 2) != b[5]) return false;
  uint16_t rawT = ((uint16_t)b[0] << 8) | b[1];
  uint16_t rawH = ((uint16_t)b[3] << 8) | b[4];
  tC    = -45.0f + 175.0f * rawT / 65535.0f;
  rhPct = 100.0f * rawH / 65535.0f;
  return true;
}

inline bool setHeater(bool on) { return command(on ? CMD_HEATER_ON : CMD_HEATER_OFF); }

inline bool readStatus(uint16_t &status) {
  if (!command(CMD_READ_STATUS)) return false;
  uint8_t b[3];
  if (!readBytes(b, 3)) return false;
  if (crc8(b, 2) != b[2]) return false;
  status = ((uint16_t)b[0] << 8) | b[1];
  return true;
}

// Serial number, 0 on a transfer or CRC-8 failure. Prototype hardware reads 0x12345678.
inline uint32_t readSerial() {
  if (!command(CMD_READ_SERIAL)) return 0;
  delay(1);                                    // the reply isn't ready immediately
  uint8_t b[6];
  if (!readBytes(b, 6)) return 0;
  if (crc8(b, 2) != b[2] || crc8(b + 3, 2) != b[5]) return 0;
  return ((uint32_t)b[0] << 24) | ((uint32_t)b[1] << 16) | ((uint32_t)b[3] << 8) | b[4];
}

// Probe, cancel anything a previous session left running, soft reset (heater off,
// status cleared). Returns false if the sensor is absent. Blocks for ~3 ms.
inline bool begin() {
  if (!present()) return false;
  command(CMD_BREAK);                          // leave periodic mode if it was ever entered
  delay(1);
  if (!command(CMD_SOFT_RESET)) return false;
  delay(2);                                    // datasheet: 1.5 ms to restart
  return true;
}

}  // namespace sht31
