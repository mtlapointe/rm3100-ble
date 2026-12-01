// Packet layer: build commands, parse responses/telemetry. See docs/PROTOCOL.md §3–5.
import { encode } from './frame.js';

export const RESPONSE = 0x7f;
export const CMD = {
  SET_TELEMETRY_CADENCE_HZ: 0x01,
  SET_MAG_CONSTANTS: 0x02, // reserved
  APPLY_DEFAULTS: 0x03, // reserved
  RETURN_CONFIG: 0x04,
  RUN_BIST: 0x10,
  RESET_COUNTERS: 0x11,
  SET_HEATER: 0x12,
};
export const TELEMETRY = 0x80;
export const ENV_TELEMETRY = 0x81;
export const MAX_RATE_HZ = 50;

export const FLAGS = {
  I2C_ERROR: 1 << 0,
  OUT_OF_RANGE: 1 << 1,
  OVERRUN: 1 << 2,
  BLE_DROP: 1 << 3,
  NO_SENSOR: 1 << 4,
  HEATER_ON: 1 << 5, // 0x81 only (§5.2); never set in a Mag sample
};

export function flagNames(f) {
  return Object.entries(FLAGS).filter(([, bit]) => f & bit).map(([n]) => n);
}

/** Framed command bytes ready to write to a link. */
export function command(cmd, payload = []) {
  return encode(Uint8Array.from([cmd, ...payload]));
}

export const setRate = (hz) => command(CMD.SET_TELEMETRY_CADENCE_HZ, [hz]);
export const returnConfig = () => command(CMD.RETURN_CONFIG);
export const runBist = () => command(CMD.RUN_BIST);
export const resetCounters = () => command(CMD.RESET_COUNTERS);
/** SET_HEATER (§4.5). The heater also switches itself off after 60 s. */
export const setHeater = (on) => command(CMD.SET_HEATER, [on ? 1 : 0]);

const cmdName = Object.fromEntries(Object.entries(CMD).map(([k, v]) => [v, k]));

/**
 * Parse an unescaped packet (CRC stripped) into a typed message, or null if malformed.
 * Telemetry: { kind:'telemetry', x, y, z, t, fc, flags }
 * Env:       { kind:'env', temperature, humidity, t, flags } — 0x81, §5.2
 * Config:    { kind:'config', ...fields } — fields absent from a short payload are undefined
 * Other:     { kind:'response', cmd, name, ok, payload }
 */
export function parse(pkt) {
  if (pkt.length < 3 || pkt[0] !== RESPONSE) return null;
  const cmd = pkt[1];
  const ok = pkt[2] === 1;
  const pl = pkt.subarray(3);
  const dv = new DataView(pl.buffer, pl.byteOffset, pl.byteLength);

  if (cmd === TELEMETRY) {
    if (pl.length !== 19) return null;
    return {
      kind: 'telemetry',
      x: dv.getFloat32(0, true),
      y: dv.getFloat32(4, true),
      z: dv.getFloat32(8, true),
      t: dv.getUint32(12, true),
      fc: dv.getUint16(16, true),
      flags: dv.getUint8(18),
    };
  }
  if (cmd === ENV_TELEMETRY) {
    if (pl.length !== 13) return null;
    return {
      kind: 'env',
      temperature: dv.getFloat32(0, true),
      humidity: dv.getFloat32(4, true),
      t: dv.getUint32(8, true),
      flags: dv.getUint8(12),
    };
  }
  if (cmd === CMD.RETURN_CONFIG && ok && pl.length >= 26) {
    // §4.2 length rule: accept 26 bytes or more and read only the fields present.
    // A field beyond the payload is absent (undefined), never 0.
    const has = (end) => pl.length >= end;
    return {
      kind: 'config',
      fw: `${pl[0]}.${pl[1]}.${pl[2]}`,
      fwDate: dv.getUint32(3, true),
      revid: pl[7],
      bist: pl[8],
      cycleCount: dv.getUint16(9, true),
      gain: dv.getFloat32(11, true),
      rate: pl[15],
      i2cErrors: dv.getUint32(16, true),
      frameCount: dv.getUint16(20, true),
      uptimeMs: dv.getUint32(22, true),
      shtPresent: has(27) ? pl[26] === 1 : undefined,
      shtSerial: has(31) ? dv.getUint32(27, true) : undefined,
      heaterOn: has(32) ? pl[31] === 1 : undefined,
      shtErrors: has(36) ? dv.getUint32(32, true) : undefined,
    };
  }
  return { kind: 'response', cmd, name: cmdName[cmd] ?? `0x${cmd.toString(16)}`, ok, payload: pl.slice() };
}

/** Build a telemetry packet (unescaped) — used by tests and the demo source. */
export function telemetryPacket({ x, y, z, t, fc, flags = 0 }) {
  const pkt = new Uint8Array(3 + 19);
  pkt.set([RESPONSE, TELEMETRY, 1]);
  const dv = new DataView(pkt.buffer, 3);
  dv.setFloat32(0, x, true);
  dv.setFloat32(4, y, true);
  dv.setFloat32(8, z, true);
  dv.setUint32(12, t >>> 0, true);
  dv.setUint16(16, fc & 0xffff, true);
  dv.setUint8(18, flags);
  return pkt;
}

/**
 * Build a Temperature Telemetry packet (unescaped, §5.2) — used by tests and the demo source.
 * A reading with no values passes NaN for both floats; neither is ever sent as 0.
 */
export function envPacket({ temperature, humidity, t, flags = 0 }) {
  const pkt = new Uint8Array(3 + 13);
  pkt.set([RESPONSE, ENV_TELEMETRY, 1]);
  const dv = new DataView(pkt.buffer, 3);
  dv.setFloat32(0, temperature, true);
  dv.setFloat32(4, humidity, true);
  dv.setUint32(8, t >>> 0, true);
  dv.setUint8(12, flags);
  return pkt;
}
