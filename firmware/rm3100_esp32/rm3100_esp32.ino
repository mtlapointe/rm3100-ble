// rm3100_esp32.ino — PNI RM3100 magnetometer on ESP32, streamed over USB serial + BLE,
// with Temperature and Humidity from an optional SHT31-D on the same I2C bus.
//
// Board: "ESP32 Dev Module" (Espressif core 3.x). Library: NimBLE-Arduino 2.x.
// Protocol: SLIP-style frames (0x7E/0x7D) + CRC-16/CCITT-FALSE, MSS-style packets.
//           Full spec in docs/PROTOCOL.md. USB carries binary frames only.
//
// Wiring (RM3100 breakout pin -> ESP32):
//   12 DVDD, 13 AVDD, 10 I2CEN -> 3V3 (3.6 V max — NEVER 5 V)
//    7 AVSS, 14 DVSS, 4 SA0, 2 SA1 -> GND   (I2C address 0x20)
//    1 SCL -> GPIO22    3 SDA -> GPIO21     5 DRDY not used (STATUS is polled)
//
// Wiring (SHT31-D breakout -> ESP32), optional — the firmware runs without it:
//   VIN -> 3V3   GND -> GND
//   SCL -> GPIO22   SDA -> GPIO21   (shared with the RM3100)
//   ADR floating or to GND = I2C address 0x44. The SHT31-D board carries the bus
//   pull-ups, so the bus stays at 100 kHz to work with the board removed.

#include <Wire.h>
#include <Preferences.h>
#include <NimBLEDevice.h>
#include "frame.h"
#include "protocol.h"
#include "rm3100.h"
#include "sht31.h"

constexpr int      PIN_SDA   = 21;
constexpr int      PIN_SCL   = 22;
constexpr uint32_t I2C_HZ    = 100000;   // 400 kHz was unreliable without external pull-ups
constexpr uint32_t USB_BAUD  = 115200;
constexpr uint32_t MEAS_TIMEOUT_MS = 50;  // a 400-cycle XYZ poll takes ~14 ms
constexpr uint32_t SHT_PERIOD_MS   = 1000;    // Temperature Telemetry rate, fixed (not configurable)
constexpr uint32_t SHT_PROBE_MS    = 2000;    // re-probe a missing SHT31 this often
constexpr uint32_t HEATER_MAX_MS   = 60000;   // the heater always switches itself off
constexpr uint32_t HEATER_OFF_RETRY_MS = 1000; // retry switching it off this often until it does

static const char *NUS_SERVICE = "6E400001-B5A3-F393-E0A9-E50E24DCCA9E";
static const char *NUS_RX      = "6E400002-B5A3-F393-E0A9-E50E24DCCA9E";
static const char *NUS_TX      = "6E400003-B5A3-F393-E0A9-E50E24DCCA9E";

enum : uint8_t { LINK_USB = 1, LINK_BLE = 2, LINK_ALL = 3 };

// ---------------------------------------------------------------- state
Preferences prefs;
uint8_t  g_rate = proto::DEFAULT_RATE_HZ;
uint8_t  g_revid = 0, g_bist = 0;
bool     g_sensorOk = false;
uint32_t g_lastProbeMs = 0;
uint16_t g_frameCount = 0;
uint32_t g_i2cErrors = 0, g_oorCount = 0;
uint8_t  g_stickyFlags = 0;               // OR-ed into the next telemetry frame

uint32_t g_periodUs = 0, g_nextTickUs = 0;
bool     g_measuring = false;
uint32_t g_measStartMs = 0;

// SHT31 (optional): the magnetometer never waits on it.
bool     g_shtOk = false;
uint32_t g_shtSerial = 0, g_shtErrors = 0;
uint32_t g_shtLastProbeMs = 0;
bool     g_shtBusy = false;                 // a single-shot conversion is in progress
uint32_t g_shtStartMs = 0, g_shtNextMs = 0;
bool     g_heaterOn = false;
uint32_t g_heaterOnMs = 0;
uint32_t g_heaterOffTryMs = 0;              // last attempt to switch the heater off

frame::Decoder g_usbDec, g_bleDec;

// ---------------------------------------------------------------- BLE
NimBLEServer *g_bleServer = nullptr;
NimBLECharacteristic *g_bleTx = nullptr;
volatile bool     g_bleSubscribed = false;
volatile uint16_t g_bleConn = BLE_HS_CONN_HANDLE_NONE;
volatile uint16_t g_bleMtu = 23;

