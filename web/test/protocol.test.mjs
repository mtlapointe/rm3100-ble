// Run: node --test web/test/*.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { crc16, encode, Decoder } from '../js/frame.js';
import { parse, telemetryPacket, setRate, CMD } from '../js/protocol.js';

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
