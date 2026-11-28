#!/usr/bin/env python3
"""RM3100 ESP32 host tool — reference implementation of docs/PROTOCOL.md.

Usage:
  python rm3100.py COM4                  # stream telemetry to the console
  python rm3100.py COM4 --csv run.csv    # also log to CSV
  python rm3100.py COM4 --rate 20        # set cadence (saved on the device), then stream
  python rm3100.py COM4 --config         # print RETURN_CONFIG and exit
  python rm3100.py --selftest            # codec self-test, no hardware

Needs pyserial for real ports: pip install pyserial
The codec (crc16 / encode / Decoder / parse) has no dependencies; import it from your own apps.
"""
from __future__ import annotations

import argparse
import csv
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
TELEMETRY = 0x80
FLAGS = {0: "I2C_ERROR", 1: "OUT_OF_RANGE", 2: "OVERRUN", 3: "BLE_DROP", 4: "NO_SENSOR"}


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


def command(cmd: int, payload: bytes = b"") -> bytes:
    return encode(bytes([cmd]) + payload)


def telemetry_packet(t: Telemetry) -> bytes:
    return bytes([RESPONSE, TELEMETRY, 1]) + struct.pack("<fffIHB", t.x, t.y, t.z, t.t_ms, t.frame_count, t.flags)


def parse(pkt: bytes):
    """Returns Telemetry, a config dict, or (cmd, ok, payload)."""
    if len(pkt) < 3 or pkt[0] != RESPONSE:
        return None
    cmd, ok, pl = pkt[1], pkt[2] == 1, pkt[3:]
    if cmd == TELEMETRY and len(pl) == 19:
        return Telemetry(*struct.unpack("<fffIHB", pl))
    if cmd == CMD_RETURN_CONFIG and ok and len(pl) == 26:
        f = struct.unpack("<BBBIBBHfBIHI", pl)
        keys = ["fw_major", "fw_minor", "fw_patch", "fw_date", "revid", "bist", "cycle_count",
                "gain", "rate_hz", "i2c_errors", "frame_count", "uptime_ms"]
        return dict(zip(keys, f))
    return (cmd, ok, pl)


def flag_names(f: int) -> str:
    return ",".join(n for bit, n in FLAGS.items() if f & (1 << bit))


# ------------------------------------------------------------------ CLI
def selftest() -> None:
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
    print("codec self-test passed\n")
    for name, frame in [
        ("SET_TELEMETRY_CADENCE_HZ 10", command(CMD_SET_TELEMETRY_CADENCE_HZ, bytes([10]))),
        ("RETURN_CONFIG", command(CMD_RETURN_CONFIG)),
        ("RUN_BIST", command(CMD_RUN_BIST)),
        ("RESET_COUNTERS", command(CMD_RESET_COUNTERS)),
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
        out.writerow(["host_time_iso", "host_ms", "device_ms", "frame_count", "x_uT", "y_uT", "z_uT", "b_uT", "flags"])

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
                        out.writerow([iso, int(now * 1000), m.t_ms, m.frame_count,
                                      f"{m.x:.4f}", f"{m.y:.4f}", f"{m.z:.4f}", f"{m.b:.4f}", m.flags])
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
