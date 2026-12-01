#!/usr/bin/env python3
"""RM3100 ESP32 host tool — reference implementation of docs/PROTOCOL.md.

Usage:
  python rm3100.py COM4                  # stream telemetry to the console
  python rm3100.py COM4 --csv run.csv    # also log to CSV
  python rm3100.py COM4 --rate 20        # set cadence (saved on the device), then stream
  python rm3100.py COM4 --config         # print RETURN_CONFIG and exit
  python rm3100.py --selftest            # codec self-test, no hardware

A protocol 1.1 host: it decodes Mag samples (0x80) and Temperature Telemetry (0x81), reads a
config block of 26 bytes (1.0) or 36 (1.1), and writes the same CSV columns as the web app —
each row carrying the latest Temperature and Humidity, with the blank rules of RowBuilder.

Needs pyserial for real ports: pip install pyserial
The codec (crc16 / encode / Decoder / parse) and RowBuilder have no dependencies; import them
from your own apps.
"""
from __future__ import annotations

import argparse
import csv
import io
import math
import struct
import sys
import time
from dataclasses import dataclass

FEND, FESC, TFEND, TFESC = 0x7E, 0x7D, 0x5E, 0x5D
MAX_BODY = 128
RESPONSE = 0x7F
CMD_SET_TELEMETRY_CADENCE_HZ = 0x01
CMD_RETURN_CONFIG = 0x04
CMD_RUN_BIST = 0x10
CMD_RESET_COUNTERS = 0x11
CMD_SET_HEATER = 0x12
TELEMETRY = 0x80
TEMPERATURE_TELEMETRY = 0x81
# One flag decoder serves both telemetry packets: bits 0 and 4 mean the same thing about a
# different sensor, bits 1-3 are always 0 in 0x81 and HEATER_ON is never set in 0x80.
FLAGS = {0: "I2C_ERROR", 1: "OUT_OF_RANGE", 2: "OVERRUN", 3: "BLE_DROP", 4: "NO_SENSOR",
         5: "HEATER_ON"}
I2C_ERROR, NO_SENSOR, HEATER_ON = 1 << 0, 1 << 4, 1 << 5


# ------------------------------------------------------------------ framing
def crc16(data: bytes, crc: int = 0xFFFF) -> int:
    """CRC-16/CCITT-FALSE."""
    for b in data:
        crc ^= b << 8
        for _ in range(8):
            crc = ((crc << 1) ^ 0x1021) & 0xFFFF if crc & 0x8000 else (crc << 1) & 0xFFFF
    return crc


def encode(pkt: bytes) -> bytes:
    crc = crc16(pkt)
    body = bytes(pkt) + bytes([crc & 0xFF, crc >> 8])
    out = bytearray([FEND])
    for b in body:
        if b == FEND:
            out += bytes([FESC, TFEND])
        elif b == FESC:
            out += bytes([FESC, TFESC])
        else:
            out.append(b)
    out.append(FEND)
    return bytes(out)


class Decoder:
    """Stream decoder: feed() any chunk, get back a list of CRC-valid packets (CRC stripped)."""

    def __init__(self) -> None:
        self.buf = bytearray()
        self.esc = self.bad = self.synced = False
        self.crc_errors = 0

    def feed(self, chunk: bytes) -> list[bytes]:
        out = []
        for b in chunk:
            if b == FEND:
                if self.synced and not self.bad and len(self.buf) >= 3:
                    body, rx = bytes(self.buf[:-2]), self.buf[-2] | self.buf[-1] << 8
                    if crc16(body) == rx:
                        out.append(body)
                    else:
                        self.crc_errors += 1
                elif self.synced and self.bad:
                    self.crc_errors += 1
                self.synced, self.esc, self.bad = True, False, False
                self.buf.clear()
                continue
            if not self.synced or self.bad:
                continue
            if b == FESC:
                self.esc = True
                continue
            if self.esc:
                self.esc = False
                if b == TFEND:
                    b = FEND
                elif b == TFESC:
                    b = FESC
                else:
                    self.bad = True
                    continue
            if len(self.buf) >= MAX_BODY:
                self.bad = True
                continue
            self.buf.append(b)
        return out


# ------------------------------------------------------------------ packets
@dataclass
class Telemetry:
    x: float
    y: float
    z: float
    t_ms: int
    frame_count: int
    flags: int

    @property
    def b(self) -> float:
        return math.sqrt(self.x**2 + self.y**2 + self.z**2)


@dataclass
class TemperatureTelemetry:
    """A 0x81 reading. temperature/humidity are NaN together when there is no value."""

    temperature: float
    humidity: float
    t_ms: int
    flags: int

    @property
    def has_values(self) -> bool:
        return not (math.isnan(self.temperature) or math.isnan(self.humidity))


