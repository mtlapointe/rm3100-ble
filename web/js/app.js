// RM3100 web app: connect, live plot, rate control, recording, logs.
import { Decoder } from './frame.js';
import * as P from './protocol.js';
import { BleLink, SerialLink, DemoLink } from './transport.js';
import { Recorder, listSessions, loadSession, deleteSession, toCSV, fromCSV, requestPersistence } from './store.js';
import { mergeEnv, ROW_COLUMNS } from './rows.js';

const $ = (id) => document.getElementById(id);
const uPlot = () => globalThis.uPlot;

// ------------------------------------------------------------------ state
let link = null;
let decoder = null;
let lastFc = null;
const stats = { frames: 0, lost: 0 };
let config = null;
const recorder = new Recorder();
let recTimer = null;
let wakeLock = null;

const LIVE_MAX_S = 300;
const live = { t: [], x: [], y: [], z: [], b: [] };
// Temperature arrives once a second, Mag samples up to fifty times, so it keeps its own
// series rather than being stretched onto the magnetometer's time axis.
const liveTemp = { t: [], temp: [] };
let plots = {};
/** The most recent Temperature Telemetry message with the host time it arrived. */
let lastEnv = null;
let lastEnvFlags = null;
/** The heater's live state, as the device reports it in every reading and config reply. */
let heaterOn = false;
/** When *this app* turned the heater on, for the countdown; null when it did not. */
let heaterStartedAt = null;

// ------------------------------------------------------------------ helpers
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const nn = (v) => (Number.isFinite(v) ? v : null);
const fmt2 = (v) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(2));

/** The heater switches itself off after this long, so the countdown starts here (§4.5). */
export const HEATER_S = 60;

/**
 * How a recording says which firmware made it (story 40), in the Logs list and the viewer.
 * The CSV columns are fixed (story 13), so the version lives on the session rather than in
 * the file. A recording made before this change, one started before the config reply
 * arrived, or an imported CSV has none: absent is unknown, not a version it might not
 * have been (§4.2).
 */
export function fwLabel(fw) { return `firmware ${fw || 'unknown'}`; }

/** Seconds left before the device switches the heater off; 0 once it has, or while it is off. */
export function heaterCountdown(startedAt, nowMs) {
  if (startedAt == null) return 0;
  return Math.max(0, Math.ceil((startedAt + HEATER_S * 1000 - nowMs) / 1000));
}

/**
 * What the Device tab says while the heater is on. `startedAt` is when *this app* turned it
 * on, which is the only time the countdown means anything: the device switches the heater off
 * 60 s after it was turned on and the protocol carries no remaining time (§4.5), so a heater
 * already on when we connected could stop at any moment within the next 60 s. Rather than
 * overstate it by up to a minute, the app says the heater is on and leaves the number out.
 */
export function heaterText(startedAt, nowMs) {
  return startedAt == null
    ? 'Heater on — the device switches it off by itself'
    : `Heater on — the device switches it off in ${heaterCountdown(startedAt, nowMs)} s`;
}

/**
 * The Live tab's Temperature readout, from the most recent Temperature Telemetry message
 * and the host time it arrived — null before the first one.
 *
 * A dash stands for "no value": no reading yet, no SHT31, a failed read, or a reading gone
 * stale, so a dead sensor never leaves an old number on screen. `heater` puts the heater
 * label beside a reading taken with it on.
 *
 * The rule for which of those counts as a value — the 3 s staleness bound and NaN — is the
 * recording rows' rule, mergeEnv in rows.js, so the readout and the CSV cells cannot drift.
 */
export function tempReadout(latest, nowMs) {
  const { temperature, envFlags } = mergeEnv(latest, nowMs);
  return {
    text: Number.isFinite(temperature) ? temperature.toFixed(1) : '—',
    heater: !!(envFlags & P.FLAGS.HEATER_ON),
  };
}