// BLE writes arrive on the NimBLE host task; hand them to loop() through a queue.
struct RxChunk { uint8_t len; uint8_t data[64]; };
QueueHandle_t g_bleRxQ;

class ServerCb : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer *, NimBLEConnInfo &info) override {
    g_bleConn = info.getConnHandle();
    g_bleMtu = info.getMTU();
  }
  void onDisconnect(NimBLEServer *, NimBLEConnInfo &, int) override {
    g_bleSubscribed = false;
    g_bleConn = BLE_HS_CONN_HANDLE_NONE;
    g_bleMtu = 23;
    NimBLEDevice::startAdvertising();
  }
  void onMTUChange(uint16_t mtu, NimBLEConnInfo &) override { g_bleMtu = mtu; }
};

class RxCb : public NimBLECharacteristicCallbacks {
  void onWrite(NimBLECharacteristic *c, NimBLEConnInfo &) override {
    NimBLEAttValue v = c->getValue();
    const uint8_t *p = v.data();
    size_t n = v.length();
    while (n) {
      RxChunk ch;
      ch.len = n > sizeof(ch.data) ? sizeof(ch.data) : n;
      memcpy(ch.data, p, ch.len);
      xQueueSend(g_bleRxQ, &ch, 0);
      p += ch.len; n -= ch.len;
    }
  }
};

class TxCb : public NimBLECharacteristicCallbacks {
  void onSubscribe(NimBLECharacteristic *, NimBLEConnInfo &info, uint16_t subValue) override {
    g_bleConn = info.getConnHandle();
    g_bleSubscribed = subValue & 0x0001;
  }
};

void bleBegin() {
  uint64_t mac = ESP.getEfuseMac();
  char name[16];
  snprintf(name, sizeof(name), "RM3100-%02X%02X", (uint8_t)(mac >> 32), (uint8_t)(mac >> 40));

  NimBLEDevice::init(name);
  NimBLEDevice::setMTU(185);
  g_bleServer = NimBLEDevice::createServer();
  g_bleServer->setCallbacks(new ServerCb());

  NimBLEService *svc = g_bleServer->createService(NUS_SERVICE);
  g_bleTx = svc->createCharacteristic(NUS_TX, NIMBLE_PROPERTY::NOTIFY);
  g_bleTx->setCallbacks(new TxCb());
  NimBLECharacteristic *rx = svc->createCharacteristic(NUS_RX, NIMBLE_PROPERTY::WRITE | NIMBLE_PROPERTY::WRITE_NR);
  rx->setCallbacks(new RxCb());
  svc->start();

  // 128-bit UUID + name don't fit in 31 bytes together: UUID in adv, name in scan response.
  NimBLEAdvertising *adv = NimBLEDevice::getAdvertising();
  NimBLEAdvertisementData ad, sr;
  ad.setFlags(BLE_HS_ADV_F_DISC_GEN | BLE_HS_ADV_F_BREDR_UNSUP);
  ad.addServiceUUID(NUS_SERVICE);
  sr.setName(name);
  adv->setAdvertisementData(ad);
  adv->setScanResponseData(sr);
  adv->start();
}

// ---------------------------------------------------------------- output
// Frame a packet and send it. Returns false if a BLE notification failed.
bool sendPacket(const uint8_t *pkt, size_t n, uint8_t links) {
  uint8_t out[frame::encodedMax(frame::MAX_BODY)];
  size_t k = frame::encode(pkt, n, out);
  if (links & LINK_USB) Serial.write(out, k);

  bool ok = true;
  uint16_t conn = g_bleConn;
  if ((links & LINK_BLE) && g_bleSubscribed && conn != BLE_HS_CONN_HANDLE_NONE) {
    size_t chunk = g_bleMtu > 23 ? g_bleMtu - 3 : 20;
    for (size_t off = 0; off < k; off += chunk) {
      size_t len = (k - off < chunk) ? k - off : chunk;
      if (!g_bleTx->notify(out + off, len, conn)) { ok = false; break; }
    }
  }
  return ok;
}

void respond(uint8_t cmd, bool accepted, const uint8_t *payload, size_t n, uint8_t link) {
  uint8_t pkt[3 + 64];
  pkt[0] = proto::RESPONSE;
  pkt[1] = cmd;
  pkt[2] = accepted ? 1 : 0;
  if (n) memcpy(pkt + 3, payload, n);
  sendPacket(pkt, 3 + n, link);
}

