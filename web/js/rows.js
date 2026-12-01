// The recording row builder: Mag samples and Temperature Telemetry in, CSV rows out.
// Pure — no IndexedDB, no DOM — so the recorder and the CSV export share one merge rule
// (ADR-0001) and cannot disagree. Mirrors RowBuilder in tools/rm3100.py.

export const CSV_COLUMNS = ['host_time_iso', 'host_ms', 'device_ms', 'frame_count',
  'x_uT', 'y_uT', 'z_uT', 'b_uT', 'flags', 'temp_C', 'rh_pct', 'env_flags'];

/** The packed row the recorder stores, in this order. */
export const ROW_FIELDS = ['host', 'dev', 'fc', 'x', 'y', 'z', 'flags', 'temp', 'rh', 'env'];
export const ROW_COLUMNS = ROW_FIELDS.length;

/** A reading older than this, measured against the Mag sample's host time, is stale.
 *  The boundary is inclusive: exactly 3000 ms still counts as fresh (tools/rm3100.py). */
export const STALE_MS = 3000;

const fmt = (v, d) => (Number.isFinite(v) ? v.toFixed(d) : '');

/**
 * The CSV cells of one row, from a packed row: [host, dev, fc, x, y, z, flags, temp, rh, env].
 * A blank Temperature, Humidity or env_flags is NaN. |B| is derived here rather than stored.
 */
export function csvRow([host, dev, fc, x, y, z, flags, temp, rh, env]) {
  const b = Math.sqrt(x * x + y * y + z * z);
  return [new Date(host).toISOString(), host, fmt(dev, 0), fmt(fc, 0), fmt(x, 4), fmt(y, 4),
    fmt(z, 4), fmt(b, 4), fmt(flags, 0), fmt(temp, 2), fmt(rh, 2), fmt(env, 0)].join(',');
}

/** Packed rows in, the whole CSV out — the one place the column layout is written. */
export function rowsToCSV(rows) {
  return [CSV_COLUMNS.join(','), ...Array.from(rows, csvRow)].join('\r\n') + '\r\n';
}

/**
 * The merge rule, in one place. `latest` is the most recent Temperature Telemetry message
 * with the host time it arrived, or null before the first one.
 *
 * Temperature and Humidity are blank (NaN) before the first reading, once that reading is
 * more than 3 s older than the Mag sample, and for a reading that carried no values — so a
 * dead sensor never repeats its last value and nothing is invented. A reading that carried
 * no values still reports its flags in env_flags, so those rows can be filtered out;
 * env_flags itself is blank only when the reading is stale or has not arrived yet.
 */
export function mergeEnv(latest, hostMs) {
  const blank = { temperature: NaN, humidity: NaN, envFlags: NaN };
  if (!latest || hostMs - latest.hostMs > STALE_MS) return blank;
  const { temperature, humidity, flags } = latest.m;
  const hasValues = Number.isFinite(temperature) && Number.isFinite(humidity);
  return hasValues ? { temperature, humidity, envFlags: flags } : { ...blank, envFlags: flags };
}

/** Holds the latest reading and turns each Mag sample into a packed row. */
export class RowBuilder {
  /**
   * `latest` is a reading the caller already holds, as mergeEnv takes it — so a recording
   * started between two readings uses the one on screen instead of starting blank (story 9).
   * It is subject to the same 3 s rule as any other, so a reading already stale stays blank.
   */
  constructor(latest = null) { this.latest = latest; }

  /**
   * Feed a parsed telemetry message with the host time it arrived. A Temperature Telemetry
   * message is remembered as the latest reading; a Mag sample returns its packed row, with
   * the merged reading already in it. Anything else returns null.
   */
  push(hostMs, m) {
    if (m.kind === 'env') {
      this.latest = { hostMs, m };
      return null;
    }
    if (m.kind !== 'telemetry') return null;
    const { temperature, humidity, envFlags } = mergeEnv(this.latest, hostMs);
    return [hostMs, m.t, m.fc, m.x, m.y, m.z, m.flags, temperature, humidity, envFlags];
  }
}