/**
 * The Temperature chart's data for a recording: the host times in seconds and the
 * Temperature of each row, with a blank cell as null so uPlot breaks the line there
 * instead of drawing through the gap.
 */
export function tempSeries(cols) {
  const n = cols.host.length;
  const t = new Float64Array(n);
  const temp = [];
  for (let i = 0; i < n; i++) {
    t[i] = cols.host[i] / 1000;
    temp.push(nn(cols.temp?.[i]));
  }
  return [t, temp];
}

function log(msg) {
  const el = $('eventLog');
  const line = `${new Date().toLocaleTimeString()}  ${msg}\n`;
  el.textContent = (line + el.textContent).split('\n').slice(0, 200).join('\n');
}

let toastTimer;
function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

function setStatus(text, state) {
  const s = $('status');
  s.textContent = text;
  s.dataset.state = state;
}

function setConnectedUI(on) {
  $('btnConnect').textContent = on ? 'Disconnect' : 'Connect';
  $('btnConnect').classList.toggle('primary', !on);
  // The heater toggle stays live whatever the device reports, so a device without an SHT31
  // answers for itself with a rejection rather than the button pretending it worked.
  for (const id of ['selRate', 'btnConfig', 'btnBist', 'btnReset', 'btnHeater']) $(id).disabled = !on;
  $('btnRecord').disabled = !on && !recorder.active;
}

// ------------------------------------------------------------------ plots
function plotOpts({ width, height, series, live: isLive, syncKey, unit = 'µT', digits = 3 }) {
  const axis = { stroke: css('--muted'), grid: { stroke: css('--grid'), width: 1 }, ticks: { stroke: css('--axis'), width: 1 } };
  return {
    width, height,
    cursor: { drag: { x: !isLive, y: false }, sync: syncKey ? { key: syncKey } : undefined },
    scales: {
      x: isLive
        ? { time: true, range: () => { const now = Date.now() / 1000; const w = +$('selWindow').value; return [now - w, now]; } }
        : { time: true },
    },
    axes: [{ ...axis }, { ...axis, label: unit, labelSize: 18, size: 52 }],
    series: [{}, ...series.map(([label, color]) => ({
      label, stroke: css(color), width: 2, points: { show: false }, spanGaps: false,
      value: (u, v) => (v == null ? '—' : v.toFixed(digits)),
    }))],
    legend: { live: true },
  };
}

function makePlot(el, series, height, isLive, syncKey, unit, digits) {
  el.innerHTML = '';
  const w = Math.max(200, el.clientWidth);
  const empty = [[], ...series.map(() => [])];
  const u = new (uPlot())(plotOpts({ width: w, height, series, live: isLive, syncKey, unit, digits }), empty, el);
  new ResizeObserver(() => u.setSize({ width: Math.max(200, el.clientWidth), height })).observe(el);
  return u;
}

const XYZ = [['X', '--s1'], ['Y', '--s2'], ['Z', '--s3']];
const B = [['|B|', '--s4']];
const TEMP = [['Temperature', '--s5']];

function buildLivePlots() {
  plots.xyz = makePlot($('plotXYZ'), XYZ, 220, true);
  plots.b = makePlot($('plotB'), B, 150, true);
  // Its own plot, so Temperature gets its own scale and a change of a tenth of a degree
  // stays visible; the live x range comes from the same window select as the others.
  plots.temp = makePlot($('plotTemp'), TEMP, 130, true, undefined, '°C', 2);
}

let logData = null;
function buildLogPlots() {
  // One sync key, so dragging to zoom or pan on any of the three moves all of them.
  plots.logXyz = makePlot($('plotLogXYZ'), XYZ, 240, false, 'log');
  plots.logB = makePlot($('plotLogB'), B, 160, false, 'log');
  plots.logTemp = makePlot($('plotLogTemp'), TEMP, 130, false, 'log', '°C', 2);
  if (logData) {
    plots.logXyz.setData([logData.t, logData.x, logData.y, logData.z]);
    plots.logB.setData([logData.t, logData.b]);
    plots.logTemp.setData([logData.tempT, logData.temp]);
  }
}