def command(cmd: int, payload: bytes = b"") -> bytes:
    return encode(bytes([cmd]) + payload)


def telemetry_packet(t: Telemetry) -> bytes:
    return bytes([RESPONSE, TELEMETRY, 1]) + struct.pack("<fffIHB", t.x, t.y, t.z, t.t_ms, t.frame_count, t.flags)


def temperature_packet(e: TemperatureTelemetry) -> bytes:
    return bytes([RESPONSE, TEMPERATURE_TELEMETRY, 1]) + struct.pack(
        "<ffIB", e.temperature, e.humidity, e.t_ms, e.flags)


def parse(pkt: bytes):
    """Returns Telemetry, a config dict, or (cmd, ok, payload)."""
    if len(pkt) < 3 or pkt[0] != RESPONSE:
        return None
    cmd, ok, pl = pkt[1], pkt[2] == 1, pkt[3:]
    if cmd == TELEMETRY and len(pl) == 19:
        return Telemetry(*struct.unpack("<fffIHB", pl))
    if cmd == TEMPERATURE_TELEMETRY and len(pl) == 13:
        return TemperatureTelemetry(*struct.unpack("<ffIB", pl))
    if cmd == CMD_RETURN_CONFIG and ok and len(pl) >= 26:
        keys = ["fw_major", "fw_minor", "fw_patch", "fw_date", "revid", "bist", "cycle_count",
                "gain", "rate_hz", "i2c_errors", "frame_count", "uptime_ms"]
        cfg = dict(zip(keys, struct.unpack("<BBBIBBHfBIHI", pl[:26])))
        # New in 1.1, appended at the end. A field past the received length is absent, not
        # zero, so read only the ones that are there and leave the rest out of the dict.
        for name, fmt, end in [("sht_present", "<B", 27), ("sht_serial", "<I", 31),
                               ("heater_on", "<B", 32), ("sht_errors", "<I", 36)]:
            if len(pl) >= end:
                cfg[name] = struct.unpack(fmt, pl[end - struct.calcsize(fmt):end])[0]
        return cfg
    return (cmd, ok, pl)


def flag_names(f: int) -> str:
    return ",".join(n for bit, n in FLAGS.items() if f & (1 << bit))


def temperature_line(e: TemperatureTelemetry) -> str:
    """The live console line for one 0x81 reading.

    Temperature only: Humidity goes in the CSV and is never shown (story 7). A reading with
    no values shows a dash rather than a number, with its flags saying why.
    """
    shown = f"{e.temperature:6.2f} C" if e.has_values else "     -  C"
    return f"{e.t_ms:10d}  Temperature {shown}  {flag_names(e.flags)}"


# ------------------------------------------------------------------ recording rows
CSV_COLUMNS = ["host_time_iso", "host_ms", "device_ms", "frame_count", "x_uT", "y_uT", "z_uT",
               "b_uT", "flags", "temp_C", "rh_pct", "env_flags"]
STALE_MS = 3000


class RowBuilder:
    """Mag samples and Temperature Telemetry in, CSV rows out (ADR-0001).

    Each row carries the most recent reading, repeated across the Mag samples that follow it.
    temp_C and rh_pct are blank before the first reading, once that reading is more than 3 s
    older than the Mag sample, and for a reading that carried no values (NaN) — so a dead
    sensor never repeats its last value and nothing is invented. A reading that carried no
    values still reports its flags in env_flags, so those rows can be filtered out.
    """

    def __init__(self) -> None:
        self.latest: tuple[int, TemperatureTelemetry] | None = None

    def temperature(self, e: TemperatureTelemetry, host_ms: int) -> None:
        self.latest = (host_ms, e)

    def row(self, m: Telemetry, host_ms: int, iso: str) -> list:
        temp = rh = env = ""
        if self.latest and host_ms - self.latest[0] <= STALE_MS:
            e = self.latest[1]
            env = e.flags
            if e.has_values:
                temp, rh = f"{e.temperature:.2f}", f"{e.humidity:.2f}"
        return [iso, host_ms, m.t_ms, m.frame_count, f"{m.x:.4f}", f"{m.y:.4f}", f"{m.z:.4f}",
                f"{m.b:.4f}", m.flags, temp, rh, env]


