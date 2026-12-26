// End-to-end simulation: fake DOM + fake Web Bluetooth + simulated Sunster V2.1 heater. Run: node tests/simulated-heater.mjs
import * as P from '../protocol.js';
const MAC = 'DC32623528D3';
const els = {};
function el(id) {
  if (els[id]) return els[id];
  const e = { id, hidden: false, textContent: '', innerHTML: '', value: '', checked: false, disabled: false, dataset: {}, style: {},
    attrs: {}, listeners: {}, setAttribute(k, v) { this.attrs[k] = String(v); }, addEventListener(t, f) { (this.listeners[t] ||= []).push(f); },
    parentElement: { after() {} }, showModal() { this.open = true; }, setCustomValidity() {}, reportValidity() {}, open: false };
  return (els[id] = e);
}
const store = {};
globalThis.localStorage = { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); } };
globalThis.document = { getElementById: el, createElement: () => el('created' + Math.random()), addEventListener() {}, visibilityState: 'visible' };
// app checks $('outsideOn') existence; make it exist after createElement trick: el() always returns; fine.
globalThis.location = { protocol: 'http:', search: '', pathname: '/' };

// ---- simulated heater ----
const heater = { authed: false, running: false, mode: 1, param: 5, gear: 5, fault: 0, cabin: 15, writes: [] };
const template = P.fromHex('feaa00002f00800001000100000000000000130001e40c7f00000000006e010000000000ffff0a020201000094816d');
function statusPkt() {
  const b = Uint8Array.from(template);
  b[6] = 0x80; b[7] = 0;
  b[10] = heater.running ? 2 : 0; b[11] = heater.running ? heater.mode : 0; b[12] = heater.running ? heater.param : 0;
  b[13] = heater.gear; b[15] = heater.fault; b[17] = 1; b[18] = heater.cabin; b[19] = 0;
  b[b.length - 1] = 0; let s = 0; for (let i = 0; i < b.length - 1; i++) s += b[i]; b[b.length - 1] = s & 255;
  return P.xorV21(b, MAC);
}
let notifyCb = null;
const emit = bytes => setTimeout(() => notifyCb && notifyCb({ target: { value: new DataView(bytes.buffer.slice(0)) } }), 20);
function onWrite(bytes) {
  heater.writes.push(P.hex(bytes));
  if (bytes[0] === 0xaa && bytes[1] === 0x55) return emit(Uint8Array.from([0xaa, 0x77, 0, 0, 0, 0, 0, 0, 0, 0]));
  const d = P.xorV21(bytes, MAC);
  if (!P.isValidFeaa(d)) return; // wrong key: heater ignores
  const c1 = d[6], c2 = d[7];
  if (c1 === 0x06) { heater.authed = d[8] === 34 && d[9] === 12; return emit(P.xorV21(P.buildFeaa(0x86, 0, [heater.authed ? 1 : 2]), MAC)); }
  if (!heater.authed) return emit(Uint8Array.from([0xaa, 0x77, 0, 0, 0, 0, 0, 0, 0, 0]));
  if (c1 === 0 && c2 === 0) {
    // Split into 20-byte chunks to exercise reassembly.
    const p = statusPkt();
    for (let i = 0; i < p.length; i += 20) { const part = p.slice(i, i + 20); setTimeout(() => notifyCb({ target: { value: new DataView(part.buffer.slice(0)) } }), 20 + i); }
    return;
  }
  if (c1 === 1) { heater.running = c2 === 1; heater.mode = d[8]; heater.param = d[9]; if (d[8] === 1) heater.gear = d[9]; return emit(P.xorV21(P.buildFeaa(0x81, c2, [1]), MAC)); }
}
let connected = false, dropListener = null;
const ch = { properties: { notify: true, write: true, writeWithoutResponse: true }, addEventListener(t, f) { notifyCb = f; }, startNotifications: async () => {},
  writeValueWithoutResponse: async b => { if (!connected) throw new Error('not connected'); onWrite(Uint8Array.from(b)); } };
const device = { name: 'Heater-TB10', addEventListener(t, f) { dropListener = f; },
  gatt: { connect: async () => { connected = true; return { getPrimaryService: async id => { if (!id.includes('ffe0')) throw new Error('no'); return { getCharacteristic: async cid => { if (!cid.includes('ffe1')) throw new Error('no'); return ch; } }; } }; }, disconnect() { if (connected) { connected = false; dropListener && dropListener(); } } } };
