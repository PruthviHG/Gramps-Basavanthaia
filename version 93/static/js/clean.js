// Audio cleanup DSP: hum / rumble filters, steady-noise reduction, silence shortening, loudness normalising.
// Pure functions on Float32Array channels, so they run in the browser and in Node tests.

/* ---------------------------------------------------------------- biquad filters (RBJ cookbook) */
function coef(type, f0, sr, q = 0.7071, gainDb = 0) {
  const w = 2 * Math.PI * f0 / sr, c = Math.cos(w), s = Math.sin(w), al = s / (2 * q), A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'highpass') { b0 = (1 + c) / 2; b1 = -(1 + c); b2 = (1 + c) / 2; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
  else if (type === 'notch') { b0 = 1; b1 = -2 * c; b2 = 1; a0 = 1 + al; a1 = -2 * c; a2 = 1 - al; }
  else if (type === 'peaking') { b0 = 1 + al * A; b1 = -2 * c; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * c; a2 = 1 - al / A; }
  else if (type === 'highshelf') {
    const t = 2 * Math.sqrt(A) * al;
    b0 = A * ((A + 1) + (A - 1) * c + t); b1 = -2 * A * ((A - 1) + (A + 1) * c); b2 = A * ((A + 1) + (A - 1) * c - t);
    a0 = (A + 1) - (A - 1) * c + t; a1 = 2 * ((A - 1) - (A + 1) * c); a2 = (A + 1) - (A - 1) * c - t;
  } else throw new Error('filter type');
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}
export function biquad(x, [b0, b1, b2, a1, a2]) {
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x[i]; y2 = y1; y1 = v; y[i] = v;
  }
  return y;
}
export const highpass = (x, sr, f = 80) => biquad(biquad(x, coef('highpass', f, sr)), coef('highpass', f, sr));
export function removeHum(x, sr, base = 50) {
  let y = x;
  for (let k = 1; k <= 4; k++) if (base * k < sr / 2 - 200) y = biquad(y, coef('notch', base * k, sr, 30));
  return y;
}

