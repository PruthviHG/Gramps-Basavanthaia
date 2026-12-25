// Smart background-music mixing: find where the voice speaks and where it pauses, then ride the music
// level so it sits low under the words and swells in the breaks. Pure functions, no page needed.
const HOP = 0.01;

export function frameDb(mono, sr) {
  const hop = Math.round(sr * HOP), win = Math.round(sr * 0.025);
  const n = Math.ceil(mono.length / hop);
  const pre = new Float64Array(mono.length + 1);
  for (let i = 0; i < mono.length; i++) pre[i + 1] = pre[i] + mono[i] * mono[i];
  const out = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    const c = f * hop + (hop >> 1), a = Math.max(0, c - (win >> 1)), b = Math.min(mono.length, c + (win >> 1));
    const ms = b > a ? (pre[b] - pre[a]) / (b - a) : 0;
    out[f] = 10 * Math.log10(ms + 1e-12);
  }
  return out;
}

const pct = (arr, p) => { const s = Float32Array.from(arr).sort(); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

// Speech / pause mask per 10 ms frame. A pause only counts as a break when it lasts at least `minBreak` seconds,
// so the little gaps between words never make the music pump.
export function detectSpeech(db, { minBreak = 0.45 } = {}) {
  const n = db.length, mask = new Uint8Array(n);
  if (!n) return { mask, floor: -90, level: -90, thr: -90 };
  const floor = pct(db, 0.1), top = pct(db, 0.92);
  const thr = floor + Math.max(6, 0.35 * (top - floor));
  let on = false;
  for (let i = 0; i < n; i++) {
    if (!on && db[i] > thr) on = true; else if (on && db[i] < thr - 4) on = false;
    mask[i] = on ? 1 : 0;
  }
  runs(mask, 0, Math.round(0.06 / HOP), 1, 0);                 // remove clicks and blips shorter than 60 ms
  runs(mask, 1, Math.round(minBreak / HOP), 0, 1, true);       // bridge short gaps between speech
  let sum = 0, cnt = 0;
  for (let i = 0; i < n; i++) if (mask[i]) { sum += Math.pow(10, db[i] / 10); cnt++; }
  const level = cnt ? 10 * Math.log10(sum / cnt) : top;
  return { mask, floor, level, thr, voicedRatio: cnt / n };
}

// Rewrite runs of `val` shorter than `len` to `to`. `inner` limits it to runs with `to` on both sides.
function runs(mask, _unused, len, val, to, inner = false) {
  const n = mask.length;
  let i = 0;
  while (i < n) {
    if (mask[i] !== val) { i++; continue; }
    let j = i; while (j < n && mask[j] === val) j++;
    const edge = i === 0 || j === n;
    if (j - i < len && !(inner && edge)) for (let k = i; k < j; k++) mask[k] = to;
    i = j;
  }
}

export function loudnessSpread(db, mask) {
  let s = 0, s2 = 0, c = 0;
  for (let i = 0; i < db.length; i++) if (mask[i]) { s += db[i]; s2 += db[i] * db[i]; c++; }
  if (c < 10) return 0;
  const m = s / c; return Math.sqrt(Math.max(0, s2 / c - m * m));
}

export const SPEEDS = { fast: { attack: 0.07, release: 0.3 }, normal: { attack: 0.16, release: 0.7 }, slow: { attack: 0.35, release: 1.4 } };

// Level offset in dB (0 = the quiet "under the voice" level; positive = swelled) per 10 ms frame.
export function gainCurveDb(mask, { underDb, breakDb, speed = 'normal', fadeBeforeVoice = 0.12 }) {
  const n = mask.length, { attack, release } = SPEEDS[speed] || SPEEDS.normal;
  const look = Math.round(fadeBeforeVoice / HOP), hold = Math.round(0.08 / HOP);
  const next = new Int32Array(n + 1); next[n] = 1 << 30;
  for (let i = n - 1; i >= 0; i--) next[i] = mask[i] ? i : next[i + 1];
  const high = Math.max(0, breakDb - underDb);
  const out = new Float32Array(n);
  let y = high, last = -1e9;
  for (let i = 0; i < n; i++) {
    if (mask[i]) last = i;
    const speaking = next[i] - i <= look || i - last <= hold;       // duck a little BEFORE words start, release a little after
    const x = speaking ? 0 : high;
    const tau = x < y ? attack : release;
    y += (x - y) * (1 - Math.exp(-HOP / tau));
    out[i] = y;
  }
  return out;
}

// RBJ biquad filters
export function biquad(x, kind, f0, q, gainDb, sr) {
  const w = 2 * Math.PI * f0 / sr, cw = Math.cos(w), sw = Math.sin(w), al = sw / (2 * q), A = Math.pow(10, gainDb / 40);
  let b0, b1, b2, a0, a1, a2;
  if (kind === 'highpass') { b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2; a0 = 1 + al; a1 = -2 * cw; a2 = 1 - al; }
  else { b0 = 1 + al * A; b1 = -2 * cw; b2 = 1 - al * A; a0 = 1 + al / A; a1 = -2 * cw; a2 = 1 - al / A; }
  b0 /= a0; b1 /= a0; b2 /= a0; a1 /= a0; a2 /= a0;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i], yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = xi; y2 = y1; y1 = yi; y[i] = yi;
  }
  return y;
}