void emitTelemetry(float x, float y, float z, uint32_t tMs, uint8_t flags) {
  uint8_t pkt[3 + proto::TELEMETRY_LEN];
  uint8_t *p = pkt;
  p = proto::putU8(p, proto::RESPONSE);
  p = proto::putU8(p, proto::TLM_TELEMETRY);
  p = proto::putU8(p, 1);
  p = proto::putF32(p, x);
  p = proto::putF32(p, y);
  p = proto::putF32(p, z);
  p = proto::putU32(p, tMs);
  p = proto::putU16(p, g_frameCount);
  p = proto::putU8(p, flags | g_stickyFlags);
  g_stickyFlags = 0;
  g_frameCount++;
  if (!sendPacket(pkt, sizeof(pkt), LINK_ALL)) g_stickyFlags |= proto::FLAG_BLE_DROP;
}

// Temperature Telemetry (0x81). No frame_count, and no BLE_DROP flag of its own:
// a failed notification is reported on the next Mag sample frame instead.
void emitTemperature(float tC, float rhPct, uint32_t tMs, uint8_t flags) {
  uint8_t pkt[3 + proto::TEMPERATURE_LEN];
  uint8_t *p = pkt;
  p = proto::putU8(p, proto::RESPONSE);
  p = proto::putU8(p, proto::TLM_TEMPERATURE);
  p = proto::putU8(p, 1);
  p = proto::putF32(p, tC);
  p = proto::putF32(p, rhPct);
  p = proto::putU32(p, tMs);
  p = proto::putU8(p, flags);
  if (!sendPacket(pkt, sizeof(pkt), LINK_ALL)) g_stickyFlags |= proto::FLAG_BLE_DROP;
}

// ---------------------------------------------------------------- rate
void applyRate(uint8_t hz) {
  g_rate = hz;
  g_periodUs = hz ? 1000000UL / hz : 0;
  g_nextTickUs = micros();
  // The 1 Hz Temperature cadence is fixed and independent of the Mag rate (PROTOCOL.md §5.2),
  // so g_shtNextMs is left alone here: a rate change must not move a Temperature packet.
  // serviceSht() handles the rate 0 pause and the resume.
}

// ---------------------------------------------------------------- SHT31 temperature
void serviceMeasurement();                   // defined below: waitShtIdle keeps the Mag poll running

inline uint8_t heaterFlag() { return g_heaterOn ? proto::FLAG_HEATER_ON : 0; }

// The sensor stopped answering: fall back to the periodic re-probe. Its heater went with it.
void markShtMissing() {
  g_shtOk = false;
  g_shtBusy = false;
  g_shtSerial = 0;
  g_heaterOn = false;
  g_shtLastProbeMs = millis();
}

// Only ever called with the sensor idle (from setup, or from serviceSht when it is not
// busy), so no conversion is abandoned here. Blocks for ~5 ms.
void probeSht() {
  g_shtLastProbeMs = millis();
  g_shtBusy = false;
  g_shtOk = sht31::begin();                   // soft reset: heater off, status cleared
  g_shtSerial = g_shtOk ? sht31::readSerial() : 0;
  g_heaterOn = false;
}

// Fixed 1 Hz, non-blocking: one call starts a conversion, a later one collects it at least
// sht31::CONV_MS afterwards, so the RM3100 keeps the bus in between and its cadence is
// untouched. A packet goes out every second even when there is nothing to report.
void serviceSht() {
  uint32_t now = millis();
  if (!g_shtOk && !g_shtBusy && now - g_shtLastProbeMs > SHT_PROBE_MS) probeSht();

  if (g_shtBusy) {                            // finish an in-flight conversion even at rate 0
    if (now - g_shtStartMs < sht31::CONV_MS) return;
    g_shtBusy = false;
    float tC, rhPct;
    if (!sht31::readResult(tC, rhPct)) {      // transfer error or bad SHT31 CRC-8
      g_shtErrors++;
      emitTemperature(NAN, NAN, g_shtStartMs, proto::FLAG_I2C_ERROR);
      if (!sht31::present()) markShtMissing();
      return;
    }
    emitTemperature(tC, rhPct, g_shtStartMs, heaterFlag());
    return;
  }

  if (!g_rate) {                              // rate 0 pauses Temperature Telemetry as well
    g_shtNextMs = now + SHT_PERIOD_MS;        // and leaving it resumes on cadence, no backlog
    return;
  }
  if ((int32_t)(now - g_shtNextMs) < 0) return;
  g_shtNextMs = now + SHT_PERIOD_MS;

  if (!g_shtOk) {
    emitTemperature(NAN, NAN, now, proto::FLAG_NO_SENSOR);
  } else if (!sht31::startMeasurement()) {
    g_shtErrors++;
    emitTemperature(NAN, NAN, now, proto::FLAG_I2C_ERROR);
    if (!sht31::present()) markShtMissing();   // a transient NACK is a read error, not absence
  } else {
    g_shtBusy = true;
    g_shtStartMs = now;
  }
}

