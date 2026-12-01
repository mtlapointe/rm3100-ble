// sht31_proto.ino — PROTOTYPE, throwaway. Not the production firmware.
//
// Question this answers: does the SHT31-D work on the same I2C bus as the RM3100,
// with both sensors polled at once, before we fold it into rm3100_esp32.ino?
//
// Board: "ESP32 Dev Module" (Espressif core 3.x). No extra libraries.
// Wiring: SHT31-D SCL -> GPIO22, SDA -> GPIO21 (shared with RM3100), VIN -> 3V3, GND -> GND.
//         ADR floating/GND = 0x44, ADR to 3V3 = 0x45.
//
// USB serial, 115200, plain text both ways (PuTTY works too):
//   out: one JSON object per line, {"type":"sht"|"rm"|"stat"|"scan"|"info"|"err", ...}
//   in:  text commands, one per line — type "help".
//
// rm3100.h is a copy of firmware/rm3100_esp32/rm3100.h (Arduino can't include across sketch folders).

#include <Wire.h>
#include "rm3100.h"

constexpr int      PIN_SDA  = 21;
constexpr int      PIN_SCL  = 22;
constexpr uint32_t USB_BAUD = 115200;

// ---------------------------------------------------------------- settings (runtime-changeable)
uint32_t g_i2cHz     = 100000;
uint8_t  g_shtAddr   = 0x44;
uint32_t g_shtPeriod = 1000;     // ms between SHT measurements (0 = paused)
char     g_rep       = 'h';      // repeatability h/m/l
uint8_t  g_rmRate    = 10;       // RM3100 Hz (0 = off), to load the bus like the real firmware
bool     g_quietRm   = true;     // don't print every RM sample, just count them

// ---------------------------------------------------------------- counters
uint32_t g_shtOk = 0, g_shtNack = 0, g_shtCrc = 0;
uint32_t g_rmOk = 0, g_rmErr = 0;
float    g_lastX = NAN, g_lastY = NAN, g_lastZ = NAN;

// ---------------------------------------------------------------- SHT31 driver
namespace sht {

constexpr uint16_t CMD_SOFT_RESET   = 0x30A2;
constexpr uint16_t CMD_HEATER_ON    = 0x306D;
constexpr uint16_t CMD_HEATER_OFF   = 0x3066;
constexpr uint16_t CMD_READ_STATUS  = 0xF32D;
constexpr uint16_t CMD_CLEAR_STATUS = 0x3041;
constexpr uint16_t CMD_READ_SERIAL  = 0x3780;
constexpr uint16_t CMD_BREAK        = 0x3093;

// Single shot, clock stretching disabled. Max conversion times from datasheet.
inline uint16_t singleShotCmd(char rep) {
  return rep == 'l' ? 0x2416 : rep == 'm' ? 0x240B : 0x2400;
}
inline uint32_t convMs(char rep) { return rep == 'l' ? 5 : rep == 'm' ? 7 : 16; }

uint8_t crc8(const uint8_t *d, size_t n) {           // poly 0x31, init 0xFF
  uint8_t c = 0xFF;
  for (size_t i = 0; i < n; i++) {
    c ^= d[i];
    for (int b = 0; b < 8; b++) c = (c & 0x80) ? (c << 1) ^ 0x31 : (c << 1);
  }
  return c;
}

// Returns Wire.endTransmission() code (0 = ok, 2 = addr NACK, 3 = data NACK, ...)
uint8_t command(uint16_t cmd) {
  Wire.beginTransmission(g_shtAddr);
  Wire.write(cmd >> 8);
  Wire.write(cmd & 0xFF);
  return Wire.endTransmission();
}

bool readBytes(uint8_t *buf, size_t n) {
  if (Wire.requestFrom(g_shtAddr, (uint8_t)n) != n) return false;
  for (size_t i = 0; i < n; i++) buf[i] = Wire.read();
  return true;
}

bool present() {
  Wire.beginTransmission(g_shtAddr);
  return Wire.endTransmission() == 0;
}

}  // namespace sht

bool g_shtBusy = false;   // a single-shot conversion is in progress

// ---------------------------------------------------------------- output helpers
void printErr(const char *what, int code) {
  Serial.printf("{\"type\":\"err\",\"t\":%lu,\"what\":\"%s\",\"code\":%d}\n", millis(), what, code);
}

void printInfo(const char *msg) {
  Serial.printf("{\"type\":\"info\",\"t\":%lu,\"msg\":\"%s\"}\n", millis(), msg);
}

void printStat() {
  Serial.printf("{\"type\":\"stat\",\"t\":%lu,\"addr\":%u,\"i2cHz\":%lu,\"period\":%lu,\"rep\":\"%c\","
                "\"rmRate\":%u,\"shtOk\":%lu,\"shtNack\":%lu,\"shtCrc\":%lu,\"rmOk\":%lu,\"rmErr\":%lu,"
                "\"rmPresent\":%s,\"shtPresent\":%s}\n",
                millis(), g_shtAddr, g_i2cHz, g_shtPeriod, g_rep, g_rmRate,
                g_shtOk, g_shtNack, g_shtCrc, g_rmOk, g_rmErr,
                rm3100::present() ? "true" : "false",
                g_shtBusy ? "null" : sht::present() ? "true" : "false");   // SHT NACKs while converting
}

