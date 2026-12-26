// Sunster / AirHeaterBLE diesel heater BLE protocol.
//
// Sources (read Dec 26, 2026; both MIT licensed):
//   - Spettacolo83/homeassistant-diesel-heater (diesel_heater_ble protocol.py,
//     faults.py, docs/protocols/CBFF.md), which reverse-engineered the Sunster
//     2.2.000 app and checked it against Bluetooth captures.
//   - Sunster TB10pro manual fault table (E-01 to E-11), which matches the
//     "XMZ" family table below word for word.
//
// Pure functions only: no Bluetooth, no DOM. Tested in tests/protocol.test.mjs.

export const SERVICE_UUIDS = [
  '0000ffe0-0000-1000-8000-00805f9b34fb', // Sunster V2.1 and AirHeaterBLE
  '0000fff0-0000-1000-8000-00805f9b34fb', // some other Sunster boards
];
export const CHAR_CANDIDATES = {
  '0000ffe0-0000-1000-8000-00805f9b34fb': ['0000ffe1-0000-1000-8000-00805f9b34fb'],
  '0000fff0-0000-1000-8000-00805f9b34fb': ['0000fff1-0000-1000-8000-00805f9b34fb', '0000fff2-0000-1000-8000-00805f9b34fb'],
};

const enc = s => Array.from(s, c => c.charCodeAt(0));
const V21_KEY = enc('passwordA2409PW');
const AA_KEY = enc('password');

export const hex = b => Array.from(b, x => x.toString(16).padStart(2, '0')).join(' ');
export const fromHex = s => Uint8Array.from(s.replace(/[^0-9a-f]/gi, '').match(/../g) || [], h => parseInt(h, 16));
const sum = (b, end = b.length) => { let s = 0; for (let i = 0; i < end; i++) s += b[i]; return s & 0xff; };
const u16 = (b, i) => b[i] | (b[i + 1] << 8);
const s16 = (b, i) => { const v = u16(b, i); return v >= 32768 ? v - 65536 : v; };