// Make room for speech in someone else's music: tidy rumble and dip the range where consonants live.
export function speechPocket(channels, sr) {
  return channels.map(c => biquad(biquad(c, 'highpass', 70, 0.707, 0, sr), 'peak', 2200, 0.9, -4, sr));
}

// Stretch or trim music to exactly `n` samples. Short music loops with a cross-fade so the joins are not heard.
export function fitMusic(src, n, sr) {
  const L = src[0].length, out = src.map(() => new Float32Array(n));
  if (L >= n) { src.forEach((c, k) => out[k].set(c.subarray(0, n))); return out; }
  const xf = Math.max(1, Math.min(Math.round(2 * sr), Math.floor(L / 3))), step = L - xf;
  for (let k = 0, off = 0; off < n; k++, off += step) {
    for (let ch = 0; ch < src.length; ch++) {
      const s = src[ch], o = out[ch], m = Math.min(L, n - off);
      for (let i = 0; i < m; i++) {
        let w = 1;
        if (k > 0 && i < xf) { const t = i / xf; w = Math.sin(t * Math.PI / 2); w *= w; }
        if (i >= L - xf) { const t = (i - (L - xf)) / xf; const c = Math.cos(t * Math.PI / 2); w *= c * c; }
        o[off + i] += s[i] * w;
      }
    }
  }
  return out;
}

const rmsDb = (chs, from = 0, to = chs[0].length) => {
  let s = 0, c = 0;
  for (const x of chs) for (let i = from; i < to; i += 3) { s += x[i] * x[i]; c++; }
  return 10 * Math.log10(s / Math.max(1, c) + 1e-12);
};

/** Mix the voice and music. Returns {channels, sr, mask, curveDb, voiceStart, voiceLen, total}. */
export function mixVoiceAndMusic({ voice, music, sr, intro = 2, outro = 3, underDb = -20, breakDb = -8, speed = 'normal',
  minBreak = 0.45, voiceGainDb = 0, endFade = 2.5, pocket = false, analysis }) {
  const vlen = voice[0].length, istart = Math.round(intro * sr), total = istart + vlen + Math.round(outro * sr);
  const vmono = new Float32Array(vlen);
  for (let i = 0; i < vlen; i++) { let s = 0; for (const c of voice) s += c[i]; vmono[i] = s / voice.length; }
  const a = analysis || (() => { const db = frameDb(vmono, sr); return { db, ...detectSpeech(db, { minBreak }) }; })();

  // timeline masks (frames of 10 ms): silence before and after the voice counts as a break
  const hopS = sr * HOP, nf = Math.ceil(total / hopS) + 2, mask = new Uint8Array(nf), f0 = Math.round(istart / hopS);
  for (let i = 0; i < a.mask.length && f0 + i < nf; i++) mask[f0 + i] = a.mask[i];
  const curve = gainCurveDb(mask, { underDb, breakDb, speed });

  let m = music.length === 1 ? [music[0], music[0]] : music.slice(0, 2);
  m = fitMusic(m, total, sr);
  if (pocket) m = speechPocket(m, sr);
  const voiceDb = a.level + voiceGainDb;
  const base = Math.pow(10, (voiceDb + underDb - rmsDb(m)) / 20);        // music sits `underDb` below the voice's level
  const lin = new Float32Array(nf); for (let i = 0; i < nf; i++) lin[i] = base * Math.pow(10, curve[i] / 20);
  const vg = Math.pow(10, voiceGainDb / 20), fi = Math.round(0.4 * sr), fo = Math.round(Math.min(endFade, total / sr / 3) * sr);
  const out = [new Float32Array(total), new Float32Array(total)];
  for (let ch = 0; ch < 2; ch++) {
    const o = out[ch], mm = m[ch], v = voice[Math.min(ch, voice.length - 1)];
    for (let n = 0; n < total; n++) {
      const p = n / hopS, i = p | 0, fr = p - i, g = lin[i] + (lin[i + 1] - lin[i]) * fr;
      let f = 1;
      if (n < fi) f = n / fi; else if (n > total - fo) { const t = (total - n) / fo; f = Math.sin(t * Math.PI / 2); }
      let s = mm[n] * g * f;
      const vi = n - istart; if (vi >= 0 && vi < vlen) s += v[vi] * vg;
      o[n] = s;
    }
  }
  let peak = 0; for (const o of out) for (let i = 0; i < total; i++) { const x = Math.abs(o[i]); if (x > peak) peak = x; }
  if (peak > 0.97) { const k = 0.97 / peak; for (const o of out) for (let i = 0; i < total; i++) o[i] *= k; }
  return { channels: out, sr, mask, curveDb: curve, voiceStart: istart, voiceLen: vlen, total, level: a.level, underDb, breakDb };
}
