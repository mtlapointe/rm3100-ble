// Run: node --test web/test/*.test.mjs
// The screen logic of the Live, Logs and Device tabs that can be read without a browser:
// what the Temperature readout says, what the Temperature charts are given to draw, and
// how long the heater has left. The DOM wiring around these is not covered here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FLAGS } from '../js/protocol.js';
import { STALE_MS, mergeEnv } from '../js/rows.js';
import { tempReadout, tempSeries, heaterCountdown, heaterText, fwLabel, HEATER_S } from '../js/app.js';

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

test('the Live readout reads a reading by the same rule the recording rows use', () => {
  // One implementation, in rows.js: whatever mergeEnv blanks, the readout dashes, and the
  // heater label follows the env_flags it reports — so the two cannot drift apart.
  const cases = [null, reading(21.48, 46.5), reading(NaN, NaN, FLAGS.NO_SENSOR),
    reading(NaN, NaN, FLAGS.I2C_ERROR), reading(23.2, 46.5, FLAGS.HEATER_ON),
    // The two floats are valid or NaN together (§5.2), so a half-valid reading is no
    // reading: the row builder blanks it, and the readout must agree.
    reading(21.5, NaN)];
  for (const latest of cases) {
    for (const now of [10_000, 10_000 + STALE_MS, 10_001 + STALE_MS]) {
      const { temperature, envFlags } = mergeEnv(latest, now);
      assert.deepEqual(tempReadout(latest, now), {
        text: Number.isFinite(temperature) ? temperature.toFixed(1) : '—',
        heater: !!(envFlags & FLAGS.HEATER_ON),
      }, `${JSON.stringify(latest)} at ${now}`);
    }
  }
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

test('a recording says which firmware made it, wherever it is listed or viewed', () => {
  // Story 40: the version is on the session, so a reader knows which features the file
  // can hold. The CSV columns are fixed (story 13), so this is the only place it shows.
  assert.equal(fwLabel('1.1.0'), 'firmware 1.1.0');
  // A recording made before this change, or started before the config reply arrived, has
  // none — and an absent version is unknown, never a version it might not have been (§4.2).
  assert.equal(fwLabel(null), 'firmware unknown');
  assert.equal(fwLabel(undefined), 'firmware unknown', 'an imported CSV carries no version');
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

test('the countdown is only shown for a heater this app turned on', () => {
  const t0 = 1_700_000_000_000;
  assert.match(heaterText(t0, t0 + 20_000), /\b40 s\b/, 'counted from when we switched it on');
  // Connecting to a device that is already heating: HEATER_ON says it is on, and nothing in
  // the protocol says for how long (§4.5), so no number is shown rather than a wrong one.
  const unknown = heaterText(null, t0);
  assert.match(unknown, /on/i, 'the heater is still reported as on');
  assert.ok(!/\d+ s\b/.test(unknown), `no remaining time is claimed: ${unknown}`);
});
