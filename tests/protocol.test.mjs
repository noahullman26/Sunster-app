// Run: node --test tests/
import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../protocol.js';
import * as F from '../fuel.js';

const MAC = 'DC32623528D3';
const enc = b => P.hex(P.xorV21(b, MAC)).replace(/ /g, '');

test('encrypted status request matches a real Bluetooth capture', () => {
  assert.equal(enc(P.V21.status()), 'ca884041485d4151c2');
});
test('encrypted set-level-10 matches a real Bluetooth capture', () => {
  assert.equal(P.hex(P.V21.setLevel(10)).replace(/ /g, ''), 'feaa00000d00010101 0affffc0'.replace(/ /g, ''));
  assert.equal(enc(P.V21.setLevel(10)), 'ca8840414c5d405072008ffcbd');
});
test('PIN handshake frame', () => {
  assert.equal(P.hex(P.V21.handshake(1234)).replace(/ /g, ''), 'feaa00000b000600220ce7');
});
test('MAC normalising', () => {
  assert.equal(P.normalizeMac('dc:32:62:35:28:d3'), MAC);
  assert.equal(P.normalizeMac('nope'), null);
});

const captured = P.fromHex('feaa00002f00800001000100000000000000130001e40c7f00000000006e010000000000ffff0a020201000094816d');
test('room temperature is Celsius even when the heater display is set to F', () => {
  const b = frame({ state: 0, cab: 16 }); b[17] = 1;
  const s = P.classify(b, null).status;
  assert.equal(s.cabin, 16); assert.equal(s.heaterF, true);
});
test('decodes a captured (decrypted) V2.1 status frame', () => {
  const c = P.classify(captured, null);
  assert.equal(c.kind, 'status');
  const s = c.status;
  assert.equal(s.running, false);
  assert.equal(s.cabin, 19);
  assert.equal(s.volts, 12.7);
  assert.equal(s.altitude, 330);
  assert.equal(s.coPpm, 0);
  assert.equal(s.fault, null);
  assert.equal(s.tankSetting, null);
});
test('decodes the same frame when encrypted with the MAC', () => {
  const c = P.classify(P.xorV21(captured, MAC), MAC);
  assert.equal(c.kind, 'status');
  assert.equal(c.encrypted, true);
  assert.equal(c.status.volts, 12.7);
});
test('wrong MAC does not produce a status', () => {
  const c = P.classify(P.xorV21(captured, MAC), 'AABBCCDDEEFF');
  assert.notEqual(c.kind, 'status');
});
test('handshake replies', () => {
  const ok = P.xorV21(P.buildFeaa(0x86, 0x00, [1]), MAC);
  const bad = P.xorV21(P.buildFeaa(0x86, 0x00, [2]), MAC);
  assert.deepEqual([P.classify(ok, MAC).kind, P.classify(ok, MAC).ok], ['handshake', true]);
  assert.equal(P.classify(bad, MAC).ok, false);
});
test('locked beacon', () => {
  assert.equal(P.classify(Uint8Array.from([0xaa, 0x77, 0, 0, 0, 0, 0, 0, 0, 0]), null).kind, 'locked');
});

function frame({ state = 2, mode = 1, param = 5, gear = 5, display = 0, detail = 0, volts = 128, cab = 15, co = 0 } = {}) {
  const b = new Uint8Array(47);
  b[0] = 0xcb; b[1] = 0xff; b[10] = state; b[11] = mode; b[12] = param; b[13] = gear;
  b[15] = display; b[16] = detail; b[18] = cab & 0xff; b[19] = (cab >> 8) & 0xff;
  b[23] = volts & 0xff; b[24] = volts >> 8; b[27] = co & 0xff; b[28] = co >> 8; b[36] = 255; b[37] = 255;
  return b;
}
test('XMZ fault 8 = E-08 out of fuel (matches TB10pro manual)', () => {
  const s = P.classify(frame({ state: 0, display: 8 }), null).status;
  assert.equal(s.fault.label, 'E-08 Out of fuel, shutdown');
  assert.match(s.fault.advice, /flame went out/);
});
test('XMZ fault 11 = CO, flagged as danger', () => {
  const s = P.classify(frame({ state: 0, display: 11 }), null).status;
  assert.equal(s.fault.eCode, 'E-11');
  assert.equal(s.fault.level, 'danger');
});
test('every XMZ code has advice', () => {
  for (const k of Object.keys(P.FAULTS.XMZ)) assert.ok(P.describeFault('XMZ', +k).advice, k);
});
test('temperature mode gives target and current gear', () => {
  const s = P.classify(frame({ mode: 2, param: 72, gear: 7 }), null).status;
  assert.equal(s.mode, 'temperature'); assert.equal(s.target, 72); assert.equal(s.level, 7);
  assert.equal(s.targetF, true); assert.ok(Math.abs(s.targetC - 22.22) < 0.01);
  const c = P.classify(frame({ mode: 2, param: 25, gear: 7 }), null).status;
  assert.equal(c.targetF, false); assert.equal(c.targetC, 25);
});
test('AA55 plain frame and command', () => {
  const b = new Uint8Array(20); b[0] = 0xaa; b[1] = 0x55; b[3] = 1; b[4] = 2; b[8] = 1; b[9] = 4; b[11] = 125; b[15] = 18;
  const s = P.classify(b, null).status;
  assert.equal(s.running, true); assert.equal(s.level, 4); assert.equal(s.volts, 12.5); assert.equal(s.fault.title, 'Lack of fuel');
  assert.equal(P.hex(P.AA.status(1234)).replace(/ /g, ''), 'aa550c22010000' + ((12 + 34 + 1) & 255).toString(16).padStart(2, '0'));
});