function lowerBound(arr, v) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (arr[m] < v) lo = m + 1; else hi = m; }
  return lo;
}

let drawPending = false;
function scheduleDraw() {
  if (drawPending) return;
  drawPending = true;
  setTimeout(() => {
    drawPending = false;
    if (document.hidden || $('tab-live').hidden) return;
    const from = Date.now() / 1000 - +$('selWindow').value - 1;
    const i0 = lowerBound(live.t, from);
    const t = live.t.slice(i0);
    plots.xyz.setData([t, live.x.slice(i0), live.y.slice(i0), live.z.slice(i0)]);
    plots.b.setData([t, live.b.slice(i0)]);
    const e0 = lowerBound(liveTemp.t, from);
    plots.temp.setData([liveTemp.t.slice(e0), liveTemp.temp.slice(e0)]);
  }, 100);
}

function pushLive(tS, m) {
  const b = Math.hypot(m.x, m.y, m.z);
  live.t.push(tS); live.x.push(nn(m.x)); live.y.push(nn(m.y)); live.z.push(nn(m.z)); live.b.push(nn(b));
  if (live.t.length > 2000 && live.t[1000] < tS - LIVE_MAX_S) {
    for (const k of Object.keys(live)) live[k].splice(0, 1000);
  }
  $('vx').textContent = fmt2(m.x);
  $('vy').textContent = fmt2(m.y);
  $('vz').textContent = fmt2(m.z);
  $('vb').textContent = fmt2(b);
  scheduleDraw();
}

/** One Temperature reading onto the live chart. A reading with no value leaves a gap. */
function pushEnv(tS, m) {
  liveTemp.t.push(tS);
  liveTemp.temp.push(nn(m.temperature));
  if (liveTemp.t.length > 400 && liveTemp.t[200] < tS - LIVE_MAX_S) {
    liveTemp.t.splice(0, 200); liveTemp.temp.splice(0, 200);
  }
  scheduleDraw();
}

/** The Temperature tile, and the heater label beside it. Humidity is never shown. */
function renderTemp() {
  const { text, heater } = tempReadout(lastEnv, Date.now());
  $('vt').textContent = text;
  $('vtHeat').hidden = !heater;
}

