# RM3100 ESP32 Magnetometer — Serial Protocol (ICD)

Protocol version **1.1** · firmware 1.1.0

The framing, escaping, CRC and packet layout follow the Umbra Magnetometer Sun
Sensor (MSS) user guide (5041D0001 Rev 02, §6.3), so an MSS parser works here
with only a different telemetry payload decoder.

**Version 1.1 is additive.** It adds Temperature Telemetry (`0x81`, §5.2), the
SET_HEATER command (`0x12`, §4.5) and four fields appended to the end of the
config block (§4.2). The Mag sample packet (`0x80`, §5.1) is **unchanged** — byte
for byte, flag for flag — and so are the framing, escaping and CRC of §2. `0x02`
and `0x03` stay reserved; 1.1 defines no calibration command.

| Host built for | Talking to | Result |
| --- | --- | --- |
| 1.0 | 1.1 device | Works unchanged: it ignores the unknown `0x81` frames and reads the first 26 bytes of the 36-byte config block. |
| 1.1 | 1.0 device | Works, with no Temperature: no `0x81` frames arrive, the config block is 26 bytes with the SHT31 fields absent, and SET_HEATER is answered as an unknown command ID (status 0). |

Hosts must ignore telemetry packet types they do not recognise rather than treat
them as malformed frames.

## 1. Physical links

The same framed byte stream is carried on both links.

| Link | Settings |
| --- | --- |
| USB serial (CP2102) | 115200 baud, 8N1, no flow control. Binary frames only; no ASCII output from the firmware. |
| Bluetooth LE | Nordic UART Service (NUS). Device name `RM3100-XXXX` (XXXX = last 2 bytes of the MAC). |

**BLE GATT**

| Item | UUID | Properties |
| --- | --- | --- |
| Service | `6e400001-b5a3-f393-e0a9-e50e24dcca9e` | |
| RX (host → device, commands) | `6e400002-b5a3-f393-e0a9-e50e24dcca9e` | Write, Write Without Response |
| TX (device → host, frames) | `6e400003-b5a3-f393-e0a9-e50e24dcca9e` | Notify |

BLE notifications are a *byte stream*: a frame may be split across several
notifications (chunked to ATT MTU − 3), and a notification may hold the end
of one frame and the start of the next. Always feed notification bytes into a
stream decoder; never assume one notification = one frame.

Telemetry streams on USB from boot (push mode). On BLE it streams once the host
subscribes to TX notifications. Command responses go back only on the link the
command arrived on; telemetry goes to every link.

The ESP32 ROM prints a boot banner on USB at reset. It is not framed and is
discarded by the decoder (bytes before the first `0x7E` are ignored).

## 2. Framing, escaping and CRC

| Item | Value | Notes |
| --- | --- | --- |
| Frame delimiter (FEND) | `0x7E` | Start and end of every frame |
| Escape (FESC) | `0x7D` | Next byte is an escaped value |
| Escaped `0x7E` | `0x7D 0x5E` | |
| Escaped `0x7D` | `0x7D 0x5D` | |
| CRC | CRC-16/CCITT-FALSE | poly `0x1021`, init `0xFFFF`, no reflection, xorout `0x0000` |
| CRC placement | Last 2 bytes before trailing FEND | Little-endian (low byte first) |
| CRC coverage | Unescaped packet bytes | |

Check value: CRC of ASCII `123456789` = `0x29B1`.

**Construction:** build packet → CRC over packet → append CRC little-endian →
escape packet+CRC → wrap in `0x7E … 0x7E`.

**Reception:** collect bytes between FENDs, un-escape, check CRC over all but
the last 2 bytes. Empty frames (back-to-back FENDs) are ignored. An invalid
escape sequence or a frame longer than 128 unescaped bytes is discarded.

## 3. Packet formats (unescaped)

All multi-byte fields are little-endian. Floats are IEEE-754 float32.

**Command (host → device)**

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | cmd_type | uint8 | Command ID (§4) |
| 1…N | payload | variable | |
| N+1…N+2 | crc16 | uint16 | |

**Response (device → host)**

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | response_type | uint8 | Always `0x7F` |
| 1 | cmd_type | uint8 | Command ID being answered, or a telemetry packet type (`0x80`, `0x81`) |
| 2 | status | uint8 | 1 = accepted, 0 = rejected |
| 3…N | payload | variable | |
| N+1…N+2 | crc16 | uint16 | |

## 4. Command IDs

| ID | Name | Command payload | Response payload |
| --- | --- | --- | --- |
| `0x01` | SET_TELEMETRY_CADENCE_HZ | uint8 rate (0–50) | uint8 rate now in effect |
| `0x02` | *reserved* — SET_MAG_CONSTANTS (calibration) | | |
| `0x03` | *reserved* — APPLY_DEFAULTS | | |
| `0x04` | RETURN_CONFIG | none | Config block (§4.2) |
| `0x10` | RUN_BIST | none | uint8 BIST register (§4.3) |
| `0x11` | RESET_COUNTERS | none | none |
| `0x12` | SET_HEATER | uint8 heater (0 = off, 1 = on) | uint8 heater state now in effect (§4.5) |
| `0x80` | TELEMETRY (device → host only) | — | Mag sample payload (§5.1) |
| `0x81` | TEMPERATURE_TELEMETRY (device → host only) | — | Temperature payload (§5.2) |