export function normalizeMac(mac) {
  const m = String(mac || '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  return m.length === 12 ? m : null;
}

// Sunster V2.1 double XOR: key 1 is fixed text, key 2 is the heater's MAC.
export function xorV21(data, mac) {
  const out = Uint8Array.from(data);
  const k2 = enc(mac.toUpperCase());
  for (let i = 0; i < out.length; i++) out[i] ^= V21_KEY[i % V21_KEY.length];
  for (let i = 0; i < out.length; i++) out[i] ^= k2[i % k2.length];
  return out;
}

// AirHeaterBLE 48-byte frames: XOR with "password" over the first 48 bytes.
export function xorAA(data) {
  const out = Uint8Array.from(data);
  for (let i = 0; i < Math.min(48, out.length); i++) out[i] ^= AA_KEY[i % 8];
  return out;
}

// ---------- FEAA command frames (Sunster V2.1) ----------
export function buildFeaa(cmd1, cmd2, payload = []) {
  const len = 8 + payload.length + 1;
  const p = [0xfe, 0xaa, 0x00, 0x00, len & 0xff, (len >> 8) & 0xff, cmd1, cmd2, ...payload];
  p.push(sum(p));
  return Uint8Array.from(p);
}
export function isValidFeaa(b) {
  if (!b || b.length < 9 || b[0] !== 0xfe || b[1] !== 0xaa || b[2] === 0x0a) return false;
  return u16(b, 4) === b.length && sum(b, b.length - 1) === b[b.length - 1];
}
// Returns the plain FEAA packet, decrypting with the MAC if needed.
export function decodeFeaa(b, mac) {
  if (isValidFeaa(b)) return { pkt: b, encrypted: false };
  if (mac) { const d = xorV21(b, mac); if (isValidFeaa(d)) return { pkt: d, encrypted: true }; }
  return null;
}

// The heater wants mode and parameter together. cmd2 = 1 means "power on".
// So a level or temperature change sent while the heater is off would start it;
// the app only sends those while it is running.
export const V21 = {
  status: () => buildFeaa(0x00, 0x00),
  handshake: pin => buildFeaa(0x06, 0x00, [pin % 100, Math.floor(pin / 100)]),
  powerOn: (mode, param) => buildFeaa(0x01, 0x01, [mode, param, 0xff, 0xff]),
  powerOff: (mode, param) => buildFeaa(0x01, 0x00, [mode, param, 0xff, 0xff]),
  setLevel: level => buildFeaa(0x01, 0x01, [1, level, 0xff, 0xff]),
  setTemp: t => buildFeaa(0x01, 0x01, [2, t, 0xff, 0xff]),
};

// ---------- AA55 command frames (AirHeaterBLE heaters) ----------
export function buildAA55(command, arg, pin = 1234) {
  const p = [0xaa, 0x55, Math.floor(pin / 100), pin % 100, command & 0xff, arg & 0xff, (arg >> 8) & 0xff, 0];
  p[7] = (p[2] + p[3] + p[4] + p[5] + p[6]) & 0xff;
  return Uint8Array.from(p);
}
export const AA = {
  status: pin => buildAA55(1, 0, pin),
  power: (on, pin) => buildAA55(3, on ? 1 : 0, pin),
  mode: (m, pin) => buildAA55(2, m, pin), // 1 level, 2 temperature
  value: (v, pin) => buildAA55(4, v, pin), // level or target temperature
  setClock: (minutes, pin) => buildAA55(10, minutes, pin), // 60 * hour + minute
  autoStartStop: (on, pin) => buildAA55(18, on ? 1 : 0, pin), // the panel's RUE mode; state in byte 31
};

// ---------- Fault tables ----------
// Sunster 2.2.000 English strings by board family. The TB10 uses XMZ boards.
export const FAULTS = {
  XMZ: {
    1: ['E-01', 'Voltage anomaly'], 2: ['', 'Low battery'], 3: ['E-03', 'Ignition plug anomaly'],
    4: ['E-04', 'Oil pump anomaly'], 5: ['E-05', 'Overheat protection'], 6: ['E-06', 'Fan anomaly'],
    7: ['E-07', 'Intake air sensor abnormal'], 8: ['E-08', 'Out of fuel, shutdown'],
    9: ['E-09', 'Overheat protection sensor'], 10: ['E-10', 'Second startup failed'], 11: ['E-11', 'CO over limit'],
  },
  TY: {
    1: ['E-01', 'Startup failed'], 2: ['E-02', 'Out of fuel, shutdown'], 3: ['E-03', 'Voltage anomaly'],
    4: ['E-04', 'Exhaust sensor anomaly'], 5: ['E-05', 'Intake sensor anomaly'], 6: ['E-06', 'Oil pump anomaly'],
    7: ['E-07', 'Fan anomaly'], 8: ['E-08', 'Ignition plug anomaly'], 9: ['E-09', 'Overheat protection'],
    10: ['E-10', 'Heater temperature sensor anomaly'], 11: ['E-11', 'CO over limit'], 50: ['', 'Low battery'],
  },
  JW: {
    0: ['E-00', 'Combustion sensor open circuit'], 1: ['E-01', 'Load short circuit'],
    2: ['E-02', 'Supply voltage too high'], 3: ['E-03', 'Supply voltage too low'],
    4: ['E-04', 'Combustion sensor short circuit'], 5: ['E-05', 'Overheat sensor open circuit'],
    6: ['E-06', 'Overheat sensor short circuit'], 8: ['E-08', 'Fuel pump short circuit'],
    13: ['E-13', 'Ignition failure'], 14: ['E-14', 'Combustion flameout'], 18: ['E-18', 'Ignition plug open circuit'],
    19: ['E-19', 'Ignition plug short circuit'], 21: ['E-21', 'Main motor short circuit'],
    25: ['E-25', 'Pressure sensor voltage too low'], 26: ['E-26', 'Pressure sensor voltage too high'],
    27: ['E-27', 'Heater overheating'], 29: ['E-29', 'Main motor not rotating'],
    32: ['E-32', 'Heater control abnormal (switch, controller or harness)'],
  },
  // AirHeaterBLE AA55 table (code numbers differ from the LCD E-numbers).
  AA55: {
    1: ['', 'Startup failure'], 2: ['', 'Lack of fuel'], 3: ['', 'Supply voltage overrun'], 4: ['', 'Outlet sensor fault'],
    5: ['', 'Inlet sensor fault'], 6: ['', 'Fuel pump fault'], 7: ['', 'Fan fault'], 8: ['', 'Ignition unit fault'],
    9: ['', 'Overheating'], 10: ['', 'Overheat sensor fault'], 11: ['', 'CO warning'], 50: ['', 'Low battery'],
  },
};

// Plain-English meaning and first checks, keyed by what the fault is about.
// These are general diesel-heater troubleshooting notes, not Sunster's words.
const ADVICE = [
  [/CO/i, 'The CO remote measured carbon monoxide above its limit and shut the heater down. Get fresh air in right away, and get out if anyone feels headache, dizziness or nausea. Do not restart until you have found the cause (exhaust leak, exhaust blowing back aboard, blocked intake).', 'danger'],
  [/fuel|flameout/i, 'The flame went out. Usually an empty tank, air in the fuel line, a blocked filter or a kinked line. Refill and let it prime.', 'warn'],
  [/low battery|voltage too low/i, 'Supply voltage dropped too low. Check the battery and the cable and plug at the heater.', 'warn'],
  [/voltage/i, 'Supply voltage outside the range the board accepts (too low or too high). Check battery voltage at the heater, the cable and the plug.', 'warn'],
  [/ignition plug|ignition unit/i, 'The glow plug circuit is open, shorted or not heating. Check its connector; a carboned or failed plug is common.', 'warn'],
  [/startup|ignition failure/i, 'It tried to light and failed twice. Most often fuel not reaching it (empty, air in the line), or a carboned glow plug or chamber.', 'warn'],
  [/pump/i, 'The fuel pump circuit is open or shorted. Check the pump connector and wire.', 'warn'],
  [/overheat protection$|overheating/i, 'The case got too hot and it shut down. Look for a blocked air intake or outlet, or kinked ducting.', 'warn'],
  [/sensor/i, 'One of its temperature sensors reads open or shorted. Usually a connector or a failed sensor.', 'warn'],
  [/fan|motor/i, 'The blower motor is not turning at the speed it expects. Check for a blockage at the fan or a loose connector.', 'warn'],
];

// Manual's causes and checks for the TB10pro (XMZ boards), for the Help table.
export const MANUAL_CHECKS = {
  1: 'Supply voltage outside range (12 V system: 9-18 V). Check the power supply and the main harness plug.',
  2: 'Battery or supply voltage low. Check the supply under load.',
  3: 'Check the glow plug connector. Replace the glow plug if it is bad, or the main board if that is.',
  4: 'Check the fuel pump plug and harness for a break. Replace the pump if it is bad.',
  5: 'Clear anything blocking the air intake or the hot-air outlet, including kinked ducting.',
  6: 'Check for a jammed fan wheel, a loose plug, or the fan wheel\'s sensor magnet. Replace the fan or board if bad.',
  7: 'Air intake sensor fault. The manual says replace the main board if it is faulty.',
  8: 'Fuel ran low or the flame went out. Refill. If the tank wasn\'t empty: air in the fuel line (loose clamp or fitting), a clogged filter, or wind blowing back into the exhaust.',
  9: 'Check the overheat sensor connector. Replace the sensor or board if bad.',
  10: 'Two ignition attempts failed. Check the fuel pump ticks, and that the fuel line isn\'t waxed (cold), blocked or full of air. Carboned glow plug is next.',
  11: 'CO above limit. Open up and get out of the space now. Don\'t restart until you have found the cause (exhaust leak or exhaust blowing back aboard).',
};

export function describeFault(family, code) {
  if (!code && family !== 'JW') return null;
  const row = (FAULTS[family] || {})[code];
  if (!row) return { code, family, label: `Unknown fault code ${code}`, title: `Fault ${code}`, advice: 'This code is not in the tables I have. Note the code and what the wired display shows.', level: 'warn' };
  const [e, name] = row;
  const a = ADVICE.find(([re]) => re.test(name));
  return { code, family, label: e ? `${e} ${name}` : name, title: name, eCode: e, advice: a ? a[1] : '', level: a ? a[2] : 'warn' };
}

// ---------- Status parsing ----------
// CBFF / FEAA 80/00 status (47 bytes). Same offsets in both.
export function parseSunsterStatus(b) {
  const display = b[15], detail = b[16];
  let code = display & 0x3f, family = ['XMZ', 'TY', 'DD1', 'DD2'][display >> 6];
  if (detail >= 128) { code = display; family = { 128: 'XMZ', 129: 'TY', 130: 'JW' }[detail] || 'unknown'; }
  if (family === 'JW' && code === 33) code = 0;
  const runMode = b[11];
  // Temperatures come in Celsius. Byte 17 is the unit the heater's display is
  // set to; the Sunster app converts for display (its 60.8 F is exactly 16 C).
  const heaterF = (b[17] & 0x0f) === 1;
  const co = u16(b, 27) / 10;
  const s = {
    protocol: 'Sunster V2.1',
    mainboard: b[8],
    runState: b[10],
    running: [2, 5, 6].includes(b[10]),
    runStep: b[14],
    mode: { 1: 'level', 2: 'temperature', 3: 'ventilation', 4: 'max' }[runMode] || 'off',
    rawMode: runMode,
    param: b[12],
    gear: b[13],
    level: null, target: null,
    heaterF,
    unitF: false, // unit of cabin and case values below
    cabin: s16(b, 18),
    altitude: u16(b, 21) / (b[2] === 1 ? 1 : 10),
    altFeet: (b[20] & 0x0f) % 2 === 1,
    volts: u16(b, 23) / 10,
    caseTemp: s16(b, 25) / 10,
    coPpm: co < 6553 ? co : null,
    tankSetting: b[36] === 255 ? null : b[36],
    pumpSetting: b[37] === 255 || b[37] === 20 || b[37] === 21 ? null : b[37],
    hw: u16(b, 30) || null,
    sw: u16(b, 32) || null,
    faultCode: code, faultFamily: family, faultRaw: [display, detail],
  };
  if (runMode === 1 || runMode === 3) s.level = clamp(b[12], 1, 10);
  else if (runMode === 2) { s.target = b[12]; s.level = clamp(b[13], 1, 10); }
  // Target: the heater accepts 8-36 C or 46-97 F, so the number itself says which.
  if (s.target != null) { s.targetF = s.target > 40; s.targetC = s.targetF ? (s.target - 32) * 5 / 9 : s.target; }
  else if (runMode === 4) s.level = b[13] >= 1 && b[13] <= 10 ? b[13] : null;
  s.fault = describeFault(family, code);
  return s;
}
const clamp = (v, a, z) => Math.max(a, Math.min(z, v));
const plausible = s => s.volts >= 0 && s.volts < 100 && Math.abs(s.cabin) < 500;

// AA55 / AA66 (AirHeaterBLE). Encrypted variants are 48 bytes XORed with "password".
function parseAA(b, encrypted) {
  const aa66 = b[1] === 0x66;
  const s = { protocol: (aa66 ? 'AA66' : 'AA55') + (encrypted ? ' encrypted' : ''), runState: b[3], running: b[3] === 1, runStep: b[5] };
  s.faultCode = encrypted && aa66 ? b[35] : b[4];
  s.faultFamily = aa66 ? 'XMZ' : 'AA55';
  if (encrypted && aa66) {
    const raw = b[35];
    s.faultCode = raw & 0x3f; s.faultFamily = ['XMZ', 'JW', 'unknown', 'unknown'][raw >> 6];
    if (b.length > 44 && b[44] === 6) { s.faultFamily = 'TWX'; s.faultCode = raw; }
    s.faultRaw = [raw];
  }
  const m = b[8];
  s.mode = m === 1 ? 'level' : m === 2 ? 'temperature' : 'off';
  if (encrypted) {
    s.unitF = false; s.heaterF = aa66 && b[27] === 1;
    s.target = b[9];
    // Byte 10 is the level setting. In temperature mode the heater picks its own
    // output and doesn't report it (byte 10 stayed 1 at both 46 F and 77 F targets).
    s.level = m === 2 ? null : clamp(b[10], 1, 10);
    s.volts = (256 * b[11] + b[12]) / 10;
    s.caseTemp = (256 * b[13] + b[14]) << 16 >> 16;
    s.cabin = ((256 * b[32] + b[33]) << 16 >> 16) / 10;
    s.coPpm = b.length > 39 && b[37] === 1 ? (b[38] << 8) | b[39] : null;
    s.tankSetting = aa66 && b[28] !== 255 ? b[28] : null; // index: 1 = 5 L, 2 = 10 L ...
    s.pumpSetting = aa66 && ![20, 21, 255].includes(b[29]) ? b[29] : null; // 0 16, 1 22, 2 28, 3 32 microlitre pump
    s.rawMode = m; s.param = b[9];
    // Heater clock and its single timer slot (bytes 19-25); auto start/stop (31).
    s.clockMin = ((b[19] << 8) | b[20]) < 1440 ? (b[19] << 8) | b[20] : null;
    if (b[25] === 0 || b[25] === 1) s.timer = { start: (b[21] << 8) | b[22], dur: (b[23] << 8) | b[24], on: b[25] === 1 };
    if (aa66 && (b[31] === 0 || b[31] === 1)) s.autoStartStop = b[31] === 1;
    s.altitude = ((b[6] << 8) | b[7]) / 10;
  } else {
    s.unitF = false;
    if (m === 1) s.level = b[9]; else { s.target = m === 2 ? b[9] : null; s.level = b[10] + 1; }
    s.volts = u16(b, 11) / 10;
    s.caseTemp = s16(b, 13);
    s.cabin = aa66 ? b[15] : s16(b, 15);
    s.coPpm = null;
  }
  if (s.mode === 'level') s.target = null;
  s.phase = AA_PHASES[s.runStep] || null;
  if (s.target != null) { s.targetF = s.target > 40; s.targetC = s.targetF ? (s.target - 32) * 5 / 9 : s.target; }
  s.fault = describeFault(s.faultFamily, s.faultCode);
  return s;
}

// AirHeaterBLE running step (byte 5).
export const AA_PHASES = { 0: 'Standby', 1: 'Self-test', 2: 'Igniting', 3: 'Running', 4: 'Cooling down', 6: 'Fan only' };

// Classify one complete notification. Returns {kind, ...}.
//   kind: 'status' | 'locked' | 'handshake' | 'ack' | 'unknown'
export function classify(b, mac) {
  if (b.length >= 2 && b[0] === 0xaa && b[1] === 0x77) {
    if (b.length >= 3 && b[2] === 0x0a) return { kind: 'unknown', why: 'air-conditioner frame' };
    return { kind: 'locked' };
  }
  const f = decodeFeaa(b, mac);
  if (f) {
    const p = f.pkt, c1 = p[6], c2 = p[7];
    if (c1 === 0x86 && c2 === 0x00) return { kind: 'handshake', ok: p.length > 8 && p[8] === 0x01, encrypted: f.encrypted };
    if (p.length >= 46 && ((c1 === 0x80 && c2 === 0x00) || (c1 === 0x81 && c2 <= 2))) {
      const s = parseSunsterStatus(p);
      if (plausible(s)) return { kind: 'status', status: s, encrypted: f.encrypted };
    }
    return { kind: 'ack', cmd: [c1, c2], encrypted: f.encrypted };
  }
  if (b.length >= 46) {
    if (b[0] === 0xcb && b[1] === 0xff) { const s = parseSunsterStatus(b); if (plausible(s)) return { kind: 'status', status: s, encrypted: false }; }
    if (mac) {
      const d = xorV21(b, mac);
      if (d[0] === 0xcb && d[1] === 0xff) { const s = parseSunsterStatus(d); if (plausible(s)) return { kind: 'status', status: s, encrypted: true }; }
    }
  }
  if (b.length >= 18 && b[0] === 0xaa && (b[1] === 0x55 || b[1] === 0x66) && b.length <= 20) {
    return { kind: 'status', status: parseAA(b, false), aa: true };
  }
  if (b.length >= 48) {
    const d = xorAA(b);
    if (d[0] === 0xaa && (d[1] === 0x55 || d[1] === 0x66)) return { kind: 'status', status: parseAA(d, true), aa: true };
  }
  return { kind: 'unknown' };
}