Object.defineProperty(globalThis, 'navigator', { value: { bluetooth: { requestDevice: async () => device }, onLine: false, vibrate() {} }, configurable: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const controlWrites = () => heater.writes.map(h => P.xorV21(P.fromHex(h), MAC)).filter(d => P.isValidFeaa(d) && d[6] === 0x01).map(d => [d[7], d[8], d[9]]);
await import('../app.js');
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${ok ? '' : extra}`); if (!ok) process.exitCode = 1; };

// 1. Without MAC: should ask for it.
el('connect').onclick(); await sleep(4000);
check('asks for MAC when locked', el('needMac').hidden === false, el('pillText').textContent);
// 2. Enter MAC, save.
el('mac').value = 'dc:32:62:35:28:d3'; el('pin').value = '1234'; el('tank').value = '5'; el('low').value = '1'; el('maxRate').value = '0.5';
el('saveSettings').onclick(); await sleep(7000);
check('connected and authed', el('pillText').textContent === 'Connected', el('pillText').textContent);
check('read-only by default: power hidden and disabled', el('power').disabled === true);
el('power').onclick(); await sleep(1500);
check('read-only: tapping On sends nothing', controlWrites().length === 0, JSON.stringify(controlWrites()));
el('control').checked = true; el('control').onchange({ target: el('control') }); await sleep(3500);
check('shows 15 C room as 59°F when the heater display is in F', el('cabin').textContent === '59°F', el('cabin').textContent);
check('power button enabled', el('power').disabled === false, JSON.stringify({pill: el('pillText').textContent, diag: el('diag').innerHTML.slice(0,300), state: el('stateLine').textContent}));
// 3. Power on.
el('power').onclick(); await sleep(4000);
check('heater running after On', heater.running === true && heater.mode === 1 && heater.param === 5, JSON.stringify(heater));
check('UI shows running', /Running/.test(el('stateLine').textContent), el('stateLine').textContent);
// 4. Level up twice.
el('plus').onclick(); el('plus').onclick(); await sleep(5000);
check('level 7 sent', heater.param === 7, JSON.stringify(heater));
// 5. Fault.
heater.fault = 8; await sleep(4000);
check('fault E-08 decoded', el('faultTitle').textContent === 'E-08 Out of fuel, shutdown', el('faultTitle').textContent);
heater.fault = 0; await sleep(3500);
check('fault clears', el('fault').hidden === true);
// 5b. Temperature mode with a Celsius target set on the heater: + must send 26 C, never 46.
heater.mode = 2; heater.param = 25; heater.gear = 4; await sleep(4000);
const before = controlWrites().length;
check('shows heater target 25 C as 77°F', el('setVal').textContent === '77°F', el('setVal').textContent);
el('plus').onclick(); await sleep(4500);
const last = controlWrites().slice(before);
check('+ from a 25 C target sends 26 C', last.length === 1 && last[0][1] === 2 && last[0][2] === 26, JSON.stringify(last));
heater.param = 77; await sleep(4000); // now heater keeps it in F
const b2 = controlWrites().length;
el('minus').onclick(); await sleep(4500);
const l2 = controlWrites().slice(b2);
check('- from a 77 F target sends 76 F', l2.length === 1 && l2[0][2] === 76, JSON.stringify(l2));
// No commands without taps: watch 10 s of status, then a drop and reconnect.
const b3 = controlWrites().length;
await sleep(7000);
// 6. Drop and reconnect.
device.gatt.disconnect(); await sleep(500);
check('shows retry after drop', /retrying|Reconnecting/.test(el('pillText').textContent), el('pillText').textContent);
await sleep(6000);
check('reconnected and authed again', el('pillText').textContent === 'Connected', el('pillText').textContent);
check('nothing sent by itself across polls, drop and reconnect', controlWrites().length === b3, JSON.stringify(controlWrites().slice(b3)));
// 7. CO fault blocks restart.
el('power').onclick(); await sleep(3500); // off
check('heater off', heater.running === false);
const offCmd = controlWrites().at(-1);
check('off command echoes the heater\'s own mode and target', offCmd[0] === 0 && offCmd[1] === 2 && offCmd[2] === 76, JSON.stringify(offCmd));
el('power').onclick(); await sleep(3500); // on again
const onCmd = controlWrites().at(-1);
check('on uses what the heater last ran (temp 76 F)', onCmd[0] === 1 && onCmd[1] === 2 && onCmd[2] === 76, JSON.stringify(onCmd));
el('power').onclick(); await sleep(3500);
heater.fault = 11; await sleep(3500);
check('CO fault shown as danger', el('fault').dataset.l === 'danger');
check('power disabled after CO', el('power').disabled === true);
heater.fault = 0;
// 8. Fuel numbers present
check('help fault table is filled in', /E-08/.test(el('faultTable').innerHTML) && /E-11/.test(el('faultTable').innerHTML), el('faultTable').innerHTML.slice(0, 80));
check('fuel shows litres', /L of 5/.test(el('fuelL').textContent), el('fuelL').textContent);
console.log('log tail:\n' + el('log').textContent.split('\n').slice(-12).join('\n'));
process.exit();