# ------------------------------------------------------------------ CLI
def selftest() -> None:
    iso = "2026-11-30T00:00:00.000Z"
    assert crc16(b"123456789") == 0x29B1, "CRC check value"
    t = Telemetry(24.5, -3.25, 40.0, 123456, 0x7E7D, 0)  # frame_count bytes force escapes
    f = encode(telemetry_packet(t))
    assert b"\x7d\x5e" in f and b"\x7d\x5d" in f
    d = Decoder()
    pkts = d.feed(b"ets Jun  8 2016 boot junk" + f[:5]) + d.feed(f[5:] + f)
    assert len(pkts) == 2 and d.crc_errors == 0, (pkts, d.crc_errors)
    got = parse(pkts[0])
    assert got.frame_count == 0x7E7D and abs(got.x - 24.5) < 1e-6
    bad = bytearray(f); bad[4] ^= 0xFF
    d.feed(bytes(bad)); assert d.crc_errors == 1

    # Temperature Telemetry (0x81, PROTOCOL.md 5.2) — a reading with values
    e = parse(temperature_packet(TemperatureTelemetry(21.75, 48.5, 1000, 0)))
    assert isinstance(e, TemperatureTelemetry), e
    assert (e.temperature, e.humidity, e.t_ms, e.flags) == (21.75, 48.5, 1000, 0), e
    # ...and one carrying no values: NaN in both floats, never 0
    e = parse(temperature_packet(TemperatureTelemetry(math.nan, math.nan, 2000, NO_SENSOR)))
    assert math.isnan(e.temperature) and math.isnan(e.humidity) and e.flags == NO_SENSOR, e
    assert flag_names(HEATER_ON) == "HEATER_ON"
    # a 0x81 round trip through the framing, split into arbitrary chunks
    f = encode(temperature_packet(TemperatureTelemetry(-12.5, 3.25, 0x7E7D, I2C_ERROR)))
    d = Decoder()
    pkts = d.feed(f[:7]) + d.feed(f[7:])
    assert len(pkts) == 1 and parse(pkts[0]).t_ms == 0x7E7D and d.crc_errors == 0
    # a 0x81 payload of the wrong length is not a reading
    assert not isinstance(parse(bytes([RESPONSE, TEMPERATURE_TELEMETRY, 1]) + b"\x00" * 12), TemperatureTelemetry)

    # RETURN_CONFIG (PROTOCOL.md 4.2): 36 bytes from a 1.1 device
    head = bytes([RESPONSE, CMD_RETURN_CONFIG, 1])
    base = struct.pack("<BBBIBBHfBIHI", 1, 1, 0, 20261130, 0x22, 0x70, 400, 150.0, 10, 3, 1234, 99000)
    c = parse(head + base + struct.pack("<BIBI", 1, 0x12345678, 1, 7))
    assert (c["fw_major"], c["fw_minor"], c["fw_patch"]) == (1, 1, 0), c
    assert (c["rate_hz"], c["i2c_errors"], c["frame_count"], c["uptime_ms"]) == (10, 3, 1234, 99000), c
    assert (c["sht_present"], c["sht_serial"], c["heater_on"], c["sht_errors"]) == (1, 0x12345678, 1, 7), c
    # a 1.0 device's 26 bytes still decode, with the SHT31 fields *absent* rather than zero
    c10 = parse(head + base)
    assert c10["uptime_ms"] == 99000 and not any(k.startswith("sht") or k == "heater_on" for k in c10), c10
    # shorter than 26 bytes is malformed
    assert not isinstance(parse(head + base[:25]), dict)

    # Rows: the latest reading merged into each Mag sample row (ADR-0001)
    def rows(stream):
        """[(host_ms, message)] in, CSV rows out."""
        rb, out = RowBuilder(), []
        for host_ms, msg in stream:
            if isinstance(msg, TemperatureTelemetry):
                rb.temperature(msg, host_ms)
            else:
                out.append(rb.row(msg, host_ms, iso))
        return out

    def mag(fc):
        return Telemetry(3.0, 4.0, 0.0, fc * 100, fc, 0)  # |B| = 5

    good = TemperatureTelemetry(21.5, 48.0, 1000, 0)
    # a row before the first reading invents nothing
    assert rows([(500, mag(1))])[0][-3:] == ["", "", ""]
    # the most recent reading repeats across the Mag samples that follow
    r = rows([(1000, good), (1100, mag(1)), (2000, mag(2))])
    assert [x[-3:] for x in r] == [["21.50", "48.00", 0], ["21.50", "48.00", 0]], r
    # ...and the cells go blank once that reading is more than 3 s old
    r = rows([(1000, good), (4000, mag(1)), (4001, mag(2))])
    assert [x[-3:] for x in r] == [["21.50", "48.00", 0], ["", "", ""]], r
    # a reading that carried no values blanks the cells, but still reports why in env_flags
    no_sensor = TemperatureTelemetry(math.nan, math.nan, 1000, NO_SENSOR)
    assert rows([(1000, no_sensor), (1100, mag(1))])[0][-3:] == ["", "", NO_SENSOR]
    failed = TemperatureTelemetry(math.nan, math.nan, 1500, I2C_ERROR)
    r = rows([(1000, good), (1500, failed), (1600, mag(1))])  # replaces the good reading
    assert r[0][-3:] == ["", "", I2C_ERROR], r
    # a reading taken with the heater on keeps its values and carries HEATER_ON through
    hot = TemperatureTelemetry(31.0, 40.0, 1000, HEATER_ON)
    assert rows([(1000, hot), (1100, mag(1))])[0][-3:] == ["31.00", "40.00", HEATER_ON]

    # The live console line: Temperature only. Humidity is recorded in the CSV but never
    # shown (story 7), and the project calls it Temperature, not temp.
    line = temperature_line(TemperatureTelemetry(21.75, 48.5, 1000, 0))
    assert "21.75" in line and "Temperature" in line, line
    assert "48.5" not in line and "%RH" not in line and "temp" not in line, line
    # a reading with no values shows no number, and says why
    line = temperature_line(TemperatureTelemetry(math.nan, math.nan, 2000, NO_SENSOR))
    assert "nan" not in line.lower() and "NO_SENSOR" in line, line

    # The CSV columns of the web app, with the same names in the same order
    buf = io.StringIO()
    w = csv.writer(buf, lineterminator="\n")
    w.writerow(CSV_COLUMNS)
    w.writerows(rows([(1000, good), (1000, mag(7))]))
    assert buf.getvalue() == (
        "host_time_iso,host_ms,device_ms,frame_count,x_uT,y_uT,z_uT,b_uT,flags,temp_C,rh_pct,env_flags\n"
        f"{iso},1000,700,7,3.0000,4.0000,0.0000,5.0000,0,21.50,48.00,0\n"), buf.getvalue()

    print("codec self-test passed\n")
    for name, frame in [
        ("SET_TELEMETRY_CADENCE_HZ 10", command(CMD_SET_TELEMETRY_CADENCE_HZ, bytes([10]))),
        ("RETURN_CONFIG", command(CMD_RETURN_CONFIG)),
        ("RUN_BIST", command(CMD_RUN_BIST)),
        ("RESET_COUNTERS", command(CMD_RESET_COUNTERS)),
        ("SET_HEATER on", command(CMD_SET_HEATER, bytes([1]))),
        ("SET_HEATER off", command(CMD_SET_HEATER, bytes([0]))),
    ]:
        print(f"{name:30s} {frame.hex(' ').upper()}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("port", nargs="?")
    ap.add_argument("--rate", type=int, help="set cadence 0-50 Hz before streaming")
    ap.add_argument("--csv", help="write telemetry to this CSV file")
    ap.add_argument("--config", action="store_true", help="print device config and exit")
    ap.add_argument("--selftest", action="store_true", help="run codec self-test (no hardware)")
    a = ap.parse_args()

    if a.selftest:
        selftest()
        return
    if not a.port:
        ap.error("port required (e.g. COM4)")

    import serial  # pyserial

    ser = serial.Serial(a.port, 115200, timeout=0.1)
    dec = Decoder()
    if a.rate is not None:
        ser.write(command(CMD_SET_TELEMETRY_CADENCE_HZ, bytes([a.rate])))
    ser.write(command(CMD_RETURN_CONFIG))

    out = None
    if a.csv:
        fh = open(a.csv, "w", newline="")
        out = csv.writer(fh)
        out.writerow(CSV_COLUMNS)

    rb = RowBuilder()
    last_fc, lost = None, 0
    try:
        while True:
            for pkt in dec.feed(ser.read(256)):
                m = parse(pkt)
                if isinstance(m, Telemetry):
                    if last_fc is not None:
                        lost += (m.frame_count - last_fc - 1) % 65536
                    last_fc = m.frame_count
                    now = time.time()
                    print(f"{m.t_ms:10d} #{m.frame_count:5d}  X {m.x:8.2f}  Y {m.y:8.2f}  Z {m.z:8.2f}  "
                          f"|B| {m.b:7.2f} uT  lost {lost}  crc {dec.crc_errors}  {flag_names(m.flags)}")
                    if out:
                        iso = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(now)) + f".{int(now*1000)%1000:03d}Z"
                        out.writerow(rb.row(m, int(now * 1000), iso))
                elif isinstance(m, TemperatureTelemetry):
                    rb.temperature(m, int(time.time() * 1000))
                    print(temperature_line(m))
                elif isinstance(m, dict):
                    print("config:", m)
                    if a.config:
                        return
                elif m:
                    print(f"response cmd=0x{m[0]:02X} ok={m[1]} payload={m[2].hex(' ')}")
    except KeyboardInterrupt:
        pass
    finally:
        ser.close()


if __name__ == "__main__":
    main()