Unknown or reserved IDs, or a payload of the wrong length, get a response with
status 0 and no payload (SET_TELEMETRY_CADENCE_HZ returns the unchanged rate,
SET_HEATER the unchanged heater state).

### 4.1 SET_TELEMETRY_CADENCE_HZ (`0x01`)

Sets how often the device triggers a single RM3100 measurement (POLL, all
axes) and sends one telemetry frame. Integer 1–50 Hz; **0 pauses streaming**.
Default 10 Hz. The value is saved to flash (NVS) immediately and restored at
boot. Values above 50 are rejected.

Rate 0 pauses Temperature Telemetry (§5.2) as well as Mag samples. Any other
rate leaves Temperature Telemetry at its fixed 1 Hz; this command does not
change it.

### 4.2 RETURN_CONFIG (`0x04`) response payload — 36 bytes

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | fw_version_major | uint8 | |
| 1 | fw_version_minor | uint8 | |
| 2 | fw_version_patch | uint8 | |
| 3…6 | fw_release_date | uint32 | YYYYMMDD |
| 7 | revid | uint8 | RM3100 REVID, expect `0x22`; 0 if no sensor |
| 8 | bist | uint8 | Last BIST register value (§4.3) |
| 9…10 | cycle_count | uint16 | Fixed 400 |
| 11…14 | gain | float32 | LSB per µT (150 at 400 cycles) |
| 15 | rate_hz | uint8 | Current cadence |
| 16…19 | i2c_errors | uint32 | RM3100 errors only, since boot or RESET_COUNTERS |
| 20…21 | frame_count | uint16 | Next telemetry frame_count |
| 22…25 | uptime_ms | uint32 | `millis()` |
| 26 | sht_present | uint8 | *New in 1.1.* 1 = SHT31 detected, 0 = missing (retried every 2 s) |
| 27…30 | sht_serial | uint32 | *New in 1.1.* SHT31 serial number; 0 when sht_present is 0 |
| 31 | heater_on | uint8 | *New in 1.1.* 1 while the SHT31 heater is on (§4.5) |
| 32…35 | sht_errors | uint32 | *New in 1.1.* SHT31 read and CRC-8 failures, since boot or RESET_COUNTERS |

The first 26 bytes are unchanged from 1.0: the four SHT31 fields are appended,
and no existing offset moves.

**Length rule.** Hosts must accept a config payload of **26 bytes or more** and
read only the fields that are present: a 1.0 device sends 26 bytes, a 1.1 device
sends 36, and a later version may append more. A field beyond the received
length is *absent*, not zero — a host must not report a missing sht_serial as
serial 0, nor a missing sht_present as "no SHT31". Use the payload length, not
the firmware version fields, to decide which fields exist. A payload shorter
than 26 bytes is malformed and is discarded.

`i2c_errors` (offset 16) counts **RM3100** errors only. SHT31 failures are
counted separately in `sht_errors`; neither counter includes the other's errors.

### 4.3 RUN_BIST (`0x10`)

Runs the RM3100 built-in self-test. Response payload is the BIST register:
bit 4 = X ok, bit 5 = Y ok, bit 6 = Z ok. Status is 1 only if all three pass.
Telemetry pauses for a few milliseconds while it runs.

### 4.4 RESET_COUNTERS (`0x11`)

Zeroes the I2C error and out-of-range counters, and the SHT31 error count
(`sht_errors`, §4.2) with them, so one command clears every error counter. Does
**not** reset frame_count (so hosts keep detecting drops).

### 4.5 SET_HEATER (`0x12`)

Turns the SHT31's internal heater on or off. It is a diagnostic: the heater
warms the sensor by a degree or two, so every Temperature taken while it is on
is marked HEATER_ON (§5.2) and is not a reading of the surrounding air.

| Direction | Payload | Notes |
| --- | --- | --- |
| Command | uint8 heater | 0 = off, 1 = on. Exactly 1 byte |
| Response | uint8 heater | The heater state now in effect |

The response payload is always one byte, so a rejected command reports the
unchanged state. Status is 1 when the state was applied, and **0 with the state
left unchanged** when:

- there is no SHT31 (sht_present = 0, §4.2), or
- the payload is not exactly 1 byte, or
- the payload byte is neither 0 nor 1.

The device also turns the heater off by itself 60 s after it was turned on,
connected or not, and sends no response when it does. A host must therefore read
HEATER_ON in §5.2 as the live state rather than assume the heater stays on until
it sends `0x12 00`.

## 5. Telemetry payloads

