// Run: node --test web/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc16, encode, Decoder } from '../js/frame.js';
import { parse, telemetryPacket, envPacket, setRate, setHeater, CMD, FLAGS, flagNames } from '../js/protocol.js';

const enc = new TextEncoder();

test('CRC-16/CCITT-FALSE check value', () => {
  assert.equal(crc16(enc.encode('123456789')), 0x29b1);
});

test('escapes FEND/FESC and round-trips across arbitrary chunking', () => {
  const pkt = telemetryPacket({ x: 24.5, y: -3.25, z: 40, t: 123456, fc: 0x7e7d, flags: 2 });
  const f = encode(pkt);
  const hex = Buffer.from(f).toString('hex');
  assert.ok(hex.includes('7d5e') && hex.includes('7d5d'));
  const stream = new Uint8Array([...enc.encode('boot junk'), ...f, ...f]);
  for (const size of [1, 3, 7, 20, stream.length]) {
    const d = new Decoder();
    const out = [];
    for (let i = 0; i < stream.length; i += size) out.push(...d.push(stream.subarray(i, i + size)));
    assert.equal(out.length, 2, `chunk ${size}`);
    assert.equal(d.crcErrors, 0);
    const m = parse(out[0]);
    assert.equal(m.kind, 'telemetry');
    assert.equal(m.fc, 0x7e7d);
    assert.equal(m.flags, 2);
    assert.ok(Math.abs(m.x - 24.5) < 1e-6 && Math.abs(m.y + 3.25) < 1e-6);
  }
});

test('corrupted frame is rejected and decoder resyncs', () => {
  const f = encode(telemetryPacket({ x: 1, y: 2, z: 3, t: 1, fc: 1 }));
  const bad = f.slice(); bad[5] ^= 0xff;
  const d = new Decoder();
  const out = d.push(new Uint8Array([...bad, ...f]));
  assert.equal(out.length, 1);
  assert.equal(d.crcErrors, 1);
});

test('command framing matches Python reference', () => {
  // python tools/rm3100.py --selftest prints: 7E 01 0A <crc> 7E
  const f = setRate(10);
  const c = crc16([CMD.SET_TELEMETRY_CADENCE_HZ, 10]);
  assert.deepEqual([...f], [0x7e, 0x01, 0x0a, c & 0xff, c >> 8, 0x7e].flatMap((b, i, a) =>
    (i > 0 && i < a.length - 1 && (b === 0x7e || b === 0x7d)) ? [0x7d, b ^ 0x20] : [b]));
});

// --- Protocol 1.1 ---
// The packets below are written out as real wire bytes, little-endian, so these
// tests double as documentation of the format. See docs/PROTOCOL.md §4.2, §4.5, §5.2.
const bytes = (hex) => Uint8Array.from(Buffer.from(hex.replace(/\s+/g, ''), 'hex'));

test('Temperature Telemetry parses into an env message', () => {
  //                hdr    temp_c   rh_pct   ts_ms    flags
  const m = parse(bytes('7f8101 0000c441 00002642 40e20100 00'));
  assert.equal(m.kind, 'env');
  assert.equal(m.temperature, 24.5);
  assert.equal(m.humidity, 41.5);
  assert.equal(m.t, 123456);
  assert.equal(m.flags, 0);
});

test('a no-value Temperature reading parses as NaN, not zero', () => {
  // No SHT31 fitted: both floats NaN, NO_SENSOR set.
  const m = parse(bytes('7f8101 0000c07f 0000c07f e8030000 10'));
  assert.equal(m.kind, 'env');
  assert.ok(Number.isNaN(m.temperature));
  assert.ok(Number.isNaN(m.humidity));
  assert.equal(m.t, 1000);
  assert.equal(m.flags, FLAGS.NO_SENSOR);
});

test('a Temperature Telemetry packet of the wrong length is rejected', () => {
  // 13 payload bytes exactly, or nothing: a short packet must not read as flags 0.
  assert.equal(parse(bytes('7f8101 0000c441 00002642 40e20100')), null, '12-byte payload');
  assert.equal(parse(bytes('7f8101 0000c441 00002642 40e20100 00 ff')), null, '14-byte payload');
  assert.equal(parse(bytes('7f8101')), null, 'empty payload');
});

test('every Temperature Telemetry flag is readable, heater included', () => {
  // A valid reading taken with the heater on: flags = HEATER_ON (bit 5) = 0x20.
  const heated = parse(bytes('7f8101 0000b141 00001b42 005c2605 20'));
  assert.equal(heated.temperature, 22.125);
  assert.ok(heated.flags & FLAGS.HEATER_ON);
  assert.deepEqual(flagNames(heated.flags), ['HEATER_ON']);

  // A failed read while the heater was on: I2C_ERROR (bit 0) | HEATER_ON = 0x21.
  const failed = parse(bytes('7f8101 0000c07f 0000c07f 005c2605 21'));
  assert.ok(Number.isNaN(failed.temperature));
  assert.deepEqual(flagNames(failed.flags).sort(), ['HEATER_ON', 'I2C_ERROR']);

  // Reserved bits 1–3 and 6–7 are 0 in 0x81, so nothing else decodes.
  assert.deepEqual(flagNames(parse(bytes('7f8101 0000c441 00002642 40e20100 00')).flags), []);
});

