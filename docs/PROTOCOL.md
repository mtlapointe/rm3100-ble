# RM3100 ESP32 Magnetometer — Serial Protocol (ICD)

Protocol version **1.0** · firmware 1.0.0

The framing, escaping, CRC and packet layout follow the Umbra Magnetometer Sun
Sensor (MSS) user guide (5041D0001 Rev 02, §6.3), so an MSS parser works here
with only a different telemetry payload decoder.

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
| 1 | cmd_type | uint8 | Command ID being answered, or `0x80` for telemetry |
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
| `0x80` | TELEMETRY (device → host only) | — | Telemetry payload (§5) |

Unknown or reserved IDs, or a payload of the wrong length, get a response with
status 0 and no payload (SET_TELEMETRY_CADENCE_HZ returns the unchanged rate).

### 4.1 SET_TELEMETRY_CADENCE_HZ (`0x01`)

Sets how often the device triggers a single RM3100 measurement (POLL, all
axes) and sends one telemetry frame. Integer 1–50 Hz; **0 pauses streaming**.
Default 10 Hz. The value is saved to flash (NVS) immediately and restored at
boot. Values above 50 are rejected.

### 4.2 RETURN_CONFIG (`0x04`) response payload — 26 bytes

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
| 16…19 | i2c_errors | uint32 | Since boot or RESET_COUNTERS |
| 20…21 | frame_count | uint16 | Next telemetry frame_count |
| 22…25 | uptime_ms | uint32 | `millis()` |

### 4.3 RUN_BIST (`0x10`)

Runs the RM3100 built-in self-test. Response payload is the BIST register:
bit 4 = X ok, bit 5 = Y ok, bit 6 = Z ok. Status is 1 only if all three pass.
Telemetry pauses for a few milliseconds while it runs.

### 4.4 RESET_COUNTERS (`0x11`)

Zeroes the I2C error and out-of-range counters. Does **not** reset
frame_count (so hosts keep detecting drops).

## 5. Telemetry payload (`0x7F 0x80 0x01 …`) — 19 bytes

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

## 6. Examples

SET_TELEMETRY_CADENCE_HZ to 10 Hz:

```
packet  01 0A
crc     CRC16(01 0A) → sent low byte first
frame   7E 01 0A <crc_lo> <crc_hi> 7E
```

Run `python tools/rm3100.py --selftest` to print worked examples with real
CRC values.
