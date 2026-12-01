// Run: node --test web/test/*.test.mjs
// The recording row builder (ADR-0001): messages in, CSV text out. The same cases run as
// asserts in `python tools/rm3100.py --selftest`, so the two tools cannot drift apart.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FLAGS } from '../js/protocol.js';
import { RowBuilder, rowsToCSV, CSV_COLUMNS } from '../js/rows.js';

/** A Mag sample with |B| = 5, as the Python self-test uses. */
const mag = (fc) => ({ kind: 'telemetry', x: 3, y: 4, z: 0, t: fc * 100, fc, flags: 0 });
const env = (temperature, humidity, t, flags = 0) =>
  ({ kind: 'env', temperature, humidity, t, flags });

/** [(hostMs, message)] in, CSV text out. */
function csv(stream) {
  const rb = new RowBuilder();
  const rows = [];
  for (const [hostMs, m] of stream) {
    const row = rb.push(hostMs, m);
    if (row) rows.push(row);
  }
  return rowsToCSV(rows);
}

/** The temp_C, rh_pct and env_flags cells of each data row. */
const envCells = (text) => text.trim().split('\r\n').slice(1).map((l) => l.split(',').slice(-3));

/** [(hostMs, message)] in, CSV text out, starting from a reading the app already holds. */
function csvSeeded(latest, stream) {
  const rb = new RowBuilder(latest);
  const rows = [];
  for (const [hostMs, m] of stream) {
    const row = rb.push(hostMs, m);
    if (row) rows.push(row);
  }
  return rowsToCSV(rows);
}

test('a Mag sample taken before the first reading invents nothing', () => {
  assert.deepEqual(envCells(csv([[500, mag(1)]])), [['', '', '']]);
});

test('the most recent reading repeats across the Mag samples that follow it', () => {
  const text = csv([[1000, env(21.5, 48, 1000)], [1100, mag(1)], [2000, mag(2)]]);
  assert.deepEqual(envCells(text), [['21.50', '48.00', '0'], ['21.50', '48.00', '0']]);
});

test('the cells go blank once the reading is more than 3 s older than the Mag sample', () => {
  const text = csv([[1000, env(21.5, 48, 1000)], [4000, mag(1)], [4001, mag(2)]]);
  assert.deepEqual(envCells(text), [['21.50', '48.00', '0'], ['', '', '']]);
});

test('exactly 3000 ms old is still fresh, as in the Python reference', () => {
  const text = csv([[1000, env(21.5, 48, 1000)], [4000, mag(1)]]);
  assert.deepEqual(envCells(text), [['21.50', '48.00', '0']]);
});

test('a reading with no SHT31 blanks the cells but still says why in env_flags', () => {
  const missing = env(NaN, NaN, 1000, FLAGS.NO_SENSOR);
  const text = csv([[1000, missing], [1100, mag(1)]]);
  assert.deepEqual(envCells(text), [['', '', String(FLAGS.NO_SENSOR)]]);
});

test('a failed read replaces the last good reading and blanks its cells', () => {
  const text = csv([[1000, env(21.5, 48, 1000)],
    [1500, env(NaN, NaN, 1500, FLAGS.I2C_ERROR)], [1600, mag(1)]]);
  assert.deepEqual(envCells(text), [['', '', String(FLAGS.I2C_ERROR)]]);
});

test('a reading taken with the heater on keeps its values and carries HEATER_ON through', () => {
  const text = csv([[1000, env(31, 40, 1000, FLAGS.HEATER_ON)], [1100, mag(1)]]);
  assert.deepEqual(envCells(text), [['31.00', '40.00', String(FLAGS.HEATER_ON)]]);
});

test('a recording started with a reading already in hand uses it from the first row', () => {
  // Readings arrive once a second, so a recording started between two of them would have
  // blank rows for up to a second although the app is holding a fresh reading (story 9).
  const text = csvSeeded({ hostMs: 1000, m: env(21.5, 48, 1000) }, [[1100, mag(1)]]);
  assert.deepEqual(envCells(text), [['21.50', '48.00', '0']]);
});

test('a reading already too old to use is still blanked by the 3 s rule', () => {
  const text = csvSeeded({ hostMs: 1000, m: env(21.5, 48, 1000) }, [[4001, mag(1)]]);
  assert.deepEqual(envCells(text), [['', '', '']], 'seeding does not bypass the staleness rule');
});

test('the whole CSV matches the Python reference, column for column', () => {
  // tools/rm3100.py --selftest asserts this header and this row, with the same decimals.
  const t0 = Date.parse('2026-11-30T00:00:00.000Z');
  const text = csv([[t0, env(21.5, 48, 1000)], [t0, mag(7)]]);
  assert.equal(text,
    'host_time_iso,host_ms,device_ms,frame_count,x_uT,y_uT,z_uT,b_uT,flags,temp_C,rh_pct,env_flags\r\n'
    + `2026-11-30T00:00:00.000Z,${t0},700,7,3.0000,4.0000,0.0000,5.0000,0,21.50,48.00,0\r\n`);
  assert.equal(CSV_COLUMNS.length, 12, 'the three new columns are appended after the existing nine');
});
