// Comparison toolkit shared by Audio Compare and Video Compare: measurements, spectrograms, alignment, and synced playback.
import { clamp } from './dom.js';
import { loudness } from './clean.js';

export const COLORS = ['#4f8cff', '#ff7a45', '#35c28a', '#c26bff'];
export const LABELS = ['A', 'B', 'C', 'D'];
export const db = x => 20 * Math.log10(Math.max(x, 1e-9));

/* ------------------------------------------------------------------ FFT */
const fftCache = new Map();
function tables(n) {
  let t = fftCache.get(n);
  if (!t) {
    const cos = new Float32Array(n / 2), sin = new Float32Array(n / 2), rev = new Uint32Array(n);
    for (let i = 0; i < n / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / n); sin[i] = -Math.sin(2 * Math.PI * i / n); }
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) { let r = 0; for (let b = 0; b < bits; b++) if (i & (1 << b)) r |= 1 << (bits - 1 - b); rev[i] = r; }
    t = { cos, sin, rev }; fftCache.set(n, t);
  }
  return t;
}
/** In-place FFT of (re, im); n must be a power of two. `inverse` scales by 1/n. */
export function fft(re, im, inverse = false) {
  const n = re.length, { cos, sin, rev } = tables(n);
  for (let i = 0; i < n; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1, step = n / size;
    for (let i = 0; i < n; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const wr = cos[k], wi = inverse ? -sin[k] : sin[k];
        const a = i + j, b = a + half;
        const xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

export const monoOf = ch => {
  if (ch.length === 1) return ch[0];
  const n = ch[0].length, o = new Float32Array(n);
  for (const c of ch) for (let i = 0; i < n; i++) o[i] += c[i] / ch.length;
  return o;
};

/* ------------------------------------------------------------------ spectrogram + average spectrum */
const MAP = [[0, 0, 0, 12], [0.18, 24, 10, 90], [0.38, 120, 20, 150], [0.58, 220, 70, 90], [0.78, 255, 160, 40], [1, 255, 250, 215]];
function colour(v, out, o) {
  v = clamp(v, 0, 1);
  let i = 1; while (i < MAP.length - 1 && v > MAP[i][0]) i++;
  const a = MAP[i - 1], b = MAP[i], t = (v - a[0]) / (b[0] - a[0]);
  out[o] = a[1] + (b[1] - a[1]) * t; out[o + 1] = a[2] + (b[2] - a[2]) * t; out[o + 2] = a[3] + (b[3] - a[3]) * t; out[o + 3] = 255;
}
/** Spectrogram image (log frequency, 30 Hz to the top) plus the long-term average power spectrum. */
export function analyseSpectrum(mono, sr, { width = 1000, height = 200, nfft = 2048 } = {}) {
  const hop = Math.max(512, Math.floor((mono.length - nfft) / Math.max(1, width - 1)));
  const cols = Math.max(1, Math.min(width, Math.floor((mono.length - nfft) / hop) + 1));
  const re = new Float32Array(nfft), im = new Float32Array(nfft), win = new Float32Array(nfft);
  for (let i = 0; i < nfft; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (nfft - 1));
  const bins = nfft / 2, avg = new Float64Array(bins), fmax = Math.min(sr / 2, 22050), fmin = 30;
  const rowBin = new Float32Array(height);
  for (let r = 0; r < height; r++) rowBin[r] = (fmin * Math.pow(fmax / fmin, 1 - r / (height - 1))) / (sr / nfft);
  const img = new Uint8ClampedArray(cols * height * 4), spec = new Float32Array(bins);
  for (let c = 0; c < cols; c++) {
    const s = c * hop;
    for (let i = 0; i < nfft; i++) { re[i] = (mono[s + i] || 0) * win[i]; im[i] = 0; }
    fft(re, im);
    for (let k = 0; k < bins; k++) { const p = (re[k] * re[k] + im[k] * im[k]) / (nfft * nfft / 4); spec[k] = p; avg[k] += p; }
    for (let r = 0; r < height; r++) {
      const b = rowBin[r], k0 = Math.min(bins - 2, Math.floor(b)), f = b - k0;
      const p = spec[k0] * (1 - f) + spec[k0 + 1] * f;
      colour((10 * Math.log10(p + 1e-12) + 100) / 80, img, (r * cols + c) * 4);
    }
  }
  for (let k = 0; k < bins; k++) avg[k] /= cols;
  return { img, w: cols, h: height, avg, binHz: sr / nfft };
}

/** Numbers drawn from the average spectrum: how far the sound reaches, where its weight is, and the band shares. */
export function spectrumFacts(avg, binHz) {
  let tot = 0; for (let k = 1; k < avg.length; k++) tot += avg[k];
  let cum = 0, r95 = 0, r99 = 0, cen = 0;
  for (let k = 1; k < avg.length; k++) {
    cum += avg[k]; cen += avg[k] * k * binHz;
    if (!r95 && cum >= 0.95 * tot) r95 = k * binHz;
    if (!r99 && cum >= 0.99 * tot) r99 = k * binHz;
  }
  const share = (a, b) => { let s = 0; for (let k = Math.max(1, Math.floor(a / binHz)); k < Math.min(avg.length, Math.floor(b / binHz)); k++) s += avg[k]; return 100 * s / (tot || 1); };
  // highest frequency that still carries sound (above the floor 70 dB below the peak): this shows an MP3 low-pass or a fake upsample
  let peak = 0; for (let k = 1; k < avg.length; k++) if (avg[k] > peak) peak = avg[k];
  let top = 0; for (let k = avg.length - 1; k > 0; k--) if (avg[k] > peak * 1e-8) { top = k * binHz; break; }
  return { rolloff95: r95, rolloff99: r99, centroid: tot ? cen / tot : 0, topHz: top,
    bands: { sub: share(20, 60), bass: share(60, 250), lowMid: share(250, 500), mid: share(500, 2000), presence: share(2000, 6000), air: share(6000, 22050) } };
}

/* ------------------------------------------------------------------ audio measurements */
export function measureAudio(ch, sr) {
  const n = ch[0].length, mono = monoOf(ch);
  let peak = 0, sq = 0, clip = 0, dc = 0;
  for (const c of ch) for (let i = 0; i < n; i++) { const v = c[i], a = Math.abs(v); if (a > peak) peak = a; sq += v * v; dc += v; if (a >= 0.999) clip++; }
  const rms = Math.sqrt(sq / (n * ch.length));
  // frame levels (50 ms): quiet floor, silence share and short-term loudness spread
  const fl = Math.round(sr * 0.05), frames = [];
  for (let s = 0; s + fl <= n; s += fl) { let e = 0; for (let i = s; i < s + fl; i++) e += mono[i] * mono[i]; frames.push(10 * Math.log10(e / fl + 1e-12)); }
  const sorted = Float32Array.from(frames).sort();
  const pc = p => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] : -120);
  const silent = frames.filter(v => v < -60).length;
  let zc = 0; for (let i = 1; i < n; i++) if ((mono[i - 1] < 0) !== (mono[i] < 0)) zc++;
  let corr = null, side = null;
  if (ch.length >= 2) {
    let ll = 0, rr = 0, lr = 0, mm = 0, ss = 0;
    for (let i = 0; i < n; i += 2) { const l = ch[0][i], r = ch[1][i]; ll += l * l; rr += r * r; lr += l * r; const m = (l + r) / 2, s2 = (l - r) / 2; mm += m * m; ss += s2 * s2; }
    corr = lr / Math.sqrt(ll * rr + 1e-18); side = 10 * Math.log10((ss + 1e-18) / (mm + 1e-18));
  }
  return {
    duration: n / sr, sampleRate: sr, channels: ch.length,
    peakDb: db(peak), rmsDb: db(rms), crestDb: db(peak) - db(rms), lufs: loudness(ch, sr),
    loudnessRange: pc(0.95) - pc(0.1), noiseFloorDb: pc(0.1), silentPct: frames.length ? 100 * silent / frames.length : 0,
    clipped: clip, dcOffset: dc / (n * ch.length), zeroCrossRate: zc / (n / sr), stereoCorr: corr, sideToMidDb: side,
  };
}

/* ------------------------------------------------------------------ pairwise: alignment and difference */
function decimate(x, f) { const n = Math.floor(x.length / f), o = new Float32Array(n); for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < f; j++) s += x[i * f + j]; o[i] = s / f; } return o; }

