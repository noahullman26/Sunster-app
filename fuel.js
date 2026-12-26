// Fuel estimate. The heater reports no tank level and no pump rate over
// Bluetooth, so this counts fuel from the burn level and time, and learns a
// correction factor from what you actually pour in at each refill.
//
// Pure logic plus a tiny storage wrapper; tested in tests/fuel.test.mjs.

export const DEFAULTS = {
  tankL: 5.0,
  // Manual: 0.16 to 0.45 L/h for the TB10pro. Spread evenly over levels 1-10.
  rates: Array.from({ length: 10 }, (_, i) => +(0.16 + (0.45 - 0.16) * i / 9).toFixed(3)),
  maxRate: 0.50, // "strong heat" / Max mode, a guess until calibrated
  lowWarnL: 1.0,
  maxGapH: 18, // longer gaps than this are not filled in
};

export function newState(cfg = DEFAULTS) {
  return {
    cfg: structuredClone(cfg),
    factor: 1.0, // learned: real burn / table burn
    fills: [], // {t, addedL, estUsedL, factor}
    usedL: 0, // estimated since last fill (already multiplied by factor)
    assumedL: 0, // part of usedL counted across gaps when the app was not connected
    filledAt: null,
    last: null, // {t, rate} last time we saw the heater
    // Learned average burn in thermostat mode, by how far the target is above
    // the outside temperature (3 C bins). {bin: {h, l}}
    model: {},
  };
}

// Table rate (L/h) for a status, before the learned factor.
export function tableRate(st, cfg) {
  if (!st || !st.running) return 0;
  if (st.mode === 'ventilation') return 0;
  // Where the heater reports its phase, only burning phases use fuel.
  if (st.phase === 'Igniting') return cfg.rates[0];
  if (st.phase && st.phase !== 'Running') return 0; // self-test, cooling down, standby (auto waiting), fan only
  if (st.mode === 'max') return cfg.maxRate;
  const lvl = st.level;
  if (!lvl) return cfg.rates[4];
  return cfg.rates[Math.max(1, Math.min(10, lvl)) - 1];
}

// Conditions bin for thermostat mode: (target - outside) in 3 C steps.
export function condBin(status, outsideC) {
  if (!status || status.mode !== 'temperature' || outsideC == null || status.targetC == null) return null;
  const targetC = status.targetC;
  return String(Math.round((targetC - outsideC) / 3));
}

// Feed every status. Integrates between samples. When the gap since the last
// sample is long (app closed, out of range), it fills the gap with the average
// of the rate before and after, and keeps that part separately as "assumed".
export function observe(s, status, now = Date.now(), outsideC = null) {
  const rate = tableRate(status, s.cfg) * s.factor;
  if (s.last) {
    const dtH = (now - s.last.t) / 3.6e6;
    if (dtH > 0) {
      const gap = dtH > 2 / 60; // more than 2 minutes without a status
      if (!gap) {
        const l = ((s.last.rate + rate) / 2) * dtH;
        s.usedL += l;
        const bin = status && status.running ? condBin(status, outsideC) : null;
        if (bin != null) {
          const m = (s.model ||= {})[bin] ||= { h: 0, l: 0 };
          // Stored before the learned factor so later learning still applies.
          m.h += dtH; m.l += l / s.factor;
        }
      }
      else if (dtH <= s.cfg.maxGapH) {
        const add = ((s.last.rate + rate) / 2) * dtH;
        s.usedL += add; s.assumedL += add;
      }
    }
  }
  s.last = { t: now, rate };
  return rate;
}

// Call when the connection drops, so the gap is anchored at the drop.
export function markDisconnected(s, now = Date.now()) {
  if (s.last) s.last.t = Math.min(s.last.t, now);
}

export function remaining(s) {
  return Math.max(0, s.cfg.tankL - s.usedL);
}
// Forecast burn rate for the hours ahead. In thermostat mode the heater picks
// its own gear, so the current gear is a poor guide; use what it averaged
// before under similar conditions, once there is at least an hour of it.
export function forecast(s, status, outsideC = null) {
  const now = tableRate(status, s.cfg) * s.factor;
  const bin = condBin(status, outsideC);
  if (bin != null && status.running) {
    const m = s.model || {};
    const near = [bin, String(+bin - 1), String(+bin + 1)].map(k => m[k]).filter(x => x && x.h >= 1);
    if (near.length) {
      const h = near.reduce((a, x) => a + x.h, 0), l = near.reduce((a, x) => a + x.l, 0);
      return { rate: (l / h) * s.factor, basis: 'history', hours: h };
    }
  }
  return { rate: now, basis: 'current', hours: 0 };
}
export function hoursLeft(s, status = null, outsideC = null) {
  const f = status ? forecast(s, status, outsideC) : { rate: s.last ? s.last.rate : 0 };
  return f.rate > 0 ? remaining(s) / f.rate : null;
}

// Refill. addedL = what you actually poured in (null if you don't know).
// toFull = you filled it to the top. Learns only from a fill to the top with a
// known amount, after a meaningful burn (>= 0.5 L estimated).
export function refill(s, { addedL = null, toFull = true } = {}, now = Date.now()) {
  const est = s.usedL;
  let learned = null;
  if (toFull && addedL != null && addedL > 0 && est >= 0.5) {
    const obs = s.factor * (addedL / est);
    // Blend so one odd fill (spill, not quite full) doesn't swing it too far.
    const next = 0.5 * s.factor + 0.5 * obs;
    s.factor = Math.max(0.3, Math.min(3, next));
    learned = s.factor;
  }
  s.fills.push({ t: now, addedL, estUsedL: +est.toFixed(3), factor: +s.factor.toFixed(3) });
  if (s.fills.length > 60) s.fills.shift();
  if (toFull) { s.usedL = 0; s.assumedL = 0; }
  else if (addedL != null) { s.usedL = Math.max(0, s.usedL - addedL); s.assumedL = Math.min(s.assumedL, s.usedL); }
  s.filledAt = now;
  return learned;
}

// Storage
const KEY = 'sunster.fuel.v1';
export function load(store = globalThis.localStorage) {
  try {
    const raw = store && store.getItem(KEY);
    if (raw) {
      const s = JSON.parse(raw);
      const base = newState();
      return { ...base, ...s, cfg: { ...base.cfg, ...s.cfg } };
    }
  } catch (e) { /* fall through */ }
  return newState();
}
export function save(s, store = globalThis.localStorage) {
  try { store && store.setItem(KEY, JSON.stringify(s)); } catch (e) { /* storage full or blocked */ }
}