// ------------------------------------------------------------------ link handling
let lastFlagLog = 0;
function onPacket(pkt) {
  const m = P.parse(pkt);
  if (!m) return;
  if (m.kind === 'telemetry') {
    const now = Date.now();
    stats.frames++;
    if (lastFc !== null) stats.lost += (m.fc - lastFc - 1 + 65536) % 65536;
    lastFc = m.fc;
    if (m.flags && now - lastFlagLog > 2000) { log(`flags: ${P.flagNames(m.flags).join(', ')}`); lastFlagLog = now; }
    pushLive(now / 1000, m);
    recorder.add(now, m);
    updateStats();
  } else if (m.kind === 'env') {
    const now = Date.now();
    lastEnv = { hostMs: now, m };
    // Every recording row carries the latest Temperature, so the recorder sees these too.
    recorder.add(now, m);
    pushEnv(now / 1000, m);
    renderTemp();
    // HEATER_ON in the readings is the live state: the device may have switched it off itself.
    setHeaterSeen(!!(m.flags & P.FLAGS.HEATER_ON));
    if (m.flags !== lastEnvFlags) {
      const names = P.flagNames(m.flags);
      if (names.length) log(`Temperature flags: ${names.join(', ')}`);
      lastEnvFlags = m.flags;
    }
  } else if (m.kind === 'config') {
    config = m;
    $('selRate').value = String(m.rate);
    if (m.heaterOn !== undefined) setHeaterSeen(m.heaterOn);
    renderConfig();
    log(`config: fw ${m.fw}, REVID 0x${m.revid.toString(16)}, rate ${m.rate} Hz`
      + (m.shtPresent === undefined ? '' : `, SHT31 ${m.shtPresent ? 'present' : 'missing'}`));
  } else {
    log(`${m.name}: ${m.ok ? 'accepted' : 'REJECTED'}${m.payload.length ? ` [${[...m.payload].join(' ')}]` : ''}`);
    if (m.cmd === P.CMD.SET_TELEMETRY_CADENCE_HZ && m.payload.length) {
      $('selRate').value = String(m.payload[0]);
      if (config) { config.rate = m.payload[0]; renderConfig(); }
      if (!m.ok) toast('Rate rejected by device');
    } else if (m.cmd === P.CMD.RUN_BIST) {
      const b = m.payload[0] ?? 0;
      toast(`Self-test: X ${b & 0x10 ? 'ok' : 'FAIL'} · Y ${b & 0x20 ? 'ok' : 'FAIL'} · Z ${b & 0x40 ? 'ok' : 'FAIL'}`);
      if (config) { config.bist = b; renderConfig(); }
    } else if (m.cmd === P.CMD.SET_HEATER) {
      // The payload is the state now in effect, so a rejection says the heater stayed put.
      const on = m.payload[0] === 1;
      // Our own command, accepted: this is the one moment the app knows when the 60 s began.
      if (on && m.ok) heaterStartedAt = Date.now();
      setHeaterSeen(on);
      if (config) { config.heaterOn = on; renderConfig(); }
      if (!m.ok) {
        toast(config?.shtPresent === false
          ? 'Heater failed: no SHT31 fitted'
          : 'Heater command rejected by device');
      }
    } else if (m.cmd === P.CMD.RESET_COUNTERS) {
      toast('Counters reset');
      send(P.returnConfig());
    }
  }
}

function updateStats() {
  $('linkStats').textContent = `frames ${stats.frames} · lost ${stats.lost} · CRC errors ${decoder?.crcErrors ?? 0}`;
}

async function send(bytes) {
  if (!link) return;
  try { await link.write(bytes); } catch (e) { log(`write failed: ${e.message}`); }
}

async function connect(kind) {
  const L = { ble: BleLink, serial: SerialLink, demo: DemoLink }[kind];
  const l = new L();
  setStatus('Connecting…', 'busy');
  try {
    decoder = new Decoder();
    lastFc = null;
    stats.frames = 0; stats.lost = 0;
    lastEnv = null; lastEnvFlags = null; heaterOn = false; heaterStartedAt = null;
    renderTemp(); renderHeater();
    l.ondata = (bytes) => { for (const p of decoder.push(bytes)) onPacket(p); };
    l.onclose = () => { if (link === l) onDisconnected(); };
    await l.connect();
    link = l;
    setStatus(l.name, 'on');
    setConnectedUI(true);
    log(`connected: ${l.name}`);
    acquireWakeLock();
    send(P.returnConfig());
  } catch (e) {
    setStatus('Disconnected', 'off');
    if (e.name !== 'NotFoundError') { toast(`Connect failed: ${e.message}`); log(`connect failed: ${e.message}`); }
  }
}

function onDisconnected() {
  link = null;
  setStatus('Disconnected', 'off');
  setConnectedUI(false);
  // Nothing is reading Temperature any more, and the device will drop the heater by itself.
  lastEnv = null;
  heaterOn = false;
  heaterStartedAt = null;
  renderTemp();
  renderHeater();
  log('disconnected');
  if (recorder.active) toast('Link lost — still recording; reconnect to continue');
  releaseWakeLock();
}

async function disconnect() {
  const l = link;
  link = null;
  await l?.disconnect();
  onDisconnected();
}