// The SHT31 NACKs or corrupts its reply to commands sent mid-conversion, so finish any
// in-flight measurement first (<= 16 ms). Every other SHT31 call goes through here.
void waitShtIdle() {
  while (g_shtBusy) { serviceMeasurement(); serviceSht(); }
}

// The heater switches itself off 60 s after it was turned on, host connected or not.
// g_heaterOn stays set until the SHT31 accepts the command, so every reading keeps carrying
// HEATER_ON while the heater may still physically be on, and the attempt is retried.
void serviceHeater() {
  if (!g_heaterOn) return;
  uint32_t now = millis();
  if (now - g_heaterOnMs < HEATER_MAX_MS) return;
  if (now - g_heaterOffTryMs < HEATER_OFF_RETRY_MS) return;   // don't hammer the bus
  g_heaterOffTryMs = now;
  waitShtIdle();                              // never command the SHT31 mid-conversion
  if (!sht31::setHeater(false)) {             // still on as far as we know: retry, don't lie
    g_shtErrors++;
    return;
  }
  g_heaterOn = false;
}

// ---------------------------------------------------------------- commands
void handleCommand(const uint8_t *pkt, size_t n, uint8_t link) {
  uint8_t cmd = pkt[0];
  const uint8_t *pl = pkt + 1;
  size_t pn = n - 1;

  switch (cmd) {
    case proto::CMD_SET_TELEMETRY_CADENCE_HZ: {
      bool ok = (pn == 1 && pl[0] <= proto::MAX_RATE_HZ);
      if (ok && pl[0] != g_rate) {
        applyRate(pl[0]);
        prefs.putUChar("rate", g_rate);
      }
      uint8_t r = g_rate;
      respond(cmd, ok, &r, 1, link);
      break;
    }
    case proto::CMD_RETURN_CONFIG: {
      if (pn != 0) { respond(cmd, false, nullptr, 0, link); break; }
      uint8_t pay[proto::CONFIG_LEN], *p = pay;
      p = proto::putU8(p, proto::FW_MAJOR);
      p = proto::putU8(p, proto::FW_MINOR);
      p = proto::putU8(p, proto::FW_PATCH);
      p = proto::putU32(p, proto::FW_DATE);
      p = proto::putU8(p, g_revid);
      p = proto::putU8(p, g_bist);
      p = proto::putU16(p, rm3100::CYCLE_COUNT);
      p = proto::putF32(p, rm3100::GAIN);
      p = proto::putU8(p, g_rate);
      p = proto::putU32(p, g_i2cErrors);
      p = proto::putU16(p, g_frameCount);
      p = proto::putU32(p, millis());
      p = proto::putU8(p, g_shtOk ? 1 : 0);           // new in 1.1, appended
      p = proto::putU32(p, g_shtSerial);
      p = proto::putU8(p, g_heaterOn ? 1 : 0);
      p = proto::putU32(p, g_shtErrors);
      respond(cmd, true, pay, sizeof(pay), link);
      break;
    }
    case proto::CMD_RUN_BIST: {
      if (pn != 0) { respond(cmd, false, nullptr, 0, link); break; }
      g_measuring = false;                       // abandon any in-flight poll
      g_bist = g_sensorOk ? rm3100::selfTest() : 0;
      bool pass = (g_bist & 0x70) == 0x70;
      respond(cmd, pass, &g_bist, 1, link);
      break;
    }
    case proto::CMD_RESET_COUNTERS:
      if (pn != 0) { respond(cmd, false, nullptr, 0, link); break; }
      g_i2cErrors = 0;
      g_oorCount = 0;
      g_shtErrors = 0;
      respond(cmd, true, nullptr, 0, link);
      break;
    case proto::CMD_SET_HEATER: {
      bool ok = (pn == 1 && pl[0] <= 1 && g_shtOk);
      if (ok) {
        waitShtIdle();                           // never command the SHT31 mid-conversion
        if (sht31::setHeater(pl[0] != 0)) {
          g_heaterOn = pl[0] != 0;
          if (g_heaterOn) g_heaterOnMs = millis();
        } else {
          g_shtErrors++;
          ok = false;
        }
      }
      uint8_t h = g_heaterOn ? 1 : 0;            // always the state now in effect
      respond(cmd, ok, &h, 1, link);
      break;
    }
    default:                                      // unknown or reserved (0x02, 0x03)
      respond(cmd, false, nullptr, 0, link);
      break;
  }
}

