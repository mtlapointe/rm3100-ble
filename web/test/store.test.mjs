// Run: node --test web/test/*.test.mjs
// Recording storage and CSV: what the recorder packs into its chunks, what a loaded session
// exports, and what the importer accepts back. No IndexedDB is touched here — store.js only
// opens the database inside the calls that need it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FLAGS } from '../js/protocol.js';
import { RowBuilder, rowsToCSV, ROW_COLUMNS } from '../js/rows.js';
import { columnsFromChunks, toCSV, fromCSV } from '../js/store.js';

const mag = (fc) => ({ kind: 'telemetry', x: 3, y: 4, z: 0, t: fc * 100, fc, flags: 0 });
const env = (temperature, humidity, t, flags = 0) =>
  ({ kind: 'env', temperature, humidity, t, flags });

/** Record a stream the way Recorder does, then load and export it. */
function recordAndExport(stream) {
  const rb = new RowBuilder();
  const rows = [];
  for (const [hostMs, m] of stream) {
    const row = rb.push(hostMs, m);
    if (row) rows.push(row);
  }
  const chunk = { seq: 0, cols: ROW_COLUMNS, rows: Float64Array.from(rows.flat()) };
  return { live: rowsToCSV(rows), stored: toCSV(columnsFromChunks([chunk])) };
}

test('a recorded session exports the same CSV the row builder produces live', () => {
  const { live, stored } = recordAndExport([
    [1000, env(21.5, 48, 1000)], [1100, mag(1)], [2000, mag(2)],
    [5500, env(NaN, NaN, 5500, FLAGS.NO_SENSOR)], [5600, mag(3)],
    [9000, mag(4)], // the NO_SENSOR reading is stale by now: env_flags blanks too
  ]);
  assert.equal(stored, live);
  assert.deepEqual(stored.trim().split('\r\n').slice(1).map((l) => l.split(',').slice(-3)), [
    ['21.50', '48.00', '0'],
    ['21.50', '48.00', '0'],
    ['', '', String(FLAGS.NO_SENSOR)],
    ['', '', ''],
  ]);
});

test('a session recorded before this change loads and exports with the new columns empty', () => {
  // Seven columns per row, and no column count on the chunk, is what 1.0 wrote.
  const old = { seq: 0, rows: Float64Array.from([1000, 700, 7, 3, 4, 0, 0]) };
  const cols = columnsFromChunks([old]);
  assert.equal(cols.host.length, 1);
  assert.equal(cols.x[0], 3);
  assert.equal(toCSV(cols).trim().split('\r\n')[1].split(',').slice(-3).join('|'), '||');
});

test('chunks are exported in recording order whatever order they come back in', () => {
  const chunk = (seq, host) => ({ seq, cols: ROW_COLUMNS, rows: Float64Array.from(
    [host, 700, 7, 3, 4, 0, 0, 21.5, 48, 0]) });
  const cols = columnsFromChunks([chunk(1, 2000), chunk(0, 1000)]);
  assert.deepEqual([...cols.host], [1000, 2000]);
  assert.deepEqual([...cols.temp], [21.5, 21.5]);
});

test('an exported CSV re-opens, with or without the new columns', () => {
  const { stored } = recordAndExport([[1000, env(21.5, 48, 1000, FLAGS.HEATER_ON)], [1100, mag(1)]]);
  assert.equal(toCSV(fromCSV(stored)), stored, 'round trip');

  const legacy = 'host_time_iso,host_ms,device_ms,frame_count,x_uT,y_uT,z_uT,b_uT,flags\r\n'
    + '1970-01-01T00:00:01.000Z,1000,700,7,3.0000,4.0000,0.0000,5.0000,0\r\n';
  const cols = fromCSV(legacy);
  assert.equal(cols.x[0], 3);
  assert.equal(toCSV(cols).trim().split('\r\n')[1],
    '1970-01-01T00:00:01.000Z,1000,700,7,3.0000,4.0000,0.0000,5.0000,0,,,');
});
