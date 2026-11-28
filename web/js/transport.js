// Links that carry the framed byte stream: BLE (Nordic UART), USB Web Serial, and a demo simulator.
// Each exposes: connect(), disconnect(), write(Uint8Array), ondata(Uint8Array), onclose(), name.
import { Decoder, encode } from './frame.js';
import { CMD, RESPONSE, telemetryPacket, MAX_RATE_HZ } from './protocol.js';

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

/** Simulated device speaking the real protocol — for trying the app without hardware. */
export class DemoLink extends Link {
  static supported() { return true; }

  async connect() {
    this.name = 'Demo device';
    this.rate = 10;
    this.fc = 0;
    this.t0 = performance.now();
    this.dec = new Decoder();
    this.schedule();
  }

  schedule() {
    clearInterval(this.timer);
    if (this.rate) this.timer = setInterval(() => this.tick(), 1000 / this.rate);
  }

  tick() {
    const t = performance.now() - this.t0;
    const a = t / 4000;
    const n = () => (Math.random() - 0.5) * 0.04;
    // Slowly rotating horizontal field with Goleta-like magnitude.
    const pkt = telemetryPacket({
      x: 24 * Math.cos(a) + n(), y: 24 * Math.sin(a) + n(), z: 40 + 0.5 * Math.sin(a * 3) + n(),
      t, fc: this.fc++,
    });
    this.emit(pkt);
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
        const pl = new Uint8Array(26);
        const dv = new DataView(pl.buffer);
        pl.set([1, 0, 0]);
        dv.setUint32(3, 20261128, true);
        pl[7] = 0x22; pl[8] = 0x7f;
        dv.setUint16(9, 400, true);
        dv.setFloat32(11, 150, true);
        pl[15] = this.rate;
        dv.setUint16(20, this.fc & 0xffff, true);
        dv.setUint32(22, Math.round(performance.now() - this.t0), true);
        this.respond(cmd, true, pl);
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
    this.onclose();
  }
}
