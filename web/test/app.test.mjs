// Run: node --test web/test/*.test.mjs
// The screen logic of the Live, Logs and Device tabs that can be read without a browser:
// what the Temperature readout says, what the Temperature charts are given to draw, and
// how long the heater has left. The DOM wiring around these is not covered here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FLAGS } from '../js/protocol.js';
import { STALE_MS } from '../js/rows.js';
import { tempReadout, tempSeries, heaterCountdown, HEATER_S } from '../js/app.js';

const reading = (temperature, humidity, flags = 0) =>
  ({ hostMs: 10_000, m: { kind: 'env', temperature, humidity, t: 500, flags } });

test('the Temperature readout shows the latest reading, in °C only', () => {
  const r = tempReadout(reading(21.48, 46.5), 10_000);
  assert.equal(r.text, '21.5');
  assert.equal(r.heater, false);
  assert.ok(!JSON.stringify(r).includes('46.5'), 'Humidity is recorded, never shown');
});

test('the Temperature readout shows a dash when there is no value to show', () => {
  assert.deepEqual(tempReadout(null, 10_000), { text: '—', heater: false }, 'no reading yet');
  assert.equal(tempReadout(reading(NaN, NaN, FLAGS.NO_SENSOR), 10_000).text, '—', 'no SHT31');
  assert.equal(tempReadout(reading(NaN, NaN, FLAGS.I2C_ERROR), 10_000).text, '—', 'failed read');
  // A reading that stopped arriving goes to a dash on the same 3 s rule as the CSV cells.
  assert.equal(tempReadout(reading(21.5, 46.5), 10_000 + STALE_MS).text, '21.5', 'still fresh');
  assert.equal(tempReadout(reading(21.5, 46.5), 10_001 + STALE_MS).text, '—', 'stale');
});

test('the heater label sits beside a Temperature taken with the heater on', () => {
  const r = tempReadout(reading(23.2, 46.5, FLAGS.HEATER_ON), 10_000);
  assert.equal(r.text, '23.2');
  assert.equal(r.heater, true, 'so a heater-caused jump is not read as Thermal drift');
  // The label goes with the reading, so a stale one takes it away with the value.
  assert.equal(tempReadout(reading(23.2, 46.5, FLAGS.HEATER_ON), 20_000).heater, false);
});

test('a recording‘s Temperature chart is drawn on the same time axis, with gaps left open', () => {
  const cols = {
    host: Float64Array.from([1000, 2000, 3000, 4000]),
    temp: Float64Array.from([21.5, 21.6, NaN, 21.8]),
  };
  const [t, temp] = tempSeries(cols);
  assert.deepEqual([...t], [1, 2, 3, 4], 'seconds, as the magnetometer charts use');
  assert.deepEqual(temp, [21.5, 21.6, null, 21.8], 'a blank cell is a hole, not a zero');
});

test('a recording made before Temperature existed charts as an empty series', () => {
  const [t, temp] = tempSeries({ host: Float64Array.from([1000, 2000]) });
  assert.deepEqual([...t], [1, 2]);
  assert.deepEqual(temp, [null, null], 'nothing to draw, and nothing invented');
});

test('the heater countdown runs from 60 s down to 0 and stops there', () => {
  const t0 = 1_700_000_000_000;
  assert.equal(HEATER_S, 60, 'the device switches the heater off after 60 s (§4.5)');
  assert.equal(heaterCountdown(t0, t0), 60);
  assert.equal(heaterCountdown(t0, t0 + 1000), 59);
  assert.equal(heaterCountdown(t0, t0 + 59_500), 1);
  assert.equal(heaterCountdown(t0, t0 + 60_000), 0);
  assert.equal(heaterCountdown(t0, t0 + 90_000), 0, 'never counts past zero');
  assert.equal(heaterCountdown(null, t0), 0, 'nothing to count while the heater is off');
});