/* ---------------------------------------------------------------- loudness (ITU-R BS.1770 / EBU R128) */
function kWeight(x, sr) { return biquad(biquad(x, coef('highshelf', 1681.97, sr, 0.7072, 3.9998)), coef('highpass', 38.135, sr, 0.5003)); }
/** Integrated loudness in LUFS of one or more channels (equal weights). Returns -Infinity for silence. */
export function loudness(channels, sr) {
  const kw = channels.map(c => kWeight(c, sr));
  const block = Math.round(0.4 * sr), hop = Math.round(0.1 * sr), n = channels[0].length;
  const ms = [];
  for (let s = 0; s + block <= n; s += hop) {
    let sum = 0;
    for (const c of kw) { let e = 0; for (let i = s; i < s + block; i++) e += c[i] * c[i]; sum += e / block; }
    ms.push(sum);
  }
  if (!ms.length) { let sum = 0; for (const c of kw) { let e = 0; for (let i = 0; i < n; i++) e += c[i] * c[i]; sum += e / Math.max(1, n); } ms.push(sum); }
  const lk = v => -0.691 + 10 * Math.log10(v);
  const abs = ms.filter(v => lk(v) > -70);
  if (!abs.length) return -Infinity;
  const rel = lk(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
  const gated = abs.filter(v => lk(v) > rel);
  return lk(gated.reduce((a, b) => a + b, 0) / gated.length);
}
export function peakDb(channels) { let p = 0; for (const c of channels) for (let i = 0; i < c.length; i++) { const a = Math.abs(c[i]); if (a > p) p = a; } return p > 0 ? 20 * Math.log10(p) : -Infinity; }

/** Apply gain, then a smooth limiter so peaks stay under `ceilingDb`. */
export function applyGainLimited(channels, gainDb, ceilingDb = -1) {
  const g = Math.pow(10, gainDb / 20), ceil = Math.pow(10, ceilingDb / 20), knee = ceil * 0.8;
  return channels.map(c => {
    const o = new Float32Array(c.length);
    for (let i = 0; i < c.length; i++) {
      let v = c[i] * g; const a = Math.abs(v);
      if (a > knee) v = Math.sign(v) * (knee + (ceil - knee) * Math.tanh((a - knee) / (ceil - knee)));
      o[i] = v;
    }
    return o;
  });
}
export function normalizeLoudness(channels, sr, targetLufs, ceilingDb = -1) {
  const cur = loudness(channels, sr);
  if (!Number.isFinite(cur)) return { channels, before: cur, after: cur, gainDb: 0 };
  const gainDb = Math.max(-30, Math.min(30, targetLufs - cur));
  const out = applyGainLimited(channels, gainDb, ceilingDb);
  return { channels: out, before: cur, after: loudness(out, sr), gainDb };
}

/* ---------------------------------------------------------------- silence shortening */
/** Shorten silences longer than `minSilence` seconds down to `keep` seconds (with short crossfades). */
export function shortenSilence(channels, sr, { thresholdDb = -45, minSilence = 0.6, keep = 0.25, trimEnds = true } = {}) {
  const n = channels[0].length, win = Math.max(1, Math.round(sr * 0.02)), thr = Math.pow(10, thresholdDb / 20);
  const frames = Math.ceil(n / win), quiet = new Uint8Array(frames);
  for (let f = 0; f < frames; f++) {
    let m = 0; const s = f * win, e = Math.min(n, s + win);
    for (const c of channels) for (let i = s; i < e; i++) { const a = Math.abs(c[i]); if (a > m) m = a; }
    quiet[f] = m < thr ? 1 : 0;
  }
  const keepF = Math.max(1, Math.round(keep * sr / win)), minF = Math.max(2, Math.round(minSilence * sr / win));
  const cuts = [];                                     // [startFrame, endFrame) to remove
  for (let f = 0; f < frames;) {
    if (!quiet[f]) { f++; continue; }
    let g = f; while (g < frames && quiet[g]) g++;
    const atStart = f === 0, atEnd = g === frames, len = g - f;
    if (trimEnds && (atStart || atEnd) && len > 1) cuts.push(atStart && atEnd ? [f, g] : atStart ? [f, Math.max(f, g - Math.min(len, 2))] : [Math.min(g, f + 2), g]);
    else if (len >= minF && len > keepF) cuts.push([f + (keepF >> 1), g - (keepF - (keepF >> 1))]);
    f = g;
  }
  if (!cuts.length) return { channels, removed: 0 };
  let removed = 0; for (const [a, b] of cuts) removed += Math.max(0, Math.min(n, b * win) - a * win);      // the last frame can be shorter than the others
  const fade = Math.min(Math.round(sr * 0.008), win);
  const out = channels.map(() => new Float32Array(Math.max(1, n - removed) + win));
  let o = 0, pos = 0;
  const copy = (s, e) => { for (let k = 0; k < channels.length; k++) out[k].set(channels[k].subarray(s, e), o); o += e - s; };
  for (const [a, b] of cuts) {
    const s = a * win, e = Math.min(n, b * win);
    copy(pos, s);
    for (let k = 0; k < out.length; k++) for (let i = 1; i <= fade && o - i >= 0; i++) out[k][o - i] *= i / (fade + 1);   // fade out before the cut
    pos = e;
  }
  copy(pos, n);
  return { channels: out.map(c => c.subarray(0, o)), removed: removed / sr };
}

/* ---------------------------------------------------------------- steady noise reduction (spectral subtraction) */
const N = 2048, HOP = 512;
const HANN = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
const COS = new Float32Array(N / 2).map((_, i) => Math.cos((2 * Math.PI * i) / N)), SIN = new Float32Array(N / 2).map((_, i) => -Math.sin((2 * Math.PI * i) / N));
const REV = (() => { const r = new Uint16Array(N); const bits = Math.log2(N); for (let i = 0; i < N; i++) { let x = i, y = 0; for (let b = 0; b < bits; b++) { y = (y << 1) | (x & 1); x >>= 1; } r[i] = y; } return r; })();
function fft(re, im, inv = false) {
  for (let i = 0; i < N; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  const sg = inv ? -1 : 1;
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let i = 0; i < N; i += size) for (let j = 0, k = 0; j < half; j++, k += step) {
      const a = i + j, b = a + half, tr = re[b] * COS[k] - sg * im[b] * SIN[k], ti = sg * re[b] * SIN[k] + im[b] * COS[k];
      re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
    }
  }
  if (inv) for (let i = 0; i < N; i++) { re[i] /= N; im[i] /= N; }
}
/** strength 0..1. The noise profile is learned from the quietest parts of the recording itself. */
export async function reduceNoise(x, strength = 0.5, onProgress, yieldFn) {
  const n = x.length, frames = Math.max(0, Math.floor((n - N) / HOP) + 1);
  if (frames < 8 || strength <= 0) return x;
  const energies = new Float32Array(frames);
  for (let f = 0; f < frames; f++) { let e = 0; const s = f * HOP; for (let i = 0; i < N; i += 4) e += x[s + i] * x[s + i]; energies[f] = e; }
  const order = Array.from(energies.keys()).sort((a, b) => energies[a] - energies[b]);
  const take = Math.max(4, Math.floor(frames * 0.1));
  const noise = new Float32Array(N / 2 + 1), re = new Float32Array(N), im = new Float32Array(N);
  for (let t = 0; t < take; t++) {
    const s = order[t] * HOP;
    for (let i = 0; i < N; i++) { re[i] = x[s + i] * HANN[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) noise[k] += Math.hypot(re[k], im[k]) / take;
  }
  const alpha = 1 + strength * 2.2, floor = 0.08 + (1 - strength) * 0.22;
  const out = new Float32Array(n), norm = new Float32Array(n);
  const prevGain = new Float32Array(N / 2 + 1).fill(1);
  for (let f = 0; f < frames; f++) {
    const s = f * HOP;
    for (let i = 0; i < N; i++) { re[i] = x[s + i] * HANN[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k <= N / 2; k++) {
      const mag = Math.hypot(re[k], im[k]) + 1e-12;
      let g = Math.max(floor, (mag - alpha * noise[k]) / mag);
      g = 0.6 * g + 0.4 * prevGain[k];                    // smooth over time: fewer "watery" artefacts
      prevGain[k] = g;
      re[k] *= g; im[k] *= g;
      if (k > 0 && k < N / 2) { re[N - k] = re[k]; im[N - k] = -im[k]; }
    }
    fft(re, im, true);
    for (let i = 0; i < N; i++) { out[s + i] += re[i] * HANN[i]; norm[s + i] += HANN[i] * HANN[i]; }
    if (f % 200 === 0) { onProgress?.(f / frames); if (yieldFn) await yieldFn(); }
  }
  for (let i = 0; i < n; i++) out[i] = norm[i] > 1e-3 ? out[i] / norm[i] : x[i];
  return out;
}

/* ---------------------------------------------------------------- studio voice finish */
/** Voice "studio" chain: clear mud, add presence and air, then gentle even-ing compression with make-up gain. */
export function studioVoice(x, sr) {
  let y = biquad(x, coef('peaking', 250, sr, 1.0, -2.0));       // less boxiness
  y = biquad(y, coef('peaking', 3200, sr, 0.9, 2.5));            // clarity / presence
  y = biquad(y, coef('highshelf', 9000, sr, 0.7, 1.5));          // a little air
  // soft-knee compressor: ratio 2.5:1 above −24 dB, 8 ms attack, 140 ms release
  const th = -24, ratio = 2.5, aA = Math.exp(-1 / (0.008 * sr)), aR = Math.exp(-1 / (0.14 * sr));
  const out = new Float32Array(y.length);
  let env = 0;
  for (let i = 0; i < y.length; i++) {
    const a = Math.abs(y[i]);
    env = a > env ? aA * env + (1 - aA) * a : aR * env + (1 - aR) * a;
    const db = env > 1e-6 ? 20 * Math.log10(env) : -120;
    const over = db - th, red = over > 0 ? over * (1 - 1 / ratio) : 0;
    out[i] = y[i] * Math.pow(10, -red / 20) * 1.4;                 // ≈ +3 dB make-up
  }
  return out;
}