// RETURN_CONFIG, §4.2. The first 26 bytes are identical in both; a 1.1 device
// appends sht_present, sht_serial, heater_on and sht_errors.
//          fw     date     rev bist cyc  gain     rate err      fc   uptime
const CFG_26 = '7f0401 010000 0a293501 22 70 9001 00001643 0a 03000000 d204 005c2605';
//                                                                   present serial  htr errors
const CFG_36 = '7f0401 010100 0a293501 22 70 9001 00001643 0a 03000000 d204 005c2605 01 78563412 01 02000000';

test('a 1.0 config reply parses, with the 1.1 fields undefined rather than zero', () => {
  const m = parse(bytes(CFG_26));
  assert.equal(m.kind, 'config');
  assert.equal(m.fw, '1.0.0');
  assert.equal(m.revid, 0x22);
  assert.equal(m.rate, 10);
  assert.equal(m.i2cErrors, 3);
  assert.equal(m.frameCount, 1234);
  assert.equal(m.uptimeMs, 86400000);
  assert.equal(m.shtPresent, undefined);
  assert.equal(m.shtSerial, undefined);
  assert.equal(m.heaterOn, undefined);
  assert.equal(m.shtErrors, undefined);
});

test('a 1.1 config reply parses the appended SHT31 fields', () => {
  const m = parse(bytes(CFG_36));
  assert.equal(m.kind, 'config');
  assert.equal(m.fw, '1.1.0');
  assert.equal(m.gain, 150);
  assert.equal(m.i2cErrors, 3, 'RM3100 errors only');
  assert.equal(m.shtPresent, true);
  assert.equal(m.shtSerial, 0x12345678);
  assert.equal(m.heaterOn, true);
  assert.equal(m.shtErrors, 2);
});

test('a config reply longer than 36 bytes still parses, a shorter one is discarded', () => {
  assert.equal(parse(bytes(`${CFG_36} aabbccdd`)).shtErrors, 2, 'a later version may append more');
  assert.notEqual(parse(bytes(CFG_26.slice(0, -2))).kind, 'config', 'under 26 bytes is malformed');
});

test('SET_HEATER frames are exactly the bytes the Python reference emits', () => {
  // python tools/rm3100.py: encode(12 01) / encode(12 00), CRC-16 low byte first.
  assert.deepEqual([...setHeater(true)], [...bytes('7e 12 01 3f68 7e')]);
  assert.deepEqual([...setHeater(false)], [...bytes('7e 12 00 1e78 7e')]);
});

test('a SET_HEATER response reports the heater state now in effect', () => {
  const on = parse(bytes('7f1201 01'));
  assert.equal(on.name, 'SET_HEATER');
  assert.equal(on.ok, true);
  assert.deepEqual([...on.payload], [1]);

  // Rejected (no SHT31): status 0, state unchanged — still one payload byte.
  const rejected = parse(bytes('7f1200 00'));
  assert.equal(rejected.ok, false);
  assert.deepEqual([...rejected.payload], [0]);
});

test('envPacket builds the wire bytes of §5.2, NaN values included', () => {
  // The same packet as the parse test above, built instead of hand-written.
  assert.deepEqual([...envPacket({ temperature: 24.5, humidity: 41.5, t: 123456 })],
    [...bytes('7f8101 0000c441 00002642 40e20100 00')]);
  // A reading with no values: NaN in both floats, never 0 (§5.2).
  assert.deepEqual([...envPacket({ temperature: NaN, humidity: NaN, t: 1000, flags: FLAGS.NO_SENSOR })],
    [...bytes('7f8101 0000c07f 0000c07f e8030000 10')]);
  const m = parse(envPacket({ temperature: 22.125, humidity: 38.75, t: 86400000, flags: FLAGS.HEATER_ON }));
  assert.equal(m.kind, 'env');
  assert.equal(m.temperature, 22.125);
  assert.equal(m.humidity, 38.75);
  assert.equal(m.t, 86400000);
  assert.equal(m.flags, FLAGS.HEATER_ON);
});

test('Temperature Telemetry round-trips framing across arbitrary chunking', () => {
  // timestamp_ms 0x00017e7d puts both FEND (7e) and FESC (7d) in the payload.
  const pkt = bytes('7f8101 0000c441 00002642 7d7e0100 20');
  const f = encode(pkt);
  const hex = Buffer.from(f).toString('hex');
  assert.ok(hex.includes('7d5e') && hex.includes('7d5d'));
  const stream = new Uint8Array([...enc.encode('boot junk'), ...f, ...f]);
  for (const size of [1, 2, 5, 13, stream.length]) {
    const d = new Decoder();
    const out = [];
    for (let i = 0; i < stream.length; i += size) out.push(...d.push(stream.subarray(i, i + size)));
    assert.equal(out.length, 2, `chunk ${size}`);
    assert.equal(d.crcErrors, 0);
    const m = parse(out[1]);
    assert.equal(m.kind, 'env');
    assert.equal(m.temperature, 24.5);
    assert.equal(m.humidity, 41.5);
    assert.equal(m.t, 0x00017e7d);
    assert.equal(m.flags, FLAGS.HEATER_ON);
  }
});
