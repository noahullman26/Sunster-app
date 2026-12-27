// Heater app: Web Bluetooth link, UI and fuel estimate.
// Talks only status, power, level and target temperature. It never writes the
// heater's settings and has no way to override its safety shutdowns or the CO
// remote; those live in the heater's own controller.
import * as P from './protocol.js?v=21';
import * as F from './fuel.js?v=21';

const $ = id => document.getElementById(id);
const LS = {
  get(k, d) { try { const v = localStorage.getItem('sunster.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('sunster.' + k, JSON.stringify(v)); } catch { /* ignore */ } },
};

// ---------- state ----------
const prefs = Object.assign({ mac: '', pin: 1234, mode: 'level', level: 5, tempC: 20, tempF: 68, wake: false, outsideOn: false, unit: 'F' }, LS.get('prefs', {}));
// Version 1 stored the heater's Celsius target as Fahrenheit. Drop anything it saved.
if (LS.get('schema', 1) < 3) { prefs.tempC = 20; prefs.tempF = 68; LS.set('prefs', prefs); LS.set('schema', 3); }
let fuel = F.load();
const link = {
  device: null, ch: null, wch: null, status: 'off', // off | connecting | on | locked
  proto: 'unknown', authed: false, handshakeAt: 0,
  lastRx: 0, lastStatusAt: 0, buf: new Uint8Array(0), bufAt: 0,
  retry: 0, retryTimer: null, pollTimer: null, wantConnected: false,
  queue: Promise.resolve(), probeFlip: false,
};
let st = null; // last decoded status
let lastFrame = null; // last decrypted frame bytes (for the gear finder)
let trend = LS.get('trend', []); // [{t, c: case C, v: volts, r: running}] last 6 h, one point per 30 s
let outside = LS.get('outside', null); // {c, at}
let lowAlerted = LS.get('lowAlerted', false);
// Home-screen shortcuts open the app with ?action=refill or ?action=off.
let pendingAction = new URLSearchParams(location.search || '').get('action');

const APP_VERSION = 21;
// ---------- log ----------
const logLines = [];
function log(msg) {
  const t = new Date().toLocaleTimeString();
  logLines.push(`${t} ${msg}`);
  if (logLines.length > 300) logLines.shift();
  $('log').textContent = logLines.slice(-80).join('\n');
}

// ---------- connection ----------
function setPill(s, text) { $('pill').dataset.s = s; $('pillText').textContent = text; }

async function pick() {
  if (!navigator.bluetooth) return;
  try {
    const dev = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: P.SERVICE_UUIDS });
    useDevice(dev); link.remembered = false;
    LS.set('deviceName', dev.name || ''); LS.set('deviceId', dev.id || '');
    const m = P.normalizeMac((dev.name || '').match(/[0-9a-f]{2}([:-]?[0-9a-f]{2}){5}/i)?.[0]);
    if (m && !prefs.mac) { prefs.mac = m; LS.set('prefs', prefs); fillSettings(); }
    link.wantConnected = true;
    open();
  } catch (e) { log('Picker closed: ' + e.message); }
}

function useDevice(dev) {
  if (link.device === dev) return;
  link.device = dev;
  dev.addEventListener('gattserverdisconnected', onDrop);
}

async function open() {
  const dev = link.device;
  if (!dev || link.status === 'connecting') return;
  clearTimeout(link.retryTimer);
  link.status = 'connecting'; render();
  setPill('busy', link.retry ? `Reconnecting (try ${link.retry + 1})` : 'Connecting');
  try {
    // A heater remembered from a previous visit must be heard advertising
    // before Chrome will connect ("no longer in range" otherwise).
    if (link.remembered && !dev.watchAdvertisements) throw new Error('Chrome needs a tap on Connect to reach the heater');
    if (link.remembered && dev.watchAdvertisements && !dev.gatt.connected) {
      setPill('busy', 'Listening for the heater');
      await withTimeout(new Promise((res, rej) => {
        const ac = new AbortController();
        dev.addEventListener('advertisementreceived', () => { ac.abort(); res(); }, { once: true });
        dev.watchAdvertisements({ signal: ac.signal }).catch(rej);
      }), 10000, 'listening for the heater');
    }
    const server = await withTimeout(dev.gatt.connect(), 12000, 'connect');
    let ch = null, wch = null;
    for (const svcId of P.SERVICE_UUIDS) {
      let svc; try { svc = await server.getPrimaryService(svcId); } catch { continue; }
      const chars = [];
      for (const cid of P.CHAR_CANDIDATES[svcId]) { try { chars.push(await svc.getCharacteristic(cid)); } catch { /* not there */ } }
      ch = chars.find(c => c.properties.notify || c.properties.indicate);
      wch = chars.find(c => c.properties.write || c.properties.writeWithoutResponse);
      if (ch && wch) { log(`Using service ${svcId.slice(4, 8)}`); break; }
    }
    if (!ch || !wch) throw new Error('No heater service found on this device');
    link.ch = ch; link.wch = wch;
    ch.addEventListener('characteristicvaluechanged', onNotify);
    await ch.startNotifications();
    link.status = 'on'; link.retry = 0; link.authed = false; link.lastRx = Date.now(); link.lastStatusAt = 0; link.everConnected = true;
    log('Connected to ' + (dev.name || 'heater'));
    setPill('busy', 'Waking heater');
    await sleep(300);
    await send(P.AA.status(pin()), 'wake'); // same opening ping the Home Assistant integration uses
    const mac = P.normalizeMac(prefs.mac);
    if (link.proto === 'v21' && mac) { link.handshakeAt = Date.now(); await send(P.xorV21(P.V21.handshake(pin()), mac), 'PIN handshake'); }
    startPolling();
  } catch (e) {
    log('Connect failed: ' + e.message);
    link.lastError = e.message;
    link.status = 'off';
    link.ch = null; link.wch = null;
    stopPolling();
    scheduleRetry();
    try { if (dev.gatt.connected) dev.gatt.disconnect(); } catch { /* ignore */ }
  }
  render();
}

function onDrop() {
  if (link.status === 'connecting') return; // the connect attempt handles its own failure
  log('Bluetooth link dropped');
  stopPolling();
  F.markDisconnected(fuel); F.save(fuel);
  link.status = 'off'; link.authed = false; link.ch = null; link.wch = null;
  render();
  scheduleRetry();
}

function scheduleRetry() {
  if (!link.wantConnected || !link.device) { setPill('off', 'Not connected'); return; }
  // After several failed tries, stop and let a tap on Connect pick the heater
  // fresh. Chrome sometimes can't reopen a remembered device it hasn't just seen.
  if ((link.remembered && !link.everConnected) || (link.retry >= 5 && !link.everConnected)) {
    link.remembered = false;
    link.wantConnected = false; link.retry = 0;
    setPill('bad', "Can't reach the heater");
    $('stateLine').textContent = 'Tap Connect and pick the heater. ' + (link.lastError ? `(${link.lastError})` : '');
    render(); return;
  }
  const delays = [1, 2, 4, 8, 15, 30];
  const d = delays[Math.min(link.retry, delays.length - 1)];
  link.retry++;
  setPill('bad', `Lost link, retrying in ${d}s`);
  clearTimeout(link.retryTimer);
  link.retryTimer = setTimeout(open, d * 1000);
}

function close() {
  link.wantConnected = false;
  clearTimeout(link.retryTimer);
  stopPolling();
  try { link.device?.gatt.disconnect(); } catch { /* ignore */ }
  link.status = 'off'; setPill('off', 'Not connected'); render();
}

function startPolling() {
  stopPolling();
  link.pollTimer = setInterval(tick, 3000);
  tick();
}
function stopPolling() { clearInterval(link.pollTimer); link.pollTimer = null; }

function tick() {
  if (link.status !== 'on') return;
  const now = Date.now();
  // Watchdog: a link that is "connected" but silent is the classic flaky
  // Bluetooth state. Drop it and reconnect instead of waiting forever.
  if (now - link.lastRx > 25000) {
    log('No reply for 25 s, restarting the link');
    try { link.device.gatt.disconnect(); } catch { /* ignore */ }
    return;
  }
  send(statusFrame(), 'status');
  updateAge();
}

function statusFrame() {
  const mac = P.normalizeMac(prefs.mac);
  if (link.proto === 'aa') return P.AA.status(pin());
  if (link.proto === 'v21' || link.proto === 'cbff') return enc(P.V21.status(), mac);
  // Not identified yet: alternate the two families' status requests.
  link.probeFlip = !link.probeFlip;
  return link.probeFlip ? P.AA.status(pin()) : enc(P.V21.status(), mac);
}
const enc = (b, mac) => (mac ? P.xorV21(b, mac) : b);
const pin = () => Math.max(0, Math.min(9999, parseInt(prefs.pin, 10) || 1234));

// Writes are serialized: Chrome rejects a second GATT write while one is in flight.
function send(bytes, what) {
  const job = async () => {
    const w = link.wch;
    if (!w || link.status !== 'on') return false;
    const p = w.properties.writeWithoutResponse && w.writeValueWithoutResponse
      ? w.writeValueWithoutResponse(bytes) : w.writeValueWithResponse(bytes);
    await withTimeout(p, 3000, 'write');
    if (what !== 'status') log(`Sent ${what}`);
    return true;
  };
  const run = link.queue.then(job, job).catch(e => { log(`Write ${what} failed: ${e.message}`); return false; });
  link.queue = run;
  return run;
}

// ---------- incoming ----------
function onNotify(ev) {
  const v = ev.target.value;
  const chunk = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
  link.lastRx = Date.now();
  const mac = P.normalizeMac(prefs.mac);
  let r = P.classify(chunk, mac);
  if (r.kind === 'unknown') {
    // Long frames can arrive in pieces. Join pieces that come close together.
    if (Date.now() - link.bufAt > 400) link.buf = new Uint8Array(0);
    const b = new Uint8Array(link.buf.length + chunk.length); b.set(link.buf); b.set(chunk, link.buf.length);
    link.buf = b; link.bufAt = Date.now();
    r = P.classify(b, mac);
    if (r.kind !== 'unknown') { link.buf = new Uint8Array(0); return handle(r, b); }
    {
      if (b.length > 160) link.buf = new Uint8Array(0);
      if (b.length >= 46 && !mac) needMac(true);
      $('raw').textContent = 'Not decoded yet: ' + P.hex(b);
      return;
    }
  }
  link.buf = new Uint8Array(0);
  handle(r, chunk);
}

function handle(r, rawBytes) {
  const mac = P.normalizeMac(prefs.mac);
  if (r.kind === 'locked') {
    if (link.proto !== 'v21') log('Heater uses Sunster V2.1 (locked until PIN handshake)');
    link.proto = 'v21';
    if (!mac) { needMac(true); setPill('bad', 'Needs heater address'); link.status = 'on'; return; }
    if (!link.authed && Date.now() - link.handshakeAt > 4000) {
      link.handshakeAt = Date.now();
      send(P.xorV21(P.V21.handshake(pin()), mac), 'PIN handshake');
    }
    return;
  }
  if (r.kind === 'handshake') {
    link.authed = r.ok;
    log(r.ok ? 'PIN accepted' : 'PIN rejected by heater');
    if (!r.ok) setPill('bad', 'PIN rejected, check Settings');
    else send(statusFrame(), 'status');
    return;
  }
  if (r.kind === 'ack') return;
  if (r.kind !== 'status') return;
  needMac(false);
  if (r.aa) link.proto = 'aa';
  else if (link.proto !== 'v21') link.proto = r.encrypted ? 'v21' : 'cbff';
  const shown = r.aa && rawBytes.length >= 48 ? P.xorAA(rawBytes) : r.encrypted && mac ? P.xorV21(rawBytes, mac) : rawBytes;
  $('raw').textContent = `${r.status.protocol}\n` + P.hex(shown);
  lastFrame = Array.from(shown);
  onStatus(r.status);
}

function onStatus(s) {
  const first = !st;
  st = s;
  link.lastStatusAt = Date.now();
  setPill('on', 'Connected');
  // Remember what the heater itself last ran with (used for power on).
  if (s.running && s.rawMode >= 1 && s.rawMode <= 4 && s.param) LS.set('lastRun', { mode: s.rawMode, param: s.param });
  if (s.mode === 'temperature' && s.target) LS.set('lastTarget', s.target);
  const now = Date.now();
  if (!trend.length || now - trend[trend.length - 1].t >= 30000) {
    trend.push({ t: now, c: s.caseTemp, rm: s.cabin, v: s.volts, r: s.running ? 1 : 0, p: s.runStep });
    trend = trend.filter(x => now - x.t < 6 * 3.6e6);
    LS.set('trend', trend);
  }
  trackAutoCycles(s);
  F.observe(fuel, s, Date.now(), outsideC());
  F.save(fuel);
  if (first) log(`First status: ${s.protocol}, ${s.running ? 'running' : 'off'}, ${s.volts} V`);
  const ready = !(link.proto === 'v21' && !link.authed);
  if (pendingAction === 'off' && ready) {
    pendingAction = null;
    if (s.running) { log('Shortcut: turning heater off'); powerToggle(); } else log('Shortcut: heater already off');
  }
  render();
}

function needMac(show) { $('needMac').hidden = !show; if (show) $('settings').open = true; }

// ---------- commands ----------
let pending = false;
async function cmd(fn, label) {
  if (link.status !== 'on' || pending) return;
  pending = true; render();
  try {
    const bytes = await fn();
    if (bytes) await send(bytes, label);
    await sleep(700);
    await send(statusFrame(), 'status');
  } finally { pending = false; render(); }
}

// Commands. Rules, so the app never sends a value you didn't choose:
//  - Nothing is sent unless "Allow control" is on in Settings.
//  - Nothing is sent on connect, reconnect or page load; only status reads.
//  - Every value sent comes from the heater's own latest reading, or from that
//    reading plus your taps. Nothing saved on the phone is ever sent.
function lastRun() { return LS.get('lastRun', null); } // {mode, param} the heater last reported while running
function controlOk() { return !!prefs.control && link.status === 'on' && st && Date.now() - link.lastStatusAt < 15000 && !(link.proto === 'v21' && !link.authed); }

function powerToggle() {
  if (!controlOk()) return;
  const mac = P.normalizeMac(prefs.mac);
  const on = !st.running;
  if (on && st.fault && /CO/.test(st.fault.title)) return; // never restart from the app after a CO shutdown
  if (link.proto === 'aa') return cmd(() => P.AA.power(on, pin()), on ? 'power on' : 'power off');
  let m, p;
  if (on) { const r = lastRun(); [m, p] = r ? [r.mode, r.param] : [1, 5]; }
  else { [m, p] = st.rawMode >= 1 && st.rawMode <= 4 ? [st.rawMode, st.param] : (lastRun() ? [lastRun().mode, lastRun().param] : [1, 5]); }
  cmd(() => enc(on ? P.V21.powerOn(m, p) : P.V21.powerOff(m, p), mac), `${on ? 'power on' : 'power off'} (mode ${m}, value ${p})`);
}

// A pending edit starts from the heater's reading and moves with your taps.
let edit = null, applyTimer = null, userEditAt = 0;
function canEdit() { return controlOk() && st.running && (st.mode === 'level' || st.mode === 'temperature'); }
function step(d) {
  if (!canEdit()) return;
  if (!edit) edit = st.mode === 'level' ? { kind: 'level', raw: st.level } : { kind: 'temp', raw: st.target, f: st.targetF };
  if (edit.kind === 'level') edit.raw = clamp(edit.raw + d, 1, 10);
  else edit.raw = edit.f ? clamp(edit.raw + d, 46, 97) : clamp(edit.raw + d, 8, 36);
  userEditAt = Date.now(); render();
  clearTimeout(applyTimer); applyTimer = setTimeout(applyEdit, 900); // let taps settle
}
function applyEdit() {
  const e = edit; edit = null;
  if (!e || !canEdit()) { render(); return; }
  const mac = P.normalizeMac(prefs.mac);
  if (link.proto === 'aa') return cmd(() => P.AA.value(e.raw, pin()), `${e.kind} ${e.raw}`);
  if (e.kind === 'level') cmd(() => enc(P.V21.setLevel(e.raw), mac), 'level ' + e.raw);
  else cmd(() => enc(P.V21.setTemp(e.raw), mac), `target ${e.raw}${e.f ? 'F' : 'C'}`);
}
// Switching mode while running uses the heater's own last values for the new mode.
function setMode(m) {
  if (!canEdit() || (m === 'level') === (st.mode === 'level')) return;
  const mac = P.normalizeMac(prefs.mac);
  if (m === 'level') {
    const lvl = st.level || 5;
    if (link.proto === 'aa') return cmd(async () => { await send(P.AA.mode(1, pin()), 'mode'); return P.AA.value(lvl, pin()); }, 'level ' + lvl);
    return cmd(() => enc(P.V21.setLevel(lvl), mac), 'level ' + lvl);
  }
  const t = LS.get('lastTarget', null); // raw target the heater last reported
  if (t == null) { log('Set a temperature on the heater once first; then the app can switch to it'); return; }
  if (link.proto === 'aa') return cmd(async () => { await send(P.AA.mode(2, pin()), 'mode'); return P.AA.value(t, pin()); }, 'target ' + t);
  cmd(() => enc(P.V21.setTemp(t), mac), 'target ' + t);
}

// ---------- outside temperature (optional) ----------
function outsideC() { return outside && Date.now() - outside.at < 3 * 3.6e6 ? outside.c : null; }
async function refreshOutside(ask) {
  if (!prefs.outsideOn || !navigator.geolocation || !navigator.onLine) return;
  if (outside && Date.now() - outside.at < 30 * 60e3 && !ask) return;
  navigator.geolocation.getCurrentPosition(async pos => {
    // Rounded to about 10 km before it leaves the phone.
    const lat = pos.coords.latitude.toFixed(1), lon = pos.coords.longitude.toFixed(1);
    try {
      const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m`);
      const j = await r.json();
      const c = j?.current?.temperature_2m;
      if (typeof c === 'number') { outside = { c, at: Date.now() }; LS.set('outside', outside); log(`Outside ${c} C (Open-Meteo)`); render(); }
    } catch (e) { log('Weather lookup failed: ' + e.message); }
  }, e => log('Location not available: ' + e.message), { maximumAge: 3.6e6, timeout: 15000 });
}

// ---------- gear finder ----------
// Read-only. You type the level the panel shows on En04; the app saves the frame it
// received at that moment. Bytes whose value tracks your levels across snapshots
// are candidates for the live gear. Nothing is sent to the heater.
function gearSnaps() { return LS.get('gearSnaps', []); }
function gearCandidates(snaps) {
  const lv = [...new Set(snaps.map(x => x.level))];
  if (lv.length < 2) return null;
  const n = Math.min(...snaps.map(x => x.bytes.length)), out = [];
  for (let i = 0; i < n; i++) {
    const pairs = snaps.map(x => [x.level, x.bytes[i]]);
    // Same level must give the same byte, different levels different bytes, in the same order.
    const ok = pairs.every(([a, b]) => pairs.every(([c, d]) => (a === c) === (b === d) && (a < c ? b < d : true)));
    if (ok) out.push({ i, exact: pairs.every(([a, b]) => a === b) });
  }
  return out;
}
function renderGear() {
  const snaps = gearSnaps(), el = $('gearOut'); if (!el) return;
  const c = gearCandidates(snaps);
  const list = snaps.map(x => `level ${x.level} at ${new Date(x.t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`).join(', ');
  el.textContent = !snaps.length ? 'No snapshots yet.'
    : `${snaps.length} saved (${list}). `
      + (c == null ? 'Need a second, different level to compare.'
        : !c.length ? 'No byte tracks the level in these snapshots, so the gear may not be sent over Bluetooth.'
        : 'Bytes that track the level: ' + c.map(x => `byte ${x.i}${x.exact ? ' (equals the level)' : ''}`).join(', ') + '. More snapshots at other levels narrow this down.');
}

// ---------- rendering ----------
const altFt = s => s.altitude == null ? '--' : `${Math.round(s.altFeet ? s.altitude : s.altitude * 3.281)} ft`;
// Display unit: your choice in Settings, or the heater's own display setting.
const dispF = () => (prefs.unit === 'F' ? true : prefs.unit === 'C' ? false : st?.heaterF ?? true);
const fmtC = (c, dec = 0) => (c == null || Number.isNaN(c) ? '--' : `${(dispF() ? c * 9 / 5 + 32 : c).toFixed(dec)}°${dispF() ? 'F' : 'C'}`);
const clamp = (v, a, z) => Math.max(a, Math.min(z, v));

function render() {
  const connected = link.status === 'on';
  $('connect').hidden = connected || link.status === 'connecting';
  $('disconnect').hidden = !link.wantConnected;
  const s = st;
  const fresh = s && Date.now() - link.lastStatusAt < 15000;
  $('cabin').textContent = s ? fmtC(s.cabin) : '--';
  $('cabin').style.opacity = s && !fresh ? '0.45' : '';
  const asOf = t => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  let line = !s ? (connected ? 'Waiting for the heater' : 'Tap Connect to find the heater')
    : s.running ? `Running · ${s.mode === 'temperature' ? `target ${fmtC(s.targetC)}${s.level ? `, gear ${s.level}` : ''}` : s.mode === 'max' ? 'max heat' : s.mode === 'ventilation' ? `fan only, ${s.level}` : `level ${s.level}`}`
      : 'Off';
  if (s && s.running && s.phase === 'Standby') line = s.autoStartStop ? 'Off, waiting (auto start/stop) · restarts when the room cools' : 'On, standing by';
  else if (s && s.running && s.phase === 'Cooling down') line = 'Cooling down (not burning)';
  else if (s && s.phase && s.phase !== 'Running') line = `${s.phase} · ` + line;
  if (s && !fresh) line += ` · last reading ${asOf(link.lastStatusAt)} (${ago(link.lastStatusAt)})`;
  $('stateLine').textContent = line;

  const p = $('power');
  p.dataset.on = s && s.running ? '1' : '0';
  p.textContent = s && s.running ? 'Off' : 'On';
  const coLock = !!(s?.fault && /CO/.test(s.fault.title) && !s.running);
  p.disabled = !controlOk() || pending || coLock;
  p.setAttribute('aria-label', s && s.running ? 'Turn heater off' : 'Turn heater on');

  // fault
  const f = s?.fault;
  $('fault').hidden = !f;
  if (f) {
    $('fault').dataset.l = f.level;
    $('faultTitle').textContent = f.label;
    $('faultAdvice').textContent = f.advice + (coLock ? ' The app will not restart it after a CO shutdown; clear it at the heater.' : '');
    $('faultRaw').textContent = `Code ${f.code}, ${f.family} table${s.faultRaw ? `, raw bytes ${s.faultRaw.join(' ')}` : ''}`;
  }

  // mode + stepper: always shows the heater's own values (or your pending taps)
  const isTemp = s?.mode === 'temperature';
  $('modeLevel').setAttribute('aria-pressed', !!s && !isTemp);
  $('modeTemp').setAttribute('aria-pressed', !!isTemp);
  const editable = !!s && canEdit() && !pending;
  for (const id of ['minus', 'plus', 'modeLevel', 'modeTemp']) $(id).disabled = !editable;
  let val = '--';
  if (edit) val = edit.kind === 'level' ? `Level ${edit.raw}` : fmtC(edit.f ? (edit.raw - 32) * 5 / 9 : edit.raw);
  else if (s && isTemp) val = fmtC(s.targetC);
  else if (s && s.level) val = `Level ${s.level}`;
  $('setVal').textContent = val;
  $('setHint').textContent = !prefs.control ? 'Read-only. To control the heater from here, turn on "Allow control" in Settings.'
    : !s ? 'Waiting for a reading from the heater.'
    : !s.running ? 'Set level or temperature once it is running. It starts with what it last ran.'
    : 'Changes are sent a moment after you stop tapping.';
  $('power').hidden = !prefs.control;

  // fuel
  const left = F.remaining(fuel), tank = fuel.cfg.tankL;
  const oc = outsideC();
  const fc = s ? F.forecast(fuel, s, oc) : null;
  const h = s ? F.hoursLeft(fuel, s, oc) : null;
  $('fuelL').textContent = `est. ${left.toFixed(2)} L of ${tank}`;
  $('fuelH').textContent = h == null ? (s && !s.running ? 'heater off' : '') : `est. ${h < 10 ? h.toFixed(1) : Math.round(h)} h at ${fc.basis === 'history' ? 'these conditions' : 'this setting'}`;
  const pct = clamp(left / tank * 100, 0, 100);
  $('gaugeBar').style.width = pct + '%';
  const low = left <= fuel.cfg.lowWarnL;
  $('gauge').dataset.low = low ? '1' : '0';
  const notes = [];
  notes.push(fuel.fills.length ? `Learned burn: ${(fuel.factor * 100).toFixed(0)}% of the table, from ${fuel.fills.filter(x => x.addedL).length} measured fills.` : 'Not calibrated yet. Tap "I filled it" each time you fill, with the litres you poured.');
  if (fuel.assumedL > 0.01) notes.push(`${fuel.assumedL.toFixed(2)} L of this was assumed while the app wasn't connected.`);
  if (fc?.basis === 'history') notes.push(`Forecast uses ${fc.hours.toFixed(1)} h of history at similar outside temperature and target.`);
  $('fuelNote').textContent = notes.join(' ');
  $('lowfuel').hidden = !low;
  if (low) {
    $('lowfuel').textContent = `Fuel low (estimate): about ${left.toFixed(2)} L left${h ? `, roughly ${h.toFixed(1)} h` : ''}. Refill before it shuts down with E-08.`;
    if (!lowAlerted) { lowAlerted = true; LS.set('lowAlerted', true); alertLow(left); }
  }

  renderTrend(s);
  renderClock(s);
  const rueOk = !!s && link.proto === 'aa' && s.autoStartStop != null;
  $('rue').hidden = !rueOk || !prefs.control;
  $('rue').disabled = !controlOk() || pending;
  if (rueOk) $('rue').textContent = s.autoStartStop ? 'Turn auto start/stop off' : 'Turn auto start/stop on';

  // readings
  const rd = [];
  if (s) {
    if (!fresh) rd.push(['Last reading', `${asOf(link.lastStatusAt)} (not live)`]);
    rd.push(['Room (heater sensor)', fmtC(s.cabin, 1)]);
    rd.push(['Heater case', fmtC(s.caseTemp)]);
    rd.push(['Supply voltage', `${s.volts.toFixed(1)} V`]);
    rd.push(['CO', s.coPpm == null ? 'not reported' : `${s.coPpm.toFixed(0)} ppm`]);
    rd.push(['Outside (Open-Meteo)', oc == null ? (prefs.outsideOn ? 'looking up' : 'off') : `${fmtC(oc)} at ${asOf(outside.at)}`]);
    rd.push(['Burn now (est.)', `${(F.tableRate(s, fuel.cfg) * fuel.factor).toFixed(2)} L/h`]);
  }
  $('readings').innerHTML = rd.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') || '<p class="hint">Nothing yet.</p>';

  const dg = [
    ['App version', String(APP_VERSION)],
    ...(s && s.unk19_25 ? [['Bytes 19-25 (unidentified)', s.unk19_25.join(' ')]] : []),
    ['Protocol', link.proto === 'v21' ? 'Sunster V2.1' : link.proto === 'cbff' ? 'Sunster CBFF' : link.proto === 'aa' ? 'AirHeaterBLE' : 'not identified'],
    ['PIN', link.proto === 'v21' ? (link.authed ? 'accepted' : 'not yet') : 'n/a'],
    ['Device', link.device?.name || LS.get('deviceName', '') || '--'],
    ['Last reply', link.lastRx ? ago(link.lastRx) : '--'],
  ];
  if (s) dg.push(['Temperatures', `room ${fmtC(s.cabin, 1)}, target ${fmtC(s.targetC)}`], ['Heater case', `${fmtC(s.caseTemp)} (raw ${s.caseTemp})`], ['Run state / step', `${s.runState} / ${s.runStep}`], ['Board', s.mainboard ?? '--'], ['Tank setting (unverified)', s.tankSetting == null ? 'not reported' : `raw ${s.tankSetting}`], ['Pump setting (unverified)', s.pumpSetting == null ? 'not reported' : `raw ${s.pumpSetting}`], ['Altitude', altFt(s)]);
  if (s && s.mainboard == null) dg.splice(dg.findIndex(r => r[0] === 'Board'), 1);
  const vf = s ? [
    ['En02 combustion chamber', `app ${fmtC(s.caseTemp)} · verified Dec 27: panel 320°F, app 322°F`],
    ['En03 supply voltage', `app ${s.volts.toFixed(1)} V · verified Dec 27: panel 13 V, app 13.3 V`],
    ['En05 panel temperature', `app room ${fmtC(s.cabin, 1)} · verified Dec 27: panel 69.0°F, app 69.8°F`],
    ['En06 altitude', `app ${altFt(s)} · verified Dec 27: panel 0.3 kft, app 328 ft`],
    ['Any F item showing tank or pump size', `app raw tank ${s.tankSetting ?? '-'}, pump ${s.pumpSetting ?? '-'}`],
  ] : [];
  $('verify').innerHTML = vf.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('') || '<p class="hint">Connect first.</p>';
  $('diag').innerHTML = dg.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(String(v))}</b></div>`).join('');
  $('factorLine').textContent = `Learned factor: ${fuel.factor.toFixed(2)} (1.00 means the table is right).`;
}

// Case temperature + voltage chart, and an early flameout hint: the case cooling
// fast while the heater says it is running usually means the flame has gone or
// is going out (before E-08 shows). This is a rule of thumb, not Sunster's.
function renderTrend(s) {
  const svg = $('trend'); if (!svg) return;
  const pts = trend.filter(x => x.c != null);
  const W = 320, H = 140, pad = 4;
  if (pts.length < 2) { svg.innerHTML = '<text x="10" y="70" fill="currentColor" opacity=".6" font-size="12">Not enough readings yet</text>'; $('flameWarn').hidden = true; return; }
  const t0 = pts[0].t, t1 = pts[pts.length - 1].t || t0 + 1;
  const x = t => pad + (W - 2 * pad) * (t - t0) / Math.max(1, t1 - t0);
  const cs = pts.map(p => p.c), vs = pts.map(p => p.v);
  const cMin = Math.min(0, ...cs), cMax = Math.max(50, ...cs);
  const vMin = Math.min(11, ...vs), vMax = Math.max(14.5, ...vs);
  const yc = c => H - pad - (H - 2 * pad) * (c - cMin) / (cMax - cMin);
  const yv = v => H - pad - (H - 2 * pad) * (v - vMin) / (vMax - vMin);
  // Start a new line segment after a gap (app closed or backgrounded) instead of drawing across it.
  const path = (f, key) => pts.map((p, i) => `${i && p.t - pts[i - 1].t <= 3 * 60e3 ? 'L' : 'M'}${x(p.t).toFixed(1)},${f(p[key]).toFixed(1)}`).join('');
  const hrs = ((t1 - t0) / 3.6e6).toFixed(1);
  // Room line: only points that carry a room reading (older saved points don't).
  const rp = pts.filter(p => p.rm != null), rs = rp.map(p => p.rm);
  const rMin = rs.length ? Math.min(...rs) - 1 : 0, rMax = rs.length ? Math.max(...rs) + 1 : 1;
  const yr = r => H - pad - (H - 2 * pad) * (r - rMin) / (rMax - rMin);
  const rpath = rp.map((p, i) => `${i && p.t - rp[i - 1].t <= 3 * 60e3 ? 'L' : 'M'}${x(p.t).toFixed(1)},${yr(p.rm).toFixed(1)}`).join('');
  svg.innerHTML = `<path d="${path(yc, 'c')}" fill="none" stroke="#e5484d" stroke-width="1.5"/>`
    + (rp.length > 1 ? `<path d="${rpath}" fill="none" stroke="#ff7a1a" stroke-width="2"/>` : '')
    + `<path d="${path(yv, 'v')}" fill="none" stroke="#4aa3ff" stroke-width="1.5"/>`
    + `<text x="6" y="14" fill="#ff7a1a" font-size="11">room ${rs.length ? esc(fmtC(rs[rs.length - 1], 1)) : '--'}</text>`
    + `<text x="6" y="28" fill="#e5484d" font-size="11">case ${esc(fmtC(cs[cs.length - 1]))}</text>`
    + `<text x="${W - 6}" y="14" fill="#4aa3ff" font-size="11" text-anchor="end">${vs[vs.length - 1].toFixed(1)} V (low ${Math.min(...vs).toFixed(1)})</text>`
    + `<text x="${W - 6}" y="${H - 6}" fill="currentColor" opacity=".6" font-size="10" text-anchor="end">last ${hrs} h</text>`;
  // Flameout hint: running for the whole last 10 min, case down 30%+ from its peak and below 80 C.
  const recent = pts.filter(p => t1 - p.t <= 10 * 60e3);
  const warn = s && s.running && s.phase === 'Running' && recent.length >= 6 && recent.every(p => p.r)
    && (() => { const peak = Math.max(...recent.map(p => p.c)); const now = recent[recent.length - 1].c; return peak > 60 && now < 80 && now < peak * 0.7; })();
  $('flameWarn').hidden = !warn;
  if (warn) $('flameWarn').textContent = 'The case is cooling fast while the heater says it is running. The flame may be going out: check fuel and the fuel line before it stops with E-08.';
}

function renderClock(s) {
  const el = $('clock'); if (!el) return;
  const hm = m => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
  const rows = [];
  // Bytes 19-25 were guessed to be the heater clock and timer. Dec 26 the panel clock
  // was right while byte 19-20 sat still, so those fields are unidentified: not shown.
  if (!s) rows.push(['Run phase', '--']);
  else {
    let auto = s.autoStartStop == null ? 'not reported' : s.autoStartStop ? 'on' : 'off';
    if (s.autoStartStop) {
      const w = autoSwing();
      const waiting = !s.running || s.phase === 'Standby';
      if (waiting) auto = w.restart != null ? `waiting, restarted near ${fmtC(s.targetC + w.restart)} before (seen ${w.n} times)` : 'waiting for the room to cool';
      else auto = w.stop != null ? `heating, stopped near ${fmtC(s.targetC + w.stop)} before (seen ${w.n} times)` : 'heating';
    }
    rows.push(['Auto start/stop', auto]);
    rows.push(['Run phase', s.phase || (s.runStep != null ? `step ${s.runStep}` : '--')]);
  }
  el.innerHTML = rows.map(([k, v]) => `<div><span>${esc(k)}</span><b>${esc(v)}</b></div>`).join('');
}


// Learn the real auto start/stop swing: note the room temperature (relative to
// the target) each time auto mode stops or restarts the heater.
let prevAuto = null;
function trackAutoCycles(s) {
  if (s.autoStartStop !== true || s.targetC == null) { prevAuto = null; return; }
  const now = { run: s.running && s.phase !== 'Cooling down', t: Date.now() };
  if (prevAuto && prevAuto.run !== now.run) {
    const cycles = LS.get('autoCycles', []);
    cycles.push({ t: now.t, kind: now.run ? 'restart' : 'stop', roomC: s.cabin, targetC: s.targetC });
    LS.set('autoCycles', cycles.slice(-40));
    log(`Auto ${now.run ? 'restarted' : 'stopped'} at room ${fmtC(s.cabin)} (target ${fmtC(s.targetC)})`);
  }
  prevAuto = now;
}
function autoSwing() {
  const c = LS.get('autoCycles', []);
  const avg = k => { const xs = c.filter(x => x.kind === k).map(x => x.roomC - x.targetC); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null; };
  return { stop: avg('stop'), restart: avg('restart'), n: c.length };
}

function toggleRue() {
  if (!controlOk() || link.proto !== 'aa' || st.autoStartStop == null) return;
  const on = !st.autoStartStop;
  cmd(() => P.AA.autoStartStop(on, pin()), `auto start/stop ${on ? 'on' : 'off'}`);
}

function updateAge() { if (st) render(); }
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function ago(t) { const s = Math.round((Date.now() - t) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${(s / 3600).toFixed(1)} h ago`; }

async function alertLow(left) {
  try { navigator.vibrate?.([300, 150, 300]); } catch { /* ignore */ }
  try {
    if (globalThis.Notification?.permission === 'granted') {
      const reg = await navigator.serviceWorker?.getRegistration();
      const body = `About ${left.toFixed(2)} L left. Refill before it shuts down.`;
      if (reg) reg.showNotification('Heater fuel low', { body, tag: 'fuel' }); else new Notification('Heater fuel low', { body });
    }
  } catch { /* ignore */ }
}

// ---------- settings ----------
function fillSettings() {
  $('mac').value = prefs.mac || '';
  $('pin').value = prefs.pin || 1234;
  $('tank').value = fuel.cfg.tankL;
  $('low').value = fuel.cfg.lowWarnL;
  $('maxRate').value = fuel.cfg.maxRate;
  $('wake').checked = !!prefs.wake;
  $('unit').value = prefs.unit || 'auto';
  $('control').checked = !!prefs.control;
  $('rates').innerHTML = fuel.cfg.rates.map((r, i) => `<div><input id="rate${i}" type="number" step="0.01" min="0" value="${r}" aria-label="Level ${i + 1} litres per hour"><div class="hint" style="text-align:center;margin:2px 0 0">L${i + 1}</div></div>`).join('');
  if (!$('outsideOn')) {
    const lbl = document.createElement('label');
    lbl.className = 'row'; lbl.style.color = 'inherit';
    lbl.innerHTML = '<input type="checkbox" id="outsideOn" style="width:auto"> Use outside temperature for the forecast (uses phone location, rounded to about 10 km, and Open-Meteo)';
    $('wake').parentElement.after(lbl);
    $('outsideOn').addEventListener('change', e => { prefs.outsideOn = e.target.checked; LS.set('prefs', prefs); refreshOutside(true); render(); });
  }
  $('outsideOn').checked = !!prefs.outsideOn;
}
function saveSettings() {
  const mac = $('mac').value.trim();
  if (mac && !P.normalizeMac(mac)) { $('mac').setCustomValidity('That should be 12 hex characters, like DC:32:62:35:28:D3'); $('mac').reportValidity(); return; }
  $('mac').setCustomValidity('');
  const macChanged = P.normalizeMac(mac) !== P.normalizeMac(prefs.mac);
  prefs.mac = P.normalizeMac(mac) || '';
  prefs.pin = parseInt($('pin').value, 10) || 1234;
  prefs.unit = ['auto', 'C', 'F'].includes($('unit').value) ? $('unit').value : 'auto';
  const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) && v >= 0 ? v : d; };
  fuel.cfg.tankL = num('tank', fuel.cfg.tankL) || 5;
  fuel.cfg.lowWarnL = num('low', fuel.cfg.lowWarnL);
  fuel.cfg.maxRate = num('maxRate', fuel.cfg.maxRate);
  fuel.cfg.rates = fuel.cfg.rates.map((r, i) => num('rate' + i, r));
  LS.set('prefs', prefs); F.save(fuel);
  log('Settings saved');
  if (macChanged && link.status === 'on') { link.authed = false; link.handshakeAt = 0; send(statusFrame(), 'status'); }
  render();
}

let wakeLock = null;
async function applyWake() {
  try {
    if (prefs.wake && document.visibilityState === 'visible' && navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    else if (!prefs.wake && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { log('Screen lock: ' + e.message); }
}

// ---------- helpers ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
function withTimeout(p, ms, what) {
  return Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(what + ' timed out')), ms))]);
}

// ---------- wiring ----------
function boot() {
  if (!navigator.bluetooth) { $('nobt').hidden = false; $('connect').disabled = true; }
  fillSettings();
  // Connect always goes through Chrome's chooser: the most reliable way to reach the heater.
  $('connect').onclick = () => { link.retry = 0; link.everConnected = false; clearTimeout(link.retryTimer); pick(); };
  $('disconnect').onclick = close;
  $('pickAll').onclick = pick;
  $('power').onclick = powerToggle;
  $('rue').onclick = toggleRue;
  $('minus').onclick = () => step(-1);
  $('plus').onclick = () => step(1);
  $('modeLevel').onclick = () => setMode('level');
  $('modeTemp').onclick = () => setMode('temperature');
  $('saveSettings').onclick = saveSettings;
  $('resetLearn').onclick = () => { fuel.factor = 1; fuel.model = {}; F.save(fuel); render(); log('Learned burn rate cleared'); };
  $('control').onchange = e => { prefs.control = e.target.checked; LS.set('prefs', prefs); log(prefs.control ? 'Control allowed' : 'Read-only'); render(); };
  $('wake').onchange = e => { prefs.wake = e.target.checked; LS.set('prefs', prefs); applyWake(); };
  $('gearSave').onclick = () => {
    const v = parseInt($('gearLevel').value, 10);
    if (!(v >= 1 && v <= 10)) { log('Gear finder: enter the En04 level, 1 to 10'); return; }
    if (!lastFrame || Date.now() - link.lastStatusAt > 15000) { log('Gear finder: no live frame, connect first'); return; }
    const snaps = gearSnaps(); snaps.push({ t: Date.now(), level: v, bytes: lastFrame }); LS.set('gearSnaps', snaps.slice(-20));
    log(`Gear finder: saved frame at level ${v}`); renderGear();
  };
  $('gearClear').onclick = () => { LS.set('gearSnaps', []); renderGear(); };
  renderGear();
  $('copyLog').onclick = async () => { try { await navigator.clipboard.writeText(logLines.join('\n') + '\n\n' + $('raw').textContent + '\n\nGear snapshots:\n' + gearSnaps().map(x => `L${x.level} ${new Date(x.t).toISOString()} ${P.hex(x.bytes)}`).join('\n')); log('Log copied'); } catch (e) { log('Copy failed: ' + e.message); } };
  $('notify').onclick = async () => { try { const r = await globalThis.Notification.requestPermission(); log('Alerts: ' + r); $('notify').hidden = r === 'granted'; } catch (e) { log('Alerts not available'); } };
  if (globalThis.Notification?.permission === 'granted') $('notify').hidden = true;
  $('filled').onclick = () => { $('added').value = ''; $('toFull').checked = true; $('fillDlg').showModal(); };
  $('fillForm').addEventListener('submit', e => {
    if (e.submitter?.value === 'cancel') return;
    const v = parseFloat($('added').value);
    const learned = F.refill(fuel, { addedL: Number.isFinite(v) && v > 0 ? v : null, toFull: $('toFull').checked });
    lowAlerted = false; LS.set('lowAlerted', false);
    F.save(fuel);
    log(learned ? `Refill logged; burn factor now ${learned.toFixed(2)}` : 'Refill logged');
    render();
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      applyWake(); refreshOutside(false);
      if (link.status === 'on') { link.lastRx = Date.now(); send(statusFrame(), 'status'); log('App back in front, checking the link'); }
      if (link.wantConnected && link.status === 'off') { link.retry = 0; open(); }
    }
  });
  setInterval(() => refreshOutside(false), 10 * 60e3);
  refreshOutside(false);

  // Reconnect to the last heater without the picker, where Chrome allows it.
  // On Android this needs the Chrome flag "Use the new permissions backend for
  // Web Bluetooth"; without it Chrome insists on one tap and the chooser.
  const hint = t => { $('autoHint').textContent = t; $('autoHint').hidden = !t; };
  if (navigator.bluetooth?.getDevices) {
    navigator.bluetooth.getDevices().then(list => {
      const id = LS.get('deviceId', null), name = LS.get('deviceName', null);
      const dev = list.find(d => id && d.id === id) || list.find(d => name && d.name === name) || (list.length === 1 ? list[0] : null);
      if (dev) { useDevice(dev); link.remembered = true; link.wantConnected = true; log('Found the last heater, connecting'); open(); }
      else hint('Tap Connect and pick the heater.');
    }).catch(() => hint(''));
  } else if (navigator.bluetooth) {
    hint('Tap Connect and pick the heater. To skip this, see "Connecting" in Settings.');
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  if (pendingAction) { try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ } }
  if (pendingAction === 'refill') { pendingAction = null; $('added').value = ''; $('toFull').checked = true; $('fillDlg').showModal(); }
  if (pendingAction === 'off') $('stateLine').textContent = 'Connecting to turn the heater off';
  applyWake();
  try {
    const checks = P.MANUAL_CHECKS || {};
    $('faultTable').innerHTML = Object.entries(P.FAULTS.XMZ).map(([k, [e, name]]) => `<div><b>${esc(e || 'Code ' + k)} · ${esc(name)}</b><span>${esc(checks[k] || '')}</span></div>`).join('');
    $('faultTable').className = 'ft';
  } catch (e) { log('Help table: ' + e.message); }
  render();
  setInterval(render, 5000);
}
boot();