/** How far B is shifted against A, in samples. Positive: B starts later than A. */
export function findOffset(a, b, sr, maxSec = 4) {
  const f = Math.max(1, Math.round(sr / 4000)), N = Math.min(a.length, b.length, sr * 60);
  const da = decimate(a.subarray(0, N), f), db_ = decimate(b.subarray(0, N), f), n = da.length;
  let size = 1; while (size < n * 2) size <<= 1;
  const ar = new Float32Array(size), ai = new Float32Array(size), br = new Float32Array(size), bi = new Float32Array(size);
  ar.set(da); br.set(db_); fft(ar, ai); fft(br, bi);
  for (let i = 0; i < size; i++) { const r = ar[i] * br[i] + ai[i] * bi[i], im = ai[i] * br[i] - ar[i] * bi[i]; ar[i] = r; ai[i] = im; }   // A * conj(B)
  fft(ar, ai, true);
  const maxLag = Math.min(n - 1, Math.floor(maxSec * sr / f));
  let best = 0, bv = -Infinity;
  for (let l = -maxLag; l <= maxLag; l++) { const v = ar[(l + size) % size]; if (v > bv) { bv = v; best = l; } }
  // refine at full rate around the coarse answer: B[i] vs A[i + lag]
  let lag = best * f, bestLag = lag, bestC = -Infinity;
  const W = Math.min(sr * 2, N - Math.abs(lag) - f - 1), s0 = Math.max(0, -lag - f) + Math.round(sr * 0.2);
  if (W > sr * 0.1) for (let l = lag - f; l <= lag + f; l++) {
    let c = 0; for (let i = s0; i < s0 + W; i += 2) { const ia = i + l; if (ia >= 0 && ia < a.length && i < b.length) c += a[ia] * b[i]; }
    if (c > bestC) { bestC = c; bestLag = l; }
  }
  return -bestLag;          // positive: B starts that many samples later than A (B[i] matches A[i - offset])
}