// ------------------------------------------------------------------ wake lock
async function acquireWakeLock() {
  try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* not allowed */ }
}
function releaseWakeLock() { wakeLock?.release?.(); wakeLock = null; }
function watchVisibility() {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (link) acquireWakeLock(); // the browser drops the lock whenever the page is hidden
      scheduleDraw();
    } else {
      recorder.flush();
    }
  });
  window.addEventListener('pagehide', () => recorder.flush());
}

// ------------------------------------------------------------------ recording
function durStr(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return (h ? `${h}:` : '') + `${String(m).padStart(h ? 2 : 1, '0')}:${String(r).padStart(2, '0')}`;
}

async function toggleRecord() {
  const btn = $('btnRecord');
  if (!recorder.active) {
    await requestPersistence();
    // `fw` from the config reply, so the file says which firmware made it. `latest` is the
    // reading already on screen, so the recording does not start with blank Temperature.
    const s = await recorder.start({ name: $('inpName').value.trim(), device: link?.name,
      rate: config?.rate, fw: config?.fw, latest: lastEnv });
    btn.textContent = '■ Stop';
    btn.classList.add('on');
    $('inpName').disabled = true;
    $('recInfo').hidden = false;
    recTimer = setInterval(() => {
      const a = recorder.active;
      if (!a) return;
      // The rows not yet flushed, counted at the width the store packs them in.
      const n = a.count + recorder.pending.length / ROW_COLUMNS;
      $('recInfo').textContent = `Recording${a.name ? ` “${a.name}”` : ''} · ${durStr(Date.now() - a.startedAt)} · ${n} samples${link ? '' : ' · link lost'}`;
    }, 500);
    log(`recording started (session ${s.id})`);
  } else {
    clearInterval(recTimer);
    const s = await recorder.stop();
    btn.textContent = '● Record';
    btn.classList.remove('on');
    btn.disabled = !link;
    $('inpName').disabled = false;
    $('inpName').value = '';
    $('recInfo').hidden = true;
    toast(`Saved ${s.count} samples — see Logs`);
    log(`recording stopped: ${s.count} samples`);
  }
}

// ------------------------------------------------------------------ logs
function fileName(s) {
  const d = new Date(s.startedAt);
  const p = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  const name = (s.name || '').replace(/[^\w-]+/g, '_').replace(/^_|_$/g, '');
  return `rm3100_${stamp}${name ? `_${name}` : ''}.csv`;
}

async function csvFile(s) {
  const cols = await loadSession(s.id);
  return new File([toCSV(cols)], fileName(s), { type: 'text/csv' });
}

function download(file) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file);
  a.download = file.name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

async function share(s) {
  const file = await csvFile(s);
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: file.name }); }
    catch (e) { if (e.name !== 'AbortError') toast(`Share failed: ${e.message}`); }
  } else {
    download(file);
    toast('Sharing not supported here — downloaded instead');
  }
}

