// Links that carry the framed byte stream: BLE (Nordic UART), USB Web Serial, and a demo simulator.
// Each exposes: connect(), disconnect(), write(Uint8Array), ondata(Uint8Array), onclose(), name.
import { Decoder, encode } from './frame.js';
import { CMD, RESPONSE, FLAGS, telemetryPacket, envPacket, MAX_RATE_HZ } from './protocol.js';

export const NUS_SERVICE = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';
export const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';

class Link {
  constructor() {
    this.ondata = () => {};
    this.onclose = () => {};
    this.name = '';
  }
}

export class BleLink extends Link {
  static supported() { return !!navigator.bluetooth; }

  async connect() {
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'RM3100' }, { services: [NUS_SERVICE] }],
      optionalServices: [NUS_SERVICE],
    });
    this.name = this.device.name || 'RM3100';
    this.device.addEventListener('gattserverdisconnected', () => this.onclose());
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(NUS_SERVICE);
    this.rx = await svc.getCharacteristic(NUS_RX);
    this.tx = await svc.getCharacteristic(NUS_TX);
    this.tx.addEventListener('characteristicvaluechanged', (e) => {
      const v = e.target.value;
      this.ondata(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    });
    await this.tx.startNotifications();
  }

  async write(bytes) {
    // Commands are tiny; split at 20 bytes so they fit even the default MTU.
    for (let i = 0; i < bytes.length; i += 20) {
      await this.rx.writeValueWithoutResponse(bytes.slice(i, i + 20));
    }
  }

  async disconnect() {
    try { this.device?.gatt?.disconnect(); } catch { /* already gone */ }
  }
}

export class SerialLink extends Link {
  static supported() { return !!navigator.serial; }

  async connect() {
    this.port = await navigator.serial.requestPort();
    await this.port.open({ baudRate: 115200 });
    this.name = 'USB serial';
    this.reading = true;
    this.port.addEventListener('disconnect', () => this.onclose());
    this.loop();
  }

  async loop() {
    while (this.reading && this.port.readable) {
      this.reader = this.port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await this.reader.read();
          if (done) break;
          if (value) this.ondata(value);
        }
      } catch { /* port lost */ } finally {
        this.reader.releaseLock();
      }
    }
    this.onclose();
  }

  async write(bytes) {
    const w = this.port.writable.getWriter();
    try { await w.write(bytes); } finally { w.releaseLock(); }
  }

  async disconnect() {
    this.reading = false;
    try { await this.reader?.cancel(); } catch { /* ignore */ }
    try { await this.port?.close(); } catch { /* ignore */ }
  }
}

const TAU = Math.PI * 2;
/** The serial the prototype's board reported, so the Device tab shows a plausible one. */
const DEMO_SHT_SERIAL = 0x12345678;
/** How long the heater stays on before the device switches it off itself (§4.5). */
const HEATER_MS = 60000;

/**
 * The demo device's Temperature and Humidity, from milliseconds since it connected.
 * Temperature wanders slowly around a room temperature — two slow sines, so it drifts
 * without ever jumping — and Humidity is steady, as a room's is over a few minutes.
 * Deterministic, so the demo looks the same every run and can be tested.
 */
export function demoEnv(tMs) {
  const min = tMs / 60000;
  return {
    temperature: 21.5 + 1.6 * Math.sin((TAU * min) / 11) + 0.5 * Math.sin((TAU * min) / 3.7),
    humidity: 46.5,
  };
}

/**
 * The demo device's magnetic field, from milliseconds since it connected: a horizontal
 * field rotating once every 25 s with a Goleta-like magnitude. It takes no notice of
 * demoEnv(), so the demo fakes no Thermal drift — the field never moves with Temperature.
 */
export function demoMag(tMs) {
  const a = tMs / 4000;
  return { x: 24 * Math.cos(a), y: 24 * Math.sin(a), z: 40 + 0.5 * Math.sin(a * 3) };
}

/** Simulated device speaking the real protocol — for trying the app without hardware. */
export class DemoLink extends Link {
  static supported() { return true; }

  /** `now` is the demo's clock, in milliseconds; tests pass one they control. */
  constructor(now = () => performance.now()) {
    super();
    this.now = now;
  }