/** Compare B with A after lining them up. Returns correlation, null-test residual, fitted gain, and a plain verdict. */
export function compareSamples(a, b, offset) {
  const n = Math.min(a.length, b.length) - Math.abs(offset);
  if (n < 1000) return null;
  // B[i] corresponds to A[i - offset] when B is late by `offset`, so compare A[i] with B[i + offset]
  const sa = offset > 0 ? 0 : -offset, sb = offset > 0 ? offset : 0;
  let aa = 0, bb = 0, ab = 0, dd = 0, same = 0, cnt = 0;
  const m = Math.min(a.length - sa, b.length - sb);
  for (let i = 0; i < m; i++) { const x = a[sa + i], y = b[sb + i]; aa += x * x; bb += y * y; ab += x * y; const d = x - y; dd += d * d; if (Math.abs(d) < 1e-4) same++; cnt++; }
  const gain = ab / (bb + 1e-18), corr = ab / Math.sqrt(aa * bb + 1e-18);
  const residFit = aa - 2 * gain * ab + gain * gain * bb;                // energy left after the best level match
  const out = {
    overlapSec: 0, correlation: corr, gainDb: db(Math.abs(gain)), identicalPct: 100 * same / cnt,
    nullDb: 10 * Math.log10((dd + 1e-18) / (aa + 1e-18)), nullFitDb: 10 * Math.log10((residFit + 1e-18) / (aa + 1e-18)), samples: m,
  };
  const tag = out.identicalPct > 99.99 ? 'Sample-for-sample identical'
    : out.nullFitDb < -60 ? 'Same sound, different level'
    : out.nullFitDb < -30 ? 'Same sound, tiny differences (encoding)'
    : out.nullFitDb < -15 ? 'Same sound, audibly processed or compressed'
    : out.correlation > 0.5 ? 'Related sound, clearly different' : 'Different sound';
  out.verdict = tag;
  return out;
}

/** Per-band level difference of B against A (dB), from the two average spectra. */
export function bandDiff(factsA, factsB) {
  const o = {};
  for (const k of Object.keys(factsA.bands)) o[k] = 10 * Math.log10((factsB.bands[k] + 1e-6) / (factsA.bands[k] + 1e-6));
  return o;
}

/* ------------------------------------------------------------------ synced audio playback (Web Audio: sample-accurate start) */
class Emitter {
  constructor() { this._fns = new Set(); }
  on(fn) { this._fns.add(fn); return () => this._fns.delete(fn); }
  emit() { for (const f of [...this._fns]) { try { f(); } catch (e) { console.error(e); } } }
}