Two telemetry packet types, both sent unprompted to every link in the response
form of §3. The Mag sample packet (`0x80`) carries magnetic field at the cadence
of §4.1; Temperature Telemetry (`0x81`) carries Temperature and Humidity once a
second. They are independent, so a host may decode either, both or neither
(ADR-0001).

### 5.1 Mag sample payload (`0x7F 0x80 0x01 …`) — 19 bytes

Unchanged from protocol 1.0.

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | mag_x | float32 | µT (board arrow = +X) |
| 4 | mag_y | float32 | µT |
| 8 | mag_z | float32 | µT (Z points down, NED) |
| 12 | timestamp_ms | uint32 | Device `millis()` when the measurement was triggered |
| 16 | frame_count | uint16 | Increments per frame since boot, wraps at 65535 |
| 18 | flags | uint8 | See below |

Framed size: 22 bytes + 2 CRC + 2 FEND = 26 bytes (more if escapes occur).

**Flags**

| Bit | Name | Meaning |
| --- | --- | --- |
| 0 | I2C_ERROR | This measurement failed; mag_x/y/z are NaN |
| 1 | OUT_OF_RANGE | \|B\| > 800 µT (beyond sensor range); values are sent anyway |
| 2 | OVERRUN | One or more ticks were skipped since the last frame |
| 3 | BLE_DROP | A previous frame could not be sent over BLE |
| 4 | NO_SENSOR | RM3100 not detected; firmware retries every 2 s |
| 5–7 | — | Reserved, 0 |

Hosts detect lost frames from gaps in frame_count:
`lost = (fc - prev_fc - 1) mod 65536`.

### 5.2 Temperature Telemetry payload (`0x7F 0x81 0x01 …`) — 13 bytes

*New in 1.1.* Temperature and Humidity from the SHT31. Sent **once a second** to
every link, with the usual response header `0x7F 0x81 0x01`, independently of
the Mag sample cadence. The 1 Hz rate is fixed and cannot be configured; only
rate 0 (§4.1) stops it.

| Offset | Field | Type | Notes |
| --- | --- | --- | --- |
| 0 | temperature_c | float32 | Temperature in °C; NaN when there is no valid reading |
| 4 | humidity_pct | float32 | Relative humidity in %; NaN when there is no valid reading |
| 8 | timestamp_ms | uint32 | Device `millis()` when the measurement was triggered |
| 12 | flags | uint8 | See below |

Framed size: 16 bytes + 2 CRC + 2 FEND = 20 bytes (more if escapes occur).

There is **no frame_count**. Temperature Telemetry is not sequence-numbered, so
a host cannot detect a lost `0x81` frame; gap detection stays with the Mag
sample packet (§5.1). Successive packets are ordered by timestamp_ms.

A packet goes out every second even when there is nothing to report. A reading
with no value is sent as **NaN** in both temperature_c and humidity_pct — never
as 0, and never by omitting the packet:

| Situation | temperature_c / humidity_pct | Flags |
| --- | --- | --- |
| Valid reading | The measured values | 0, or HEATER_ON |
| Read failed or CRC-8 wrong | NaN | I2C_ERROR |
| No SHT31 fitted | NaN | NO_SENSOR |

A host must test for NaN before using either value. The two floats are always
valid or NaN together; one is never valid while the other is NaN.

**Flags**

| Bit | Name | Meaning |
| --- | --- | --- |
| 0 | I2C_ERROR | This reading failed — transfer error or bad SHT31 CRC-8; values are NaN |
| 1–3 | — | Reserved, 0 |
| 4 | NO_SENSOR | SHT31 not detected; firmware retries every 2 s. Values are NaN |
| 5 | HEATER_ON | The SHT31 heater was on for this reading (§4.5); the Temperature reads high |
| 6–7 | — | Reserved, 0 |

Bits **0 (I2C_ERROR)** and **4 (NO_SENSOR)** sit at the same positions as in the
Mag sample flags (§5.1) on purpose, so one flag decoder serves both packets.
They mean the same thing about a different sensor: here they describe the SHT31,
in `0x80` the RM3100. Bits 1–3 (OUT_OF_RANGE, OVERRUN, BLE_DROP) have no meaning
for Temperature and are always 0. **HEATER_ON is new in 1.1** and takes bit 5,
which is reserved in the Mag sample flags and is never set there.

The CRC-8 named above is the SHT31's own checksum on its I2C reply (polynomial
`0x31`, init `0xFF`), not the frame CRC-16 of §2.

## 6. Examples

SET_TELEMETRY_CADENCE_HZ to 10 Hz:

```
packet  01 0A
crc     CRC16(01 0A) → sent low byte first
frame   7E 01 0A <crc_lo> <crc_hi> 7E
```

SET_HEATER on:

```
packet  12 01
crc     CRC16(12 01) → sent low byte first
frame   7E 12 01 <crc_lo> <crc_hi> 7E
```

Run `python tools/rm3100.py --selftest` to print worked examples with real
CRC values.