void doScan() {
  Serial.printf("{\"type\":\"scan\",\"t\":%lu,\"addrs\":[", millis());
  bool first = true;
  for (uint8_t a = 0x08; a < 0x78; a++) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) {
      Serial.printf("%s%u", first ? "" : ",", a);
      first = false;
    }
  }
  Serial.println("]}");
}

void readStatus() {
  uint8_t b[3];
  uint8_t e = sht::command(sht::CMD_READ_STATUS);
  if (e) { printErr("status_cmd", e); return; }
  if (!sht::readBytes(b, 3)) { printErr("status_read", -1); return; }
  bool crcOk = sht::crc8(b, 2) == b[2];
  uint16_t s = (b[0] << 8) | b[1];
  Serial.printf("{\"type\":\"status\",\"t\":%lu,\"raw\":%u,\"crc\":%s,\"alert\":%d,\"heater\":%d,"
                "\"rhAlert\":%d,\"tAlert\":%d,\"reset\":%d,\"cmdFail\":%d,\"wrCrcFail\":%d}\n",
                millis(), s, crcOk ? "true" : "false",
                (s >> 15) & 1, (s >> 13) & 1, (s >> 11) & 1, (s >> 10) & 1,
                (s >> 4) & 1, (s >> 1) & 1, s & 1);
}

void readSerialNo() {
  uint8_t b[6];
  uint8_t e = sht::command(sht::CMD_READ_SERIAL);
  if (e) { printErr("serial_cmd", e); return; }
  delay(1);
  if (!sht::readBytes(b, 6)) { printErr("serial_read", -1); return; }
  bool ok = sht::crc8(b, 2) == b[2] && sht::crc8(b + 3, 2) == b[5];
  uint32_t sn = ((uint32_t)b[0] << 24) | ((uint32_t)b[1] << 16) | ((uint32_t)b[3] << 8) | b[4];
  Serial.printf("{\"type\":\"serial\",\"t\":%lu,\"sn\":%lu,\"crc\":%s}\n", millis(), sn, ok ? "true" : "false");
}

// ---------------------------------------------------------------- SHT measurement state machine
uint32_t g_shtStartMs = 0, g_shtNextMs = 0;

void serviceSht() {
  uint32_t now = millis();
  if (!g_shtBusy) {
    if (!g_shtPeriod || (int32_t)(now - g_shtNextMs) < 0) return;
    g_shtNextMs = now + g_shtPeriod;
    uint8_t e = sht::command(sht::singleShotCmd(g_rep));
    if (e) { g_shtNack++; printErr("sht_start", e); return; }
    g_shtBusy = true;
    g_shtStartMs = now;
    return;
  }
  if (now - g_shtStartMs < sht::convMs(g_rep)) return;   // RM3100 keeps using the bus meanwhile

  g_shtBusy = false;
  uint8_t b[6];
  uint32_t t0 = micros();
  if (!sht::readBytes(b, 6)) { g_shtNack++; printErr("sht_read", -1); return; }
  uint32_t readUs = micros() - t0;

  bool crcT = sht::crc8(b, 2) == b[2];
  bool crcH = sht::crc8(b + 3, 2) == b[5];
  if (!crcT || !crcH) g_shtCrc++; else g_shtOk++;

  uint16_t rawT = (b[0] << 8) | b[1];
  uint16_t rawH = (b[3] << 8) | b[4];
  float T  = -45.0f + 175.0f * rawT / 65535.0f;
  float RH = 100.0f * rawH / 65535.0f;

  Serial.printf("{\"type\":\"sht\",\"t\":%lu,\"T\":%.3f,\"RH\":%.3f,\"rawT\":%u,\"rawRH\":%u,"
                "\"crcT\":%s,\"crcRH\":%s,\"conv\":%lu,\"readUs\":%lu,\"rep\":\"%c\","
                "\"bx\":%.2f,\"by\":%.2f,\"bz\":%.2f}\n",
                g_shtStartMs, T, RH, rawT, rawH, crcT ? "true" : "false", crcH ? "true" : "false",
                now - g_shtStartMs, readUs, g_rep, g_lastX, g_lastY, g_lastZ);
}

// ---------------------------------------------------------------- RM3100 load (same pattern as production)
bool     g_rmOkProbe = false, g_rmBusy = false;
uint32_t g_rmNextMs = 0, g_rmStartMs = 0;

