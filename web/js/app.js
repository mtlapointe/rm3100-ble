// RM3100 web app: connect, live plot, rate control, recording, logs.
import { Decoder } from './frame.js';
import * as P from './protocol.js';
import { BleLink, SerialLink, DemoLink } from './transport.js';
import { Recorder, listSessions, loadSession, deleteSession, toCSV, fromCSV, requestPersistence } from './store.js';

const $ = (id) => document.getElementById(id);
const uPlot = window.uPlot;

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
let plots = {};

// ------------------------------------------------------------------ helpers
const css = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
const nn = (v) => (Number.isFinite(v) ? v : null);
const fmt2 = (v) => (v == null || !Number.isFinite(v) ? '—' : v.toFixed(2));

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
  for (const id of ['selRate', 'btnConfig', 'btnBist', 'btnReset']) $(id).disabled = !on;
  $('btnRecord').disabled = !on && !recorder.active;
}

// ------------------------------------------------------------------ plots
function plotOpts({ width, height, series, live: isLive, syncKey }) {
  const axis = { stroke: css('--muted'), grid: { stroke: css('--grid'), width: 1 }, ticks: { stroke: css('--axis'), width: 1 } };
  return {
    width, height,
    cursor: { drag: { x: !isLive, y: false }, sync: syncKey ? { key: syncKey } : undefined },
    scales: {
      x: isLive
        ? { time: true, range: () => { const now = Date.now() / 1000; const w = +$('selWindow').value; return [now - w, now]; } }
        : { time: true },
    },
    axes: [{ ...axis }, { ...axis, label: 'µT', labelSize: 18, size: 52 }],
    series: [{}, ...series.map(([label, color]) => ({
      label, stroke: css(color), width: 2, points: { show: false }, spanGaps: false,
      value: (u, v) => (v == null ? '—' : v.toFixed(3)),
    }))],
    legend: { live: true },
  };
}

function makePlot(el, series, height, isLive, syncKey) {
  el.innerHTML = '';
  const w = Math.max(200, el.clientWidth);
  const empty = [[], ...series.map(() => [])];
  const u = new uPlot(plotOpts({ width: w, height, series, live: isLive, syncKey }), empty, el);
  new ResizeObserver(() => u.setSize({ width: Math.max(200, el.clientWidth), height })).observe(el);
  return u;
}

const XYZ = [['X', '--s1'], ['Y', '--s2'], ['Z', '--s3']];
const B = [['|B|', '--s4']];

function buildLivePlots() {
  plots.xyz = makePlot($('plotXYZ'), XYZ, 220, true);
  plots.b = makePlot($('plotB'), B, 150, true);
}

let logData = null;
function buildLogPlots() {
  plots.logXyz = makePlot($('plotLogXYZ'), XYZ, 240, false, 'log');
  plots.logB = makePlot($('plotLogB'), B, 160, false, 'log');
  if (logData) {
    plots.logXyz.setData([logData.t, logData.x, logData.y, logData.z]);
    plots.logB.setData([logData.t, logData.b]);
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
    const i0 = lowerBound(live.t, Date.now() / 1000 - +$('selWindow').value - 1);
    const t = live.t.slice(i0);
    plots.xyz.setData([t, live.x.slice(i0), live.y.slice(i0), live.z.slice(i0)]);
    plots.b.setData([t, live.b.slice(i0)]);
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
  } else if (m.kind === 'config') {
    config = m;
    $('selRate').value = String(m.rate);
    renderConfig();
    log(`config: fw ${m.fw}, REVID 0x${m.revid.toString(16)}, rate ${m.rate} Hz`);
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
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    if (link) acquireWakeLock(); // the browser drops the lock whenever the page is hidden
    scheduleDraw();
  } else {
    recorder.flush();
  }
});
window.addEventListener('pagehide', () => recorder.flush());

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
    const s = await recorder.start({ name: $('inpName').value.trim(), device: link?.name, rate: config?.rate });
    btn.textContent = '■ Stop';
    btn.classList.add('on');
    $('inpName').disabled = true;
    $('recInfo').hidden = false;
    recTimer = setInterval(() => {
      const a = recorder.active;
      if (!a) return;
      const n = a.count + recorder.pending.length / 7;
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

function showLog(title, cols) {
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
  logData = { t, x, y, z, b };
  $('viewer').hidden = false;
  $('viewerTitle').textContent = title;
  const dur = n ? cols.host[n - 1] - cols.host[0] : 0;
  $('viewerStats').textContent = n
    ? `${n} samples · ${durStr(dur)} · lost ${lost} · |B| mean ${(bsum / bn).toFixed(2)}, min ${bmin.toFixed(2)}, max ${bmax.toFixed(2)} µT`
    : 'No samples';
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
      <div class="meta">${new Date(s.startedAt).toLocaleString()} · ${durStr(dur)} · ${s.count} samples${s.rate ? ` · ${s.rate} Hz` : ''}${isLive ? ' · <span class="live">recording</span>' : ''}</div>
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
      if (a === 'view') showLog(s.name || fileName(s), await loadSession(s.id));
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
  const rows = [
    ['Link', link?.name ?? '—'],
    ['Firmware', `${c.fw} (${c.fwDate})`],
    ['REVID', c.revid ? `0x${c.revid.toString(16).toUpperCase()}` : 'no sensor'],
    ['Self-test', `X ${ok(0x10)} · Y ${ok(0x20)} · Z ${ok(0x40)}`],
    ['Cycle count', `${c.cycleCount} (gain ${c.gain} LSB/µT)`],
    ['Rate', c.rate ? `${c.rate} Hz` : 'paused'],
    ['I2C errors', c.i2cErrors],
    ['Uptime', durStr(c.uptimeMs)],
  ];
  $('devInfo').innerHTML = rows.map(([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('');
}

// ------------------------------------------------------------------ wiring
function initUI() {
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
  setInterval(() => { if (!document.hidden) scheduleDraw(); }, 500); // keep the time axis scrolling
}

initUI();
buildLivePlots();
setConnectedUI(false);

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
