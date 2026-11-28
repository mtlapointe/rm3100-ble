// Browser-side session logging in IndexedDB. Samples are flushed every second in packed
// chunks, so a dropped link or closed tab loses at most ~1 s of data.

const DB_NAME = 'rm3100';
const COLS = 7; // hostMs, deviceMs, frameCount, x, y, z, flags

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
    const session = { name: meta.name || '', device: meta.device || '', rate: meta.rate ?? null,
      startedAt: Date.now(), endedAt: null, count: 0 };
    session.id = await tx(['sessions'], 'readwrite', (t) => t.objectStore('sessions').add(session));
    this.active = session;
    this.pending = [];
    this.seq = 0;
    this.timer = setInterval(() => this.flush(), 1000);
    return session;
  }

  add(hostMs, m) {
    if (!this.active) return;
    this.pending.push(hostMs, m.t, m.fc, m.x, m.y, m.z, m.flags);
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
      t.objectStore('chunks').add({ session: s.id, seq, rows });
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

/** Returns columnar arrays { host, dev, fc, x, y, z, flags }. */
export async function loadSession(id) {
  const chunks = await tx(['chunks'], 'readonly', (t) => t.objectStore('chunks').index('session').getAll(id));
  chunks.sort((a, b) => a.seq - b.seq);
  const n = chunks.reduce((s, c) => s + c.rows.length / COLS, 0);
  const cols = { host: new Float64Array(n), dev: new Float64Array(n), fc: new Float64Array(n),
    x: new Float64Array(n), y: new Float64Array(n), z: new Float64Array(n), flags: new Float64Array(n) };
  const keys = Object.keys(cols);
  let i = 0;
  for (const c of chunks) {
    for (let r = 0; r < c.rows.length; r += COLS, i++) {
      for (let k = 0; k < COLS; k++) cols[keys[k]][i] = c.rows[r + k];
    }
  }
  return cols;
}

export async function deleteSession(id) {
  const keys = await tx(['chunks'], 'readonly', (t) => t.objectStore('chunks').index('session').getAllKeys(id));
  await tx(['sessions', 'chunks'], 'readwrite', (t) => {
    for (const k of keys) t.objectStore('chunks').delete(k);
    t.objectStore('sessions').delete(id);
  });
}

const fmt = (v, d) => (Number.isFinite(v) ? v.toFixed(d) : '');

export function toCSV(cols) {
  const lines = ['host_time_iso,host_ms,device_ms,frame_count,x_uT,y_uT,z_uT,b_uT,flags'];
  for (let i = 0; i < cols.host.length; i++) {
    const x = cols.x[i], y = cols.y[i], z = cols.z[i];
    const b = Math.sqrt(x * x + y * y + z * z);
    lines.push([new Date(cols.host[i]).toISOString(), cols.host[i], cols.dev[i], cols.fc[i],
      fmt(x, 4), fmt(y, 4), fmt(z, 4), fmt(b, 4), cols.flags[i]].join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

/** Parse a CSV produced by toCSV() back into columns (for the Logs tab importer). */
export function fromCSV(text) {
  const lines = text.trim().split(/\r?\n/);
  const head = lines.shift().split(',');
  const idx = (n) => head.indexOf(n);
  const ih = idx('host_ms'), id = idx('device_ms'), ifc = idx('frame_count');
  const ix = idx('x_uT'), iy = idx('y_uT'), iz = idx('z_uT'), ifl = idx('flags');
  if ([ih, ix, iy, iz].some((v) => v < 0)) throw new Error('Not an RM3100 log CSV (missing host_ms/x_uT/y_uT/z_uT)');
  const n = lines.length;
  const cols = { host: new Float64Array(n), dev: new Float64Array(n), fc: new Float64Array(n),
    x: new Float64Array(n), y: new Float64Array(n), z: new Float64Array(n), flags: new Float64Array(n) };
  const num = (s) => (s === '' || s === undefined ? NaN : Number(s));
  lines.forEach((l, i) => {
    const f = l.split(',');
    cols.host[i] = num(f[ih]);
    cols.dev[i] = id >= 0 ? num(f[id]) : NaN;
    cols.fc[i] = ifc >= 0 ? num(f[ifc]) : NaN;
    cols.x[i] = num(f[ix]); cols.y[i] = num(f[iy]); cols.z[i] = num(f[iz]);
    cols.flags[i] = ifl >= 0 ? num(f[ifl]) : 0;
  });
  return cols;
}