void serviceRm() {
  if (!g_rmRate || !g_rmOkProbe) return;
  uint32_t now = millis();
  if (!g_rmBusy) {
    if ((int32_t)(now - g_rmNextMs) < 0) return;
    g_rmNextMs = now + 1000 / g_rmRate;
    if (!rm3100::startPoll()) { g_rmErr++; return; }
    g_rmBusy = true;
    g_rmStartMs = now;
    return;
  }
  if (now - g_rmStartMs < 8) return;
  int r = rm3100::dataReady();
  if (r == 1) {
    g_rmBusy = false;
    if (rm3100::readUT(g_lastX, g_lastY, g_lastZ)) {
      g_rmOk++;
      if (!g_quietRm)
        Serial.printf("{\"type\":\"rm\",\"t\":%lu,\"x\":%.2f,\"y\":%.2f,\"z\":%.2f}\n",
                      g_rmStartMs, g_lastX, g_lastY, g_lastZ);
    } else g_rmErr++;
  } else if (r < 0 || now - g_rmStartMs > 50) {
    g_rmBusy = false;
    g_rmErr++;
  }
}

// ---------------------------------------------------------------- commands
void serviceSht();
void serviceRm();

// The SHT31 ignores (NACKs) or gets corrupted by commands sent mid-conversion, so finish
// any in-flight measurement first (<= 16 ms). The production driver needs the same rule.
void waitShtIdle() {
  while (g_shtBusy) { serviceRm(); serviceSht(); }
}

void handleLine(String s) {
  s.trim();
  s.toLowerCase();
  if (!s.length()) return;
  waitShtIdle();
  int sp = s.indexOf(' ');
  String cmd = sp < 0 ? s : s.substring(0, sp);
  String arg = sp < 0 ? "" : s.substring(sp + 1);

  if (cmd == "help") {
    printInfo("cmds: scan | stat | status | clear | serial | reset | heater on/off | "
              "period <ms> | rep h/m/l | addr 44/45 | rm <hz> | rmprint on/off | i2c <hz> | zero");
  } else if (cmd == "scan")   doScan();
  else if (cmd == "stat")     printStat();
  else if (cmd == "status")   readStatus();
  else if (cmd == "serial")   readSerialNo();
  else if (cmd == "clear")    { uint8_t e = sht::command(sht::CMD_CLEAR_STATUS); e ? printErr("clear", e) : printInfo("status cleared"); }
  else if (cmd == "reset")    {
    g_shtBusy = false;
    sht::command(sht::CMD_BREAK);
    delay(1);
    uint8_t e = sht::command(sht::CMD_SOFT_RESET);
    delay(2);
    e ? printErr("reset", e) : printInfo("soft reset sent");
  }
  else if (cmd == "heater") {
    bool on = arg == "on";
    uint8_t e = sht::command(on ? sht::CMD_HEATER_ON : sht::CMD_HEATER_OFF);
    e ? printErr("heater", e) : printInfo(on ? "heater on" : "heater off");
  }
  else if (cmd == "period")   { g_shtPeriod = arg.toInt(); printStat(); }
  else if (cmd == "rep" && (arg == "h" || arg == "m" || arg == "l")) { g_rep = arg[0]; printStat(); }
  else if (cmd == "addr")     { g_shtAddr = arg == "45" ? 0x45 : 0x44; g_shtBusy = false; printStat(); }
  else if (cmd == "rm")       { g_rmRate = constrain(arg.toInt(), 0, 50); g_rmBusy = false; printStat(); }
  else if (cmd == "rmprint")  { g_quietRm = arg != "on"; printStat(); }
  else if (cmd == "i2c")      { g_i2cHz = arg.toInt() >= 400000 ? 400000 : 100000; Wire.setClock(g_i2cHz); printStat(); }
  else if (cmd == "zero")     { g_shtOk = g_shtNack = g_shtCrc = g_rmOk = g_rmErr = 0; printStat(); }
  else printErr("unknown_cmd", 0);
}

String g_line;
void serviceSerial() {
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') { handleLine(g_line); g_line = ""; }
    else if (g_line.length() < 64) g_line += c;
  }
}

// ---------------------------------------------------------------- main
uint32_t g_lastStatMs = 0, g_lastProbeMs = 0;

void setup() {
  Serial.begin(USB_BAUD);
  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(g_i2cHz);
  delay(10);
  printInfo("sht31_proto PROTOTYPE boot");
  doScan();
  if (!sht::present() && g_shtAddr == 0x44) {
    Wire.beginTransmission(0x45);
    if (Wire.endTransmission() == 0) { g_shtAddr = 0x45; printInfo("SHT31 found at 0x45"); }
  }
  g_rmOkProbe = rm3100::begin() != 0;
  printInfo(g_rmOkProbe ? "RM3100 ok" : "RM3100 not found (SHT tests still run)");
  sht::command(sht::CMD_SOFT_RESET);
  delay(2);
  readStatus();
  readSerialNo();
  printStat();
}

void loop() {
  serviceSerial();
  serviceRm();
  serviceSht();
  uint32_t now = millis();
  if (now - g_lastStatMs > 5000) { g_lastStatMs = now; printStat(); }
  if (!g_rmOkProbe && now - g_lastProbeMs > 2000) { g_lastProbeMs = now; g_rmOkProbe = rm3100::begin() != 0; }
}