test('fuel: integrates level burn and learns from a refill', () => {
  const s = F.newState();
  const t0 = 0;
  const run = frame({ mode: 1, param: 10 });
  const st = P.classify(run, null).status;
  F.observe(s, st, t0);
  for (let i = 1; i <= 600; i++) F.observe(s, st, t0 + i * 6000); // 1 hour, every 6 s
  assert.ok(Math.abs(s.usedL - 0.45) < 0.001, s.usedL);
  // Real burn was higher: 10 hours at level 10 -> say 4.0 L poured in, est 4.5 L.
  s.usedL = 4.5;
  F.refill(s, { addedL: 4.0, toFull: true }, t0 + 4e7);
  assert.ok(s.factor < 1 && s.factor > 0.9, s.factor);
  assert.equal(s.usedL, 0);
});
test('fuel: gap while app closed is filled and marked assumed', () => {
  const s = F.newState();
  const st = P.classify(frame({ mode: 1, param: 1 }), null).status; // 0.16 L/h
  F.observe(s, st, 0);
  F.markDisconnected(s, 0);
  F.observe(s, st, 3 * 3.6e6); // back 3 hours later, still running
  assert.ok(Math.abs(s.usedL - 0.48) < 1e-6);
  assert.ok(Math.abs(s.assumedL - 0.48) < 1e-6);
});
test('fuel: off means no burn', () => {
  const s = F.newState();
  const st = P.classify(frame({ state: 0 }), null).status;
  F.observe(s, st, 0); F.observe(s, st, 3.6e6);
  assert.equal(s.usedL, 0);
});
test('fuel: thermostat history drives the forecast', () => {
  const s = F.newState();
  const hot = P.classify(frame({ mode: 2, param: 20, gear: 8 }), null).status; // 20 C target
  for (let i = 0; i <= 1200; i++) F.observe(s, hot, i * 6000, 0); // 2 h at outside 0 C, gear 8
  const now = P.classify(frame({ mode: 2, param: 20, gear: 2 }), null).status; // momentarily gear 2
  const f = F.forecast(s, now, 1);
  assert.equal(f.basis, 'history');
  assert.ok(Math.abs(f.rate - s.cfg.rates[7]) < 1e-6, f.rate);
  assert.equal(F.forecast(s, now, null).basis, 'current');
});
test("Noah's real AA66 encrypted frame decodes sanely", () => {
  const raw = P.fromHex('da 07 72 72 77 6c 71 8c 72 2c 72 73 f2 6f e8 64 53 61 72 71 e3 6e 38 64 70 61 73 72 76 6e 73 64 70 bd 73 73 13 6f 72 64 70 61 73 73 77 6f 72 64');
  const s = P.classify(raw, null).status;
  assert.equal(s.protocol, 'AA66 encrypted');
  assert.equal(s.running, true); assert.equal(s.mode, 'temperature');
  assert.equal(s.target, 77); assert.equal(s.targetF, true); assert.equal(s.targetC, 25);
  assert.equal(s.level, null); assert.equal(s.cabin, 22); assert.equal(s.heaterF, true); assert.equal(s.volts, 13.3);
  assert.equal(s.fault, null); assert.equal(s.tankSetting, 1); assert.equal(s.pumpSetting, 1);
});
test("real frame: run phase, heater clock, timer, auto start/stop", () => {
  const raw = P.fromHex('da 07 72 72 77 6c 71 8c 72 2c 72 73 f2 6f e8 64 53 61 72 71 e3 6e 38 64 70 61 73 72 76 6e 73 64 70 bd 73 73 13 6f 72 64 70 61 73 73 77 6f 72 64');
  const s = P.classify(raw, null).status;
  assert.equal(s.phase, 'Running');
  assert.equal(s.clockMin, 660); // 11:00, matches when the frame was captured (11:02)
  assert.deepEqual(s.timer, { start: 330, dur: 0, on: false });
  assert.equal(s.autoStartStop, false);
});
test('auto start/stop command (AirHeaterBLE cmd 18)', () => {
  assert.equal(P.hex(P.AA.autoStartStop(true, 1234)), 'aa 55 0c 22 12 01 00 41');
  assert.equal(P.hex(P.AA.autoStartStop(false, 1234)), 'aa 55 0c 22 12 00 00 40');
});
test('set clock command (AirHeaterBLE cmd 10, minutes since midnight)', () => {
  assert.equal(P.hex(P.AA.setClock(11 * 60 + 42, 1234)), 'aa 55 0c 22 0a be 02 ' + ((12 + 34 + 10 + 0xbe + 2) & 255).toString(16));
});
test('fuel: no burn while cooling down or waiting in auto mode', () => {
  const cfg = F.DEFAULTS;
  assert.equal(F.tableRate({ running: true, mode: 'temperature', phase: 'Cooling down', level: null }, cfg), 0);
  assert.equal(F.tableRate({ running: true, mode: 'temperature', phase: 'Standby', level: null }, cfg), 0);
  assert.ok(F.tableRate({ running: true, mode: 'temperature', phase: 'Running', level: null }, cfg) > 0);
});