  async connect() {
    this.name = 'Demo device';
    this.rate = 10;
    this.fc = 0;
    this.heaterOn = false;
    this.t0 = this.now();
    this.dec = new Decoder();
    this.schedule();
  }

  /** Milliseconds since the demo device "booted", its `millis()`. */
  elapsed() { return Math.round(this.now() - this.t0); }

  schedule() {
    clearInterval(this.timer);
    clearInterval(this.envTimer);
    if (!this.rate) return; // rate 0 pauses Temperature as well as Mag samples (§4.1)
    this.timer = setInterval(() => this.tick(), 1000 / this.rate);
    // Temperature Telemetry runs at its own fixed 1 Hz, whatever the Mag sample rate.
    this.envTimer = setInterval(() => this.envTick(), 1000);
  }

  tick() {
    const t = this.elapsed();
    const n = () => (Math.random() - 0.5) * 0.04;
    const { x, y, z } = demoMag(t);
    this.emit(telemetryPacket({ x: x + n(), y: y + n(), z: z + n(), t, fc: this.fc++ }));
  }

  /** Like the firmware: the heater switches itself off 60 s on, and says nothing when it does. */
  setHeater(on) {
    clearTimeout(this.heaterTimer);
    this.heaterOn = on;
    if (on) this.heaterTimer = setTimeout(() => { this.heaterOn = false; }, HEATER_MS);
  }

  envTick() {
    const t = this.elapsed();
    const { temperature, humidity } = demoEnv(t);
    this.emit(envPacket({ temperature, humidity, t, flags: this.heaterOn ? FLAGS.HEATER_ON : 0 }));
  }

  emit(pkt) {
    const f = encode(pkt);
    // Deliver in 20-byte chunks, like a BLE link at default MTU.
    for (let i = 0; i < f.length; i += 20) this.ondata(f.slice(i, i + 20));
  }

  respond(cmd, ok, payload = []) {
    this.emit(Uint8Array.from([RESPONSE, cmd, ok ? 1 : 0, ...payload]));
  }

  async write(bytes) {
    for (const pkt of this.dec.push(bytes)) {
      const cmd = pkt[0];
      if (cmd === CMD.SET_TELEMETRY_CADENCE_HZ) {
        const ok = pkt.length === 2 && pkt[1] <= MAX_RATE_HZ;
        if (ok) { this.rate = pkt[1]; this.schedule(); }
        this.respond(cmd, ok, [this.rate]);
      } else if (cmd === CMD.RETURN_CONFIG) {
        // A 1.1 device: 36 bytes, with the four SHT31 fields appended (§4.2).
        const pl = new Uint8Array(36);
        const dv = new DataView(pl.buffer);
        pl.set([1, 1, 0]);
        dv.setUint32(3, 20261130, true);
        pl[7] = 0x22; pl[8] = 0x7f;
        dv.setUint16(9, 400, true);
        dv.setFloat32(11, 150, true);
        pl[15] = this.rate;
        dv.setUint16(20, this.fc & 0xffff, true);
        dv.setUint32(22, this.elapsed(), true);
        pl[26] = 1; // sht_present
        dv.setUint32(27, DEMO_SHT_SERIAL, true);
        pl[31] = this.heaterOn ? 1 : 0;
        dv.setUint32(32, 0, true); // sht_errors: the demo sensor never fails
        this.respond(cmd, true, pl);
      } else if (cmd === CMD.SET_HEATER) {
        // The demo always has its SHT31, so only a malformed payload is rejected (§4.5).
        const ok = pkt.length === 2 && pkt[1] <= 1;
        if (ok) this.setHeater(pkt[1] === 1);
        this.respond(cmd, ok, [this.heaterOn ? 1 : 0]);
      } else if (cmd === CMD.RUN_BIST) {
        this.respond(cmd, true, [0x7f]);
      } else if (cmd === CMD.RESET_COUNTERS) {
        this.respond(cmd, true);
      } else {
        this.respond(cmd, false);
      }
    }
  }

  async disconnect() {
    clearInterval(this.timer);
    clearInterval(this.envTimer);
    clearTimeout(this.heaterTimer);
    this.onclose();
  }
}
