// Run: node --test web/test/*.test.mjs
// Demo mode, tested the way the app sees it: command bytes in, framed packets out. The demo
// device is a 1.1 device (docs/PROTOCOL.md §4.2, §4.5, §5.2), so the Temperature readout,
// charts and heater toggle can all be tried without hardware.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Decoder } from '../js/frame.js';
import { parse, setRate, setHeater, returnConfig, FLAGS } from '../js/protocol.js';
import { DemoLink, demoEnv, demoMag } from '../js/transport.js';

/** A connected demo device, with every packet it sends decoded as the app decodes them. */
async function demoDevice(t) {
  const link = new DemoLink(() => Date.now()); // a clock the tests can run forward
  const dec = new Decoder();
  const msgs = [];
  link.ondata = (bytes) => { for (const pkt of dec.push(bytes)) msgs.push(parse(pkt)); };
  await link.connect();
  t.after(() => link.disconnect());
  const of = (kind) => msgs.filter((m) => m.kind === kind);
  return { link, msgs, of, last: (kind) => of(kind).at(-1) };
}

test('the demo device reports itself as a 1.1 device with an SHT31 fitted', async (t) => {
  const d = await demoDevice(t);
  await d.link.write(returnConfig());

  const c = d.last('config');
  assert.equal(c.fw, '1.1.0');
  assert.equal(c.fwDate, 20261130);
  assert.equal(c.shtPresent, true, 'the demo has a Temperature sensor to show');
  assert.ok(c.shtSerial > 0, 'a serial number for the Device tab');
  assert.equal(c.heaterOn, false);
  assert.equal(c.shtErrors, 0);
  assert.equal(c.i2cErrors, 0);
});

test('the demo sends Temperature Telemetry once a second, and rate 0 pauses it too', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const d = await demoDevice(t);

  t.mock.timers.tick(5000);
  assert.equal(d.of('env').length, 5, 'five seconds, five Temperature readings');
  assert.equal(d.of('telemetry').length, 50, 'Mag samples keep their own 10 Hz cadence');

  const e = d.last('env');
  assert.equal(e.flags, 0, 'the demo sensor reads cleanly');
  assert.ok(Math.abs(e.temperature - demoEnv(5000).temperature) < 1e-4);
  assert.ok(Math.abs(e.humidity - demoEnv(5000).humidity) < 1e-4);
  assert.equal(e.t, 5000, 'the device time the reading was taken');

  // Rate 0 pauses streaming, Temperature included (§4.1).
  await d.link.write(setRate(0));
  const paused = d.of('env').length;
  t.mock.timers.tick(5000);
  assert.equal(d.of('env').length, paused);
  assert.equal(d.of('telemetry').length, 50);
});

test('the demo heater marks its readings and switches itself off after 60 s', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const d = await demoDevice(t);

  await d.link.write(setHeater(true));
  const r = d.last('response');
  assert.equal(r.name, 'SET_HEATER');
  assert.equal(r.ok, true);
  assert.deepEqual([...r.payload], [1], 'the state now in effect');

  t.mock.timers.tick(1000);
  assert.ok(d.last('env').flags & FLAGS.HEATER_ON, 'readings taken while it is on say so');
  await d.link.write(returnConfig());
  assert.equal(d.last('config').heaterOn, true);

  // The device turns the heater off by itself after 60 s, and sends no response (§4.5).
  const replies = d.of('response').length;
  t.mock.timers.tick(60000);
  assert.equal(d.of('response').length, replies, 'it switches off silently');
  assert.equal(d.last('env').flags & FLAGS.HEATER_ON, 0);
  await d.link.write(returnConfig());
  assert.equal(d.last('config').heaterOn, false);
});

test('the demo heater can also be switched off by hand', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const d = await demoDevice(t);

  await d.link.write(setHeater(true));
  await d.link.write(setHeater(false));
  assert.deepEqual([...d.last('response').payload], [0]);
  assert.equal(d.last('response').ok, true);
  t.mock.timers.tick(1000);
  assert.equal(d.last('env').flags, 0);
});

test('the demo fakes no Thermal drift: its field never moves with Temperature', () => {
  // Average |B| over a minute now, and over another minute later on, by which time the
  // demo Temperature has wandered more than a degree. A demo that faked drift would show
  // the two means apart; this one must not.
  const meanB = (fromS) => {
    let sum = 0;
    const n = 600;
    for (let i = 0; i < n; i++) {
      const { x, y, z } = demoMag((fromS + i / 10) * 1000);
      sum += Math.hypot(x, y, z);
    }
    return sum / n;
  };
  const later = 165; // where the Temperature wander peaks
  const dT = Math.abs(demoEnv(later * 1000).temperature - demoEnv(0).temperature);
  assert.ok(dT > 1, `Temperature only moved ${dT.toFixed(2)} °C, so this proves nothing`);
  assert.ok(Math.abs(meanB(later) - meanB(0)) < 0.05, 'the field drifted with Temperature');
});

test('the demo Temperature wanders slowly while Humidity holds steady', () => {
  const at = (s) => demoEnv(s * 1000);
  const first = at(0);
  assert.ok(first.temperature > 15 && first.temperature < 30, `${first.temperature} °C is not room-like`);

  // Steady Humidity: the same percentage at every moment.
  for (const s of [0, 1, 60, 3600]) assert.equal(at(s).humidity, first.humidity);

  // Slowly wandering Temperature: never a visible jump between readings a second apart,
  // but more than a degree of movement over half an hour.
  let moved = 0;
  for (let s = 0; s < 1800; s++) {
    const step = Math.abs(at(s + 1).temperature - at(s).temperature);
    assert.ok(step < 0.05, `${step.toFixed(3)} °C in the second at ${s}s is a jump, not a wander`);
    moved = Math.max(moved, Math.abs(at(s).temperature - first.temperature));
    assert.ok(at(s).temperature > 15 && at(s).temperature < 30, `left the room at ${s}s`);
  }
  assert.ok(moved > 1, `wandered only ${moved.toFixed(2)} °C in half an hour`);
});