// `fw` is the firmware version the recording was made with, undefined for an imported CSV.
function showLog(title, cols, fw) {
  const n = cols.host.length;
  const t = new Float64Array(n), x = [], y = [], z = [], b = [];
  let lost = 0, bmin = Infinity, bmax = -Infinity, bsum = 0, bn = 0;
  for (let i = 0; i < n; i++) {
    t[i] = cols.host[i] / 1000;
    x.push(nn(cols.x[i])); y.push(nn(cols.y[i])); z.push(nn(cols.z[i]));
    const bb = Math.hypot(cols.x[i], cols.y[i], cols.z[i]);
    b.push(nn(bb));
    if (Number.isFinite(bb)) { bmin = Math.min(bmin, bb); bmax = Math.max(bmax, bb); bsum += bb; bn++; }
    if (i && Number.isFinite(cols.fc[i]) && Number.isFinite(cols.fc[i - 1])) {
      const gap = (cols.fc[i] - cols.fc[i - 1] - 1 + 65536) % 65536;
      if (gap < 60000) lost += gap; // ignore device reboots (frame_count reset)
    }
  }
  const [tempT, temp] = tempSeries(cols);
  logData = { t, x, y, z, b, tempT, temp };
  // A recording made before Temperature existed has nothing to draw, so the chart stays away.
  $('logTemp').hidden = !temp.some((v) => v !== null);
  $('viewer').hidden = false;
  $('viewerTitle').textContent = title;
  const dur = n ? cols.host[n - 1] - cols.host[0] : 0;
  $('viewerStats').textContent = (n
    ? `${n} samples · ${durStr(dur)} · lost ${lost} · |B| mean ${(bsum / bn).toFixed(2)}, min ${bmin.toFixed(2)}, max ${bmax.toFixed(2)} µT`
    : 'No samples') + ` · ${fwLabel(fw)}`;
  buildLogPlots();
  $('viewer').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

async function renderSessions() {
  const list = $('sessionList');
  const sessions = await listSessions();
  list.innerHTML = '';
  if (!sessions.length) list.innerHTML = '<li class="muted">No recordings yet. Press Record on the Live tab.</li>';
  for (const s of sessions) {
    const li = document.createElement('li');
    const isLive = recorder.active?.id === s.id;
    const dur = s.endedAt ? s.endedAt - s.startedAt : 0;
    li.innerHTML = `
      <div class="title"></div>
      <div class="meta">${new Date(s.startedAt).toLocaleString()} · ${durStr(dur)} · ${s.count} samples${s.rate ? ` · ${s.rate} Hz` : ''} · ${fwLabel(s.fw)}${isLive ? ' · <span class="live">recording</span>' : ''}</div>
      <div class="acts">
        <button data-a="view">View</button>
        <button data-a="share">Share CSV</button>
        <button data-a="dl">Download</button>
        <button data-a="del"${isLive ? ' disabled' : ''}>Delete</button>
      </div>`;
    li.querySelector('.title').textContent = s.name || fileName(s).replace(/\.csv$/, '');
    li.querySelector('.acts').addEventListener('click', async (e) => {
      const a = e.target.dataset?.a;
      if (!a) return;
      if (a === 'view') showLog(s.name || fileName(s), await loadSession(s.id), s.fw);
      if (a === 'share') share(s);
      if (a === 'dl') download(await csvFile(s));
      if (a === 'del' && confirm(`Delete “${s.name || fileName(s)}”? This cannot be undone.`)) {
        await deleteSession(s.id);
        renderSessions();
      }
    });
    list.appendChild(li);
  }
  const est = await navigator.storage?.estimate?.();
  if (est) $('storageInfo').textContent = `Browser storage used: ${(est.usage / 1e6).toFixed(1)} MB of ${(est.quota / 1e6).toFixed(0)} MB available`;
}

// ------------------------------------------------------------------ device tab
function renderConfig() {
  const c = config;
  const ok = (bit) => (c.bist & bit ? 'ok' : 'FAIL');
  // A 1.0 device leaves the SHT31 fields out of its reply. Absent is not "no SHT31"
  // and an absent serial is not serial 0 (§4.2), so say nothing was reported.
  const rows = [
    ['Link', link?.name ?? '—'],
    ['Firmware', `${c.fw} (${c.fwDate})`],
    ['REVID', c.revid ? `0x${c.revid.toString(16).toUpperCase()}` : 'no sensor'],
    ['Self-test', `X ${ok(0x10)} · Y ${ok(0x20)} · Z ${ok(0x40)}`],
    ['Cycle count', `${c.cycleCount} (gain ${c.gain} LSB/µT)`],
    ['Rate', c.rate ? `${c.rate} Hz` : 'paused'],
    ['I2C errors (RM3100)', c.i2cErrors],
    ['SHT31', c.shtPresent === undefined ? 'not reported' : (c.shtPresent ? 'present' : 'missing')],
    ['SHT31 serial', c.shtSerial === undefined ? 'not reported'
      : (c.shtPresent ? `0x${c.shtSerial.toString(16).toUpperCase().padStart(8, '0')}` : '—')],
    ['SHT31 errors', c.shtErrors === undefined ? 'not reported' : c.shtErrors],
    ['Uptime', durStr(c.uptimeMs)],
  ];
  $('devInfo').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

/**
 * Remember whether the heater is on, as the device reports it: the device is the authority
 * on when it stops (§4.5) and says so in every reading's HEATER_ON flag. The countdown is a
 * separate matter — it is the app's own estimate, so `heaterStartedAt` is set only where this
 * app turned the heater on and is cleared whenever the device says the heater is off.
 */
function setHeaterSeen(on) {
  heaterOn = !!on;
  if (!heaterOn) heaterStartedAt = null;
  renderHeater();
}

function renderHeater() {
  const btn = $('btnHeater');
  btn.textContent = heaterOn ? 'Heater off' : 'Heater on';
  btn.classList.toggle('on', heaterOn);
  $('heaterInfo').hidden = !heaterOn;
  if (heaterOn) $('heaterInfo').textContent = heaterText(heaterStartedAt, Date.now());
}

// ------------------------------------------------------------------ wiring
function initUI() {
  watchVisibility();
  const menu = $('connectMenu');
  menu.querySelector('[data-link="ble"]').disabled = !BleLink.supported();
  menu.querySelector('[data-link="serial"]').disabled = !SerialLink.supported();

  $('btnConnect').addEventListener('click', (e) => {
    e.stopPropagation();
    if (link) { disconnect(); return; }
    menu.hidden = !menu.hidden;
  });
  menu.addEventListener('click', (e) => {
    const k = e.target.dataset?.link;
    if (!k) return;
    menu.hidden = true;
    connect(k);
  });
  document.addEventListener('click', () => { menu.hidden = true; });

  $('selRate').addEventListener('change', (e) => send(P.setRate(+e.target.value)));
  $('selWindow').addEventListener('change', () => { try { localStorage.setItem('window', $('selWindow').value); } catch { /* ignore */ } scheduleDraw(); });
  try { const w = localStorage.getItem('window'); if (w) $('selWindow').value = w; } catch { /* ignore */ }

  $('btnRecord').addEventListener('click', toggleRecord);
  $('btnConfig').addEventListener('click', () => send(P.returnConfig()));
  $('btnBist').addEventListener('click', () => send(P.runBist()));
  $('btnReset').addEventListener('click', () => send(P.resetCounters()));
  $('btnHeater').addEventListener('click', () => send(P.setHeater(!heaterOn)));
  $('btnRefreshLogs').addEventListener('click', renderSessions);
  $('inpCsv').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try { showLog(f.name, fromCSV(await f.text())); } catch (err) { toast(err.message); }
    e.target.value = '';
  });

  for (const b of document.querySelectorAll('.tabs button')) {
    b.addEventListener('click', () => {
      for (const o of document.querySelectorAll('.tabs button')) o.setAttribute('aria-selected', String(o === b));
      for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${b.dataset.tab}`;
      if (b.dataset.tab === 'logs') renderSessions();
      if (b.dataset.tab === 'live') scheduleDraw();
    });
  }

  // Rebuild plots with the right palette when the system theme flips.
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    buildLivePlots();
    if (!$('viewer').hidden) buildLogPlots();
    scheduleDraw();
  });

  if (!BleLink.supported()) log('Web Bluetooth not available in this browser — use Chrome on Android or desktop.');
  setInterval(() => {
    if (document.hidden) return;
    scheduleDraw(); // keep the time axis scrolling
    renderTemp(); // and the readout honest once the readings stop arriving
    if (heaterOn) renderHeater(); // the countdown, while the app is the one running it
  }, 500);
}

// Guarded so the pure parts above can be imported and tested outside a browser.
if (typeof document !== 'undefined') {
  initUI();
  buildLivePlots();
  setConnectedUI(false);

  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