void serviceInputs() {
  while (Serial.available()) {
    if (g_usbDec.push((uint8_t)Serial.read()) && g_usbDec.length() >= 1)
      handleCommand(g_usbDec.packet(), g_usbDec.length(), LINK_USB);
  }
  RxChunk ch;
  while (xQueueReceive(g_bleRxQ, &ch, 0) == pdTRUE) {
    for (uint8_t i = 0; i < ch.len; i++)
      if (g_bleDec.push(ch.data[i]) && g_bleDec.length() >= 1)
        handleCommand(g_bleDec.packet(), g_bleDec.length(), LINK_BLE);
  }
}

// ---------------------------------------------------------------- sensor
void probeSensor() {
  g_lastProbeMs = millis();
  g_revid = rm3100::begin();
  g_sensorOk = g_revid != 0;
  if (g_sensorOk) g_bist = rm3100::selfTest();
}

void serviceMeasurement() {
  if (!g_sensorOk && millis() - g_lastProbeMs > 2000) probeSensor();

  if (g_rate) {
    uint32_t now = micros();
    if ((int32_t)(now - g_nextTickUs) >= 0) {
      g_nextTickUs += g_periodUs;
      if ((int32_t)(now - g_nextTickUs) >= 0) {   // fell behind more than a period
        g_nextTickUs = now + g_periodUs;
        g_stickyFlags |= proto::FLAG_OVERRUN;
      }
      uint32_t tMs = millis();
      if (g_measuring) {
        g_stickyFlags |= proto::FLAG_OVERRUN;     // previous poll still running; skip tick
      } else if (!g_sensorOk) {
        emitTelemetry(NAN, NAN, NAN, tMs, proto::FLAG_NO_SENSOR | proto::FLAG_I2C_ERROR);
      } else if (!rm3100::startPoll()) {
        g_i2cErrors++;
        emitTelemetry(NAN, NAN, NAN, tMs, proto::FLAG_I2C_ERROR);
      } else {
        g_measuring = true;
        g_measStartMs = tMs;
      }
    }
  }

  if (!g_measuring) return;
  uint32_t age = millis() - g_measStartMs;
  if (age < 8) return;                            // don't hammer the bus while converting

  int r = rm3100::dataReady();
  if (r == 1) {
    float x, y, z;
    g_measuring = false;
    if (!rm3100::readUT(x, y, z)) {
      g_i2cErrors++;
      emitTelemetry(NAN, NAN, NAN, g_measStartMs, proto::FLAG_I2C_ERROR);
      return;
    }
    uint8_t flags = 0;
    if (sqrtf(x * x + y * y + z * z) > rm3100::MAX_UT) { flags |= proto::FLAG_OUT_OF_RANGE; g_oorCount++; }
    emitTelemetry(x, y, z, g_measStartMs, flags);
  } else if (r < 0 || age > MEAS_TIMEOUT_MS) {
    g_i2cErrors++;
    g_measuring = false;
    emitTelemetry(NAN, NAN, NAN, g_measStartMs, proto::FLAG_I2C_ERROR);
    if (!rm3100::present()) g_sensorOk = false;   // fall back to periodic re-probe
  }
}

// ---------------------------------------------------------------- main
void setup() {
  Serial.begin(USB_BAUD);
  Wire.begin(PIN_SDA, PIN_SCL);
  Wire.setClock(I2C_HZ);

  prefs.begin("rm3100", false);
  uint8_t r = prefs.getUChar("rate", proto::DEFAULT_RATE_HZ);
  if (r > proto::MAX_RATE_HZ) r = proto::DEFAULT_RATE_HZ;

  g_bleRxQ = xQueueCreate(8, sizeof(RxChunk));
  probeSensor();
  probeSht();
  bleBegin();
  applyRate(r);
}

void loop() {
  serviceInputs();
  serviceMeasurement();
  serviceSht();
  serviceHeater();
}
