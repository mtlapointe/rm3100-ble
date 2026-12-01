// protocol.h — command IDs, flags and payload sizes. Keep in sync with docs/PROTOCOL.md.
#pragma once
#include <Arduino.h>

namespace proto {

constexpr uint8_t FW_MAJOR = 1, FW_MINOR = 1, FW_PATCH = 0;
constexpr uint32_t FW_DATE = 20261130;

constexpr uint8_t RESPONSE = 0x7F;

constexpr uint8_t CMD_SET_TELEMETRY_CADENCE_HZ = 0x01;
constexpr uint8_t CMD_SET_MAG_CONSTANTS        = 0x02;  // reserved (calibration)
constexpr uint8_t CMD_APPLY_DEFAULTS           = 0x03;  // reserved
constexpr uint8_t CMD_RETURN_CONFIG            = 0x04;
constexpr uint8_t CMD_RUN_BIST                 = 0x10;
constexpr uint8_t CMD_RESET_COUNTERS           = 0x11;
constexpr uint8_t CMD_SET_HEATER               = 0x12;
constexpr uint8_t TLM_TELEMETRY                = 0x80;
constexpr uint8_t TLM_TEMPERATURE              = 0x81;

constexpr uint8_t MAX_RATE_HZ     = 50;
constexpr uint8_t DEFAULT_RATE_HZ = 10;

constexpr uint8_t FLAG_I2C_ERROR    = 1 << 0;
constexpr uint8_t FLAG_OUT_OF_RANGE = 1 << 1;
constexpr uint8_t FLAG_OVERRUN      = 1 << 2;
constexpr uint8_t FLAG_BLE_DROP     = 1 << 3;
constexpr uint8_t FLAG_NO_SENSOR    = 1 << 4;
constexpr uint8_t FLAG_HEATER_ON    = 1 << 5;   // Temperature Telemetry only

constexpr size_t TELEMETRY_LEN   = 19;
constexpr size_t TEMPERATURE_LEN = 13;
constexpr size_t CONFIG_LEN      = 36;   // 26 in protocol 1.0; the SHT31 fields are appended

// Little-endian writers (ESP32 is little-endian, but be explicit).
inline uint8_t *putU8(uint8_t *p, uint8_t v) { *p++ = v; return p; }
inline uint8_t *putU16(uint8_t *p, uint16_t v) { *p++ = v; *p++ = v >> 8; return p; }
inline uint8_t *putU32(uint8_t *p, uint32_t v) { for (int i = 0; i < 4; i++) *p++ = v >> (8 * i); return p; }
inline uint8_t *putF32(uint8_t *p, float f) { uint32_t v; memcpy(&v, &f, 4); return putU32(p, v); }

}  // namespace proto
