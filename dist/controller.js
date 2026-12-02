export const limits = Object.freeze({ drain: 40, target: 90, overflow: 95, heaterMin: 50, recover: 92 });
export const normal = Object.freeze({ ph: 7.2, turbidity: 7, temperature: 27.5, level: 87 });
export const actuators = Object.freeze(['drain', 'refill', 'heater', 'fan', 'alarm']);
const clip = (value, min, max) => Math.max(min, Math.min(max, value));
const rise = (value, from, to) => clip((value - from) / (to - from), 0, 1);
const band = (value, a, b, c, d) => Math.min(rise(value, a, b), 1 - rise(value, c, d));
const blank = () => ({ drain: 0, refill: 0, heater: 0, fan: 0, alarm: 0 });

function centroid(strengths) {
  let weight = 0;
  let area = 0;
  for (let point = 0; point <= 100; point++) {
    const membership = Math.max(
      Math.min(strengths[0], 1 - rise(point, 10, 40)),
      Math.min(strengths[1], band(point, 25, 48, 52, 75)),
      Math.min(strengths[2], rise(point, 55, 83))
    );
    area += membership;
    weight += point * membership;
  }
  return area ? weight / area : 0;
}

function demand(strength) {
  return strength ? Math.round(centroid([0, 1 - strength, strength]) * strength) : 0;
}

export function fuzzy(values, previousLevel = values.level) {
  const { ph, turbidity, temperature, level } = values;
  const neutral = band(ph, 6.1, 6.9, 7.55, 8.65);
  const extreme = Math.max(1 - rise(ph, 5.8, 6.65), rise(ph, 8.05, 8.8));
  const dirty = rise(turbidity, 30, 62);
  const medium = band(turbidity, 9, 22, 37, 65);
  const clear = 1 - rise(turbidity, 9, 26);
  const kga = centroid([Math.min(clear, neutral), Math.min(medium, neutral), Math.max(dirty, extreme)]);
  const error = limits.target - level;
  const slowdown = rise(level - previousLevel, 0.1, 2.8);
  const far = rise(error, 12, 30);
  const refill = error > 0 ? Math.round(clip(centroid([
    Math.max(1 - rise(error, 2, 13), slowdown * 0.7),
    band(error, 4, 14, 24, 36), Math.max(0, far - slowdown * 0.25)
  ]), 10, 100)) : 0;
  const heater = demand(1 - rise(temperature, 23.5, 27));
  const fan = demand(rise(temperature, 28, 33));
  return { kga: Math.round(kga), refill, heater, fan };
}

export function nextControl(previous, values, { mode = 'AUTO', manual = {}, tick = 0 } = {}) {
  const previousLevel = previous?.level ?? values.level;
  const f = fuzzy(values, previousLevel);
  const result = { ...values, kga: f.kga, demand: { refill: f.refill, heater: f.heater, fan: f.fan },
    state: previous?.mode === mode ? previous.state : 'IDLE', mode, outputs: blank(),
    cycleAt: previous?.cycleAt ?? tick, highCount: previous?.highCount ?? 0,
    cooldown: previous?.cooldown ?? 0, warning: '', reason: '' };
  const raw = values.rawLevel ?? values.level;
  const low = Math.min(raw, values.level);
  const high = Math.max(raw, values.level);
  result.cooldown = Math.max(0, result.cooldown - 1);
  result.highCount = f.kga >= 60 ? result.highCount + 1 : 0;
  const invalid = values.valid === false || ![values.ph, values.turbidity, values.temperature, raw].every(Number.isFinite);
  const overflow = high >= limits.overflow;
  const expiry = ['DRAIN', 'REFILL'].includes(result.state) && tick - result.cycleAt >= 180;
  const latchedTimeout = result.state === 'ALARM' && previous?.reason === 'TIMEOUT';
  if (invalid || overflow || expiry || latchedTimeout ||
      (result.state === 'ALARM' && previous?.reason === 'OVERFLOW' && high >= limits.recover)) {
    result.state = 'ALARM';
    result.reason = invalid ? 'SENSOR' : overflow ? 'OVERFLOW' : expiry || latchedTimeout ? 'TIMEOUT' : 'OVERFLOW';
    result.outputs.alarm = 100;
    return result;
  }
  if (result.state === 'ALARM') result.state = 'IDLE';
  result.warning = values.temperature < 24 || values.temperature > 30 ? 'SUHU' : '';
  const setState = (state) => {
    if (result.state !== state) result.cycleAt = tick;
    result.state = state;
  };
  if (mode === 'MANUAL') {
    const drain = Boolean(manual.drain) && low > limits.drain;
    const refill = Boolean(manual.refill) && high < limits.overflow && !drain;
    setState(drain ? 'DRAIN' : refill ? 'REFILL' : 'IDLE');
    result.outputs.drain = drain ? 100 : 0;
    result.outputs.refill = refill ? 100 : 0;
    result.outputs.heater = manual.heater && low >= limits.heaterMin ? 100 : 0;
    result.outputs.fan = manual.fan && !result.outputs.heater ? 100 : 0;
    result.outputs.alarm = manual.alarm || result.warning ? 100 : 0;
    return result;
  }
  const oldState = result.state;
  if (oldState === 'IDLE' && low <= limits.drain + 2) setState('REFILL');
  else if (oldState === 'IDLE' && !result.cooldown && result.highCount >= 2) setState('DRAIN');
  else if (oldState === 'DRAIN' && low <= limits.drain) setState('REFILL');
  else if (oldState === 'REFILL' && high >= limits.target) {
    setState('IDLE');
    result.cooldown = 30;
    result.highCount = 0;
  }
  if (result.state === 'DRAIN' && low > limits.drain) result.outputs.drain = 100;
  if (result.state === 'REFILL' && high < limits.target) result.outputs.refill = f.refill;
  result.outputs.heater = low >= limits.heaterMin ? f.heater : 0;
  result.outputs.fan = f.fan;
  result.outputs.alarm = result.warning ? 100 : 0;
  return result;
}

export const presets = Object.freeze([
  { id: 'S1', name: 'Kondisi normal', values: normal },
  { id: 'S2', name: 'Air keruh', values: { ...normal, turbidity: 80 } },
  { id: 'S3', name: 'pH asam', values: { ...normal, ph: 5.8, turbidity: 30 } },
  { id: 'S4', name: 'pH basa', values: { ...normal, ph: 8.8, turbidity: 30 } },
  { id: 'S5', name: 'Uji batas air', values: { ...normal, level: 40 } },
  { id: 'S6', name: 'Keruh dan asam', values: { ...normal, turbidity: 70, ph: 5.9 } },
  { id: 'S7', name: 'Suhu ekstrem', values: { ...normal, temperature: 20 } },
]);

export function nextWater(values, state) {
  const output = state.outputs;
  const moved = { ...values, level: clip(values.level - output.drain * 0.044 + output.refill * 0.044, 0, 100) };
  if (output.refill) {
    const mixed = Math.min(0.16, output.refill / 510);
    moved.turbidity += (normal.turbidity - values.turbidity) * mixed;
    moved.ph += (normal.ph - values.ph) * mixed;
  }
  moved.temperature = clip(values.temperature + output.heater * 0.0009 - output.fan * 0.0008, 0, 45);
  return moved;
}