export class SyncAudio extends Emitter {
  constructor() {
    super();
    this.ctx = new (window.AudioContext || window.webkitAudioContext)();
    this.tracks = [];            // { buffer, gain, match(dB), on(bool), source }
    this._offset = 0; this._t0 = 0; this._playing = false; this.growing = false;
  }
  setTracks(buffers) {
    const was = this._playing, t = this.time;
    this._stopSources();
    for (const t of this.tracks) try { t.gain.disconnect(); } catch { /* gone */ }
    this.tracks = buffers.map((buffer, i) => { const gain = this.ctx.createGain(); gain.connect(this.ctx.destination); return { buffer, gain, match: 0, on: true, source: null, i }; });
    this._offset = clamp(t, 0, this.duration);
    this._apply();
    if (was) this._start(); else this.emit();
  }
  get duration() { return this.tracks.reduce((m, t) => Math.max(m, t.buffer.duration), 0); }
  get playing() { return this._playing; }
  get buffering() { return false; }
  get time() {
    if (!this._playing) return this._offset;
    const t = this.ctx.currentTime - this._t0;
    if (t >= this.duration) { queueMicrotask(() => this._end()); return this.duration; }
    return Math.max(0, t);
  }
  /** `on`: array of booleans (who is audible). `matchDb`: gain per track to level them fairly. */
  setListen(on) { this.tracks.forEach((t, i) => { t.on = on[i] !== false; }); this._apply(); this.emit(); }
  setMatch(dbs) { this.tracks.forEach((t, i) => { t.match = dbs?.[i] || 0; }); this._apply(); }
  _apply() { const now = this.ctx.currentTime; for (const t of this.tracks) t.gain.gain.setTargetAtTime(t.on ? Math.pow(10, t.match / 20) : 0, now, 0.012); }   // short ramp: switching never clicks
  _stopSources() { for (const t of this.tracks) { if (t.source) { try { t.source.onended = null; t.source.stop(); } catch { /* ended */ } try { t.source.disconnect(); } catch { /* gone */ } t.source = null; } } }
  _start() {
    this._stopSources();
    const when = this.ctx.currentTime + 0.05;                          // every track starts on the same tick
    for (const t of this.tracks) {
      if (this._offset >= t.buffer.duration) continue;
      const s = this.ctx.createBufferSource(); s.buffer = t.buffer; s.connect(t.gain); s.start(when, this._offset); t.source = s;
    }
    this._t0 = when - this._offset; this._playing = true; this.emit();
  }
  async play() {
    if (!this.tracks.length) return;
    try { await this.ctx.resume(); } catch { /* blocked until a click */ }
    if (this._offset >= this.duration - 0.01) this._offset = 0;
    this._start();
  }
  pause() { if (!this._playing) return; this._offset = this.time; this._playing = false; this._stopSources(); this.emit(); }
  seek(t) { this._offset = clamp(t, 0, this.duration); if (this._playing) this._start(); else this.emit(); }
  _end() { if (!this._playing) return; this._playing = false; this._offset = this.duration; this._stopSources(); this.emit(); }
  destroy() { this._playing = false; this._stopSources(); this._fns.clear(); try { this.ctx.close(); } catch { /* closed */ } }
}

