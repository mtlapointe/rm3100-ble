// Browser-side session logging in IndexedDB. Samples are flushed every second in packed
// chunks, so a dropped link or closed tab loses at most ~1 s of data. The merge of
// Temperature and Humidity into each row, and the CSV column layout, live in rows.js, so the
// recorder and the export cannot disagree (ADR-0001).
import { RowBuilder, rowsToCSV, ROW_FIELDS, ROW_COLUMNS } from './rows.js';

const DB_NAME = 'rm3100';
const COLS = ROW_COLUMNS; // host, dev, fc, x, y, z, flags, temp, rh, env
const LEGACY_COLS = 7; // what 1.0 wrote: no temp, rh or env_flags

let dbp;
function db() {
  dbp ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const d = req.result;
      d.createObjectStore('sessions', { keyPath: 'id', autoIncrement: true });
      d.createObjectStore('chunks', { autoIncrement: true }).createIndex('session', 'session');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbp;
}

function tx(stores, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    const out = fn(t);
    t.oncomplete = () => resolve(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

/** Ask the browser not to evict our data under storage pressure. */
export async function requestPersistence() {
  try { return await navigator.storage?.persist?.(); } catch { return false; }
}

export class Recorder {
  constructor() { this.active = null; }

  async start(meta) {
    // `fw` says which firmware made the recording, so a reader knows which features the
    // file can contain. It is undefined when the config reply has not arrived yet.
    const session = { name: meta.name || '', device: meta.device || '', rate: meta.rate ?? null,
      fw: meta.fw ?? null, startedAt: Date.now(), endedAt: null, count: 0 };
    session.id = await tx(['sessions'], 'readwrite', (t) => t.objectStore('sessions').add(session));
    this.active = session;
    this.pending = [];
    // `latest` is the reading the app already holds, so the first rows carry it rather than
    // waiting up to a second for the next one (story 9); rows.js applies the 3 s rule to it.
    this.rows = new RowBuilder(meta.latest ?? null);
    this.seq = 0;
    this.timer = setInterval(() => this.flush(), 1000);
    return session;
  }

  /** Feed every parsed telemetry message: Mag samples become rows, Temperature is merged. */
  add(hostMs, m) {
    if (!this.active) return;
    const row = this.rows.push(hostMs, m);
    if (row) this.pending.push(...row);
  }

  async flush() {
    const s = this.active;
    if (!s || this.pending.length === 0) return;
    const rows = Float64Array.from(this.pending);
    this.pending = [];
    s.count += rows.length / COLS;
    s.endedAt = Date.now();
    const seq = this.seq++;
    await tx(['sessions', 'chunks'], 'readwrite', (t) => {
      // `cols` is each chunk's own column count, so a later version can widen the row
      // without making the chunks already on disk unreadable.
      t.objectStore('chunks').add({ session: s.id, seq, cols: COLS, rows });
      t.objectStore('sessions').put({ ...s });
    });
  }

  async stop() {
    clearInterval(this.timer);
    await this.flush();
    const s = this.active;
    if (s) {
      s.endedAt = Date.now();
      await tx(['sessions'], 'readwrite', (t) => t.objectStore('sessions').put({ ...s }));
    }
    this.active = null;
    return s;
  }
}

export function listSessions() {
  return tx(['sessions'], 'readonly', (t) => t.objectStore('sessions').getAll())
    .then((all) => all.sort((a, b) => b.startedAt - a.startedAt));
}

/** An empty set of columns: { host, dev, fc, x, y, z, flags, temp, rh, env }, each n long. */
function emptyColumns(n) {
  return Object.fromEntries(ROW_FIELDS.map((f) => [f, new Float64Array(n)]));
}

/**
 * Chunks in, columnar arrays out. Each chunk says how many columns its rows hold, so a
 * session recorded before this change — seven columns and no count — still loads, with
 * Temperature, Humidity and env_flags empty rather than zero.
 */
export function columnsFromChunks(chunks) {
  const sorted = [...chunks].sort((a, b) => a.seq - b.seq);
  const width = (c) => c.cols || LEGACY_COLS;
  const n = sorted.reduce((s, c) => s + c.rows.length / width(c), 0);
  const cols = emptyColumns(n);
  let i = 0;
  for (const c of sorted) {
    const w = width(c);
    for (let r = 0; r < c.rows.length; r += w, i++) {
      for (let k = 0; k < COLS; k++) cols[ROW_FIELDS[k]][i] = k < w ? c.rows[r + k] : NaN;
    }
  }
  return cols;
}

/** Returns columnar arrays { host, dev, fc, x, y, z, flags, temp, rh, env }. */
export async function loadSession(id) {
  const chunks = await tx(['chunks'], 'readonly', (t) => t.objectStore('chunks').index('session').getAll(id));
  return columnsFromChunks(chunks);
}

export async function deleteSession(id) {
  const keys = await tx(['chunks'], 'readonly', (t) => t.objectStore('chunks').index('session').getAllKeys(id));
  await tx(['sessions', 'chunks'], 'readwrite', (t) => {
    for (const k of keys) t.objectStore('chunks').delete(k);
    t.objectStore('sessions').delete(id);
  });
}

/** The columns of a recording out as CSV, laid out and formatted by rows.js. */
export function toCSV(cols) {
  const rows = [];
  for (let i = 0; i < cols.host.length; i++) rows.push(ROW_FIELDS.map((f) => cols[f]?.[i] ?? NaN));
  return rowsToCSV(rows);
}

/** Parse a CSV produced by toCSV() back into columns (for the Logs tab importer). */
export function fromCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  const head = lines.shift().split(',');
  const idx = (n) => head.indexOf(n);
  const ih = idx('host_ms'), id = idx('device_ms'), ifc = idx('frame_count');
  const ix = idx('x_uT'), iy = idx('y_uT'), iz = idx('z_uT'), ifl = idx('flags');
  // New in 1.1 and appended at the end; a file without them opens with those columns empty.
  const it = idx('temp_C'), ir = idx('rh_pct'), ie = idx('env_flags');
  if ([ih, ix, iy, iz].some((v) => v < 0)) throw new Error('Not an RM3100 log CSV (missing host_ms/x_uT/y_uT/z_uT)');
  const n = lines.length;
  const cols = emptyColumns(n);
  const num = (s) => (s === '' || s === undefined ? NaN : Number(s));
  const at = (f, i) => (i >= 0 ? num(f[i]) : NaN);
  lines.forEach((l, i) => {
    const f = l.split(',');
    cols.host[i] = num(f[ih]);
    cols.dev[i] = at(f, id);
    cols.fc[i] = at(f, ifc);
    cols.x[i] = num(f[ix]); cols.y[i] = num(f[iy]); cols.z[i] = num(f[iz]);
    cols.flags[i] = ifl >= 0 ? num(f[ifl]) : 0;
    cols.temp[i] = at(f, it); cols.rh[i] = at(f, ir); cols.env[i] = at(f, ie);
  });
  return cols;
}