/* ------------------------------------------------------------------ synced video playback */
export class SyncVideo extends Emitter {
  constructor() {
    super();
    this.videos = []; this._playing = false; this._offset = 0; this._t0 = 0; this._rate = 1; this._stall = false; this._timer = 0; this.growing = false;
    this.listen = 0; this.offsets = [];      // per-video start offset in seconds (positive: that video starts later)
  }
  setVideos(list) {
    this.videos = list; this.offsets = list.map((_, i) => this.offsets[i] || 0);
    this._applySound();
    for (const v of list) { v.addEventListener('loadedmetadata', () => this.emit()); v.addEventListener('waiting', () => this.emit()); v.addEventListener('playing', () => this.emit()); }
    this.emit();
  }
  get duration() { return this.videos.reduce((m, v, i) => Math.max(m, (v.duration || 0) + (this.offsets[i] || 0)), 0); }
  get playing() { return this._playing; }
  get buffering() { return this._playing && this._stall; }
  get rate() { return this._rate; }
  set rate(r) { const t = this.time; this._rate = r; for (const v of this.videos) v.playbackRate = r; this._offset = t; this._t0 = performance.now(); this.emit(); }
  get time() {
    if (!this._playing) return this._offset;
    return Math.min(this.duration, this._offset + (performance.now() - this._t0) / 1000 * this._rate);
  }
  setListen(i) { this.listen = i; this._applySound(); }                      // -1: silence; 'all': everyone
  _applySound() { this.videos.forEach((v, i) => { v.muted = !(this.listen === 'all' || this.listen === i); }); }
  _place(v, i, t, force) {
    const want = t - (this.offsets[i] || 0), d = v.duration || 0;
    if (want < 0) { if (!v.paused) v.pause(); if (force || Math.abs(v.currentTime) > 0.01) v.currentTime = 0; return; }
    if (d && want >= d) { if (!v.paused) v.pause(); if (force || Math.abs(v.currentTime - d) > 0.05) v.currentTime = d; return; }
    if (force || Math.abs(v.currentTime - want) > (this._playing ? 0.07 * Math.max(1, this._rate) : 0.001)) v.currentTime = want;
  }
  async play() {
    if (!this.videos.length) return;
    if (this._offset >= this.duration - 0.05) this._offset = 0;
    this._playing = true; this._t0 = performance.now();
    const t = this._offset;
    this.videos.forEach((v, i) => { v.playbackRate = this._rate; this._place(v, i, t, true); });
    await Promise.all(this.videos.map((v, i) => (t - (this.offsets[i] || 0) >= 0 && t - (this.offsets[i] || 0) < (v.duration || 0)) ? v.play().catch(() => {}) : null));
    this._t0 = performance.now(); this._offset = t;
    clearInterval(this._timer); this._timer = setInterval(() => this._tick(), 60);
    this.emit();
  }
  _tick() {
    if (!this._playing) return;
    const stalled = this.videos.some((v, i) => { const want = this.time - (this.offsets[i] || 0); return want > 0 && want < (v.duration || 0) - 0.15 && v.readyState < 3; });
    if (stalled) { this._offset = this.time; this._t0 = performance.now(); this._stall = true; this.emit(); }     // everyone waits for the slowest
    else if (this._stall) { this._stall = false; this.emit(); }
    const t = this.time;
    this.videos.forEach((v, i) => {
      const want = t - (this.offsets[i] || 0), d = v.duration || 0;
      if (want >= 0 && want < d) {
        if (v.paused && !stalled) v.play().catch(() => {});
        if (Math.abs(v.currentTime - want) > 0.07 * Math.max(1, this._rate)) v.currentTime = want;
      } else this._place(v, i, t, false);
    });
    if (t >= this.duration - 0.001) this._end();
  }
  pause() {
    if (!this._playing) return;
    this._offset = this.time; this._playing = false; clearInterval(this._timer);
    this.videos.forEach(v => v.pause());
    this.videos.forEach((v, i) => this._place(v, i, this._offset, true));
    this.emit();
  }
  seek(t) {
    t = clamp(t, 0, this.duration); this._offset = t; this._t0 = performance.now();
    this.videos.forEach((v, i) => this._place(v, i, t, true));
    this.emit();
  }
  step(frames, fps = 30) { if (this._playing) this.pause(); this.seek(this._offset + frames / fps); }
  _end() { this._playing = false; clearInterval(this._timer); this._offset = this.duration; this.videos.forEach(v => v.pause()); this.emit(); }
  destroy() { clearInterval(this._timer); this._playing = false; this.videos.forEach(v => { try { v.pause(); } catch { /* gone */ } }); this._fns.clear(); }
}

/* ------------------------------------------------------------------ small drawing helpers */
export function drawWave(canvas, peaks, color, { playhead = 0, dim = false } = {}) {
  const dpr = Math.min(2, window.devicePixelRatio || 1), W = canvas.clientWidth || 600, H = canvas.clientHeight || 70;
  if (canvas.width !== Math.round(W * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
  const g = canvas.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, W, H);
  const n = peaks.min.length, mid = H / 2;
  g.fillStyle = color; g.globalAlpha = dim ? 0.35 : 0.9;
  for (let x = 0; x < W; x++) {
    const a = Math.floor(x / W * n), b = Math.max(a + 1, Math.floor((x + 1) / W * n));
    let lo = 1, hi = -1; for (let i = a; i < b && i < n; i++) { if (peaks.min[i] < lo) lo = peaks.min[i]; if (peaks.max[i] > hi) hi = peaks.max[i]; }
    g.fillRect(x, mid - hi * mid, 1, Math.max(1, (hi - lo) * mid));
  }
  g.globalAlpha = 1;
}
