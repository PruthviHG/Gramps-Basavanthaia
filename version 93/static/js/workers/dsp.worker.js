/*
 * Independent speed / pitch change.
 *
 *   pitch factor p = 2^(semitones/12)
 *   1) WSOLA time-stretch by r = p / speed      (duration changes, pitch does not)
 *   2) resample by p                            (pitch x p, duration / p)
 *   => final duration = original / speed, final pitch = original * p
 *
 * Plain script: runs as a Web Worker (postMessage protocol at the bottom) and can also be
 * require()d from Node for testing.
 */
(function (root) {
  'use strict';

  function hannPeriodic(W) {
    const w = new Float32Array(W);
    for (let i = 0; i < W; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / W);
    return w;
  }

  function copyAll(chs) { return chs.map(c => new Float32Array(c)); }

  /** Waveform-similarity overlap-add. Output length ~ input length * ratio. */
  function stretch(channels, sr, ratio, report) {
    const N = channels[0].length;
    let W = Math.round((sr * 0.03) / 8) * 8;
    if (W < 256) W = 256;
    if (N < W * 3) return resample(channels, sr, 1 / ratio);   // too short for WSOLA

    const Hs = W / 2;
    const D = 8;
    const Wd = W / D;
    const Ha = Hs / ratio;
    const delta = Math.round(sr * 0.012);
    const dd = Math.max(1, Math.round(delta / D));
    const nc = channels.length;

    const mono = new Float32Array(N);
    for (let i = 0; i < N; i++) { let s = 0; for (let c = 0; c < nc; c++) s += channels[c][i]; mono[i] = s / nc; }
    const dl = Math.floor(N / D);
    const dec = new Float32Array(dl);
    for (let i = 0; i < dl; i++) { let s = 0; const b = i * D; for (let k = 0; k < D; k++) s += mono[b + k]; dec[i] = s / D; }
    const pre = new Float64Array(dl + 1);
    for (let i = 0; i < dl; i++) pre[i + 1] = pre[i] + dec[i] * dec[i];

    const outLen = Math.round(N * ratio);
    const maxFrames = Math.ceil(outLen / Hs) + 2;
    const pos = new Int32Array(maxFrames);
    let nf = 1;
    pos[0] = 0;

    for (let k = 1; k < maxFrames; k++) {
      const nominal = Math.round(k * Ha);
      if (nominal + W > N) break;
      let target = pos[k - 1] + Hs;
      if (target + W > N) target = N - W;
      let tdi = Math.round(target / D);
      if (tdi + Wd > dl) tdi = dl - Wd;
      if (tdi < 0) tdi = 0;

      const center = Math.round(nominal / D);
      const lo = Math.max(0, center - dd);
      const hi = Math.min(dl - Wd, center + dd);
      let bestCd = Math.max(0, Math.min(center, dl - Wd));
      let best = -Infinity;
      for (let cd = lo; cd <= hi; cd++) {
        let corr = 0;
        for (let i = 0; i < Wd; i++) corr += dec[cd + i] * dec[tdi + i];
        const score = corr / Math.sqrt(pre[cd + Wd] - pre[cd] + 1e-9);
        if (score > best) { best = score; bestCd = cd; }
      }
      // refine at full resolution around the coarse winner
      const c0 = bestCd * D;
      let bestC = Math.min(Math.max(0, c0), N - W);
      let bestS = -Infinity;
      const cLo = Math.max(0, c0 - D), cHi = Math.min(N - W, c0 + D);
      for (let c = cLo; c <= cHi; c++) {
        let corr = 0, en = 0;
        for (let i = 0; i < W; i++) { const a = mono[c + i]; corr += a * mono[target + i]; en += a * a; }
        const sc = corr / Math.sqrt(en + 1e-9);
        if (sc > bestS) { bestS = sc; bestC = c; }
      }
      pos[k] = bestC;
      nf = k + 1;
      if ((k & 255) === 0) report(0.75 * (k / maxFrames));
    }

    const win = hannPeriodic(W);
    const total = (nf - 1) * Hs + W;
    const outs = channels.map(ch => {
      const out = new Float32Array(total);
      for (let k = 0; k < nf; k++) {
        const p = pos[k], o = k * Hs;
        if (k === 0) {
          for (let i = 0; i < Hs; i++) out[o + i] += ch[p + i];           // no fade-in on the very first frame
          for (let i = Hs; i < W; i++) out[o + i] += ch[p + i] * win[i];
        } else {
          for (let i = 0; i < W; i++) out[o + i] += ch[p + i] * win[i];
        }
      }
      return total > outLen ? out.subarray(0, outLen) : out;
    });
    report(0.8);
    return outs.map(o => new Float32Array(o));
  }

  function biquadLowpass(x, fc, sr, Q) {
    const w0 = (2 * Math.PI * fc) / sr, cs = Math.cos(w0), al = Math.sin(w0) / (2 * Q);
    const a0 = 1 + al;
    const b0 = (1 - cs) / 2 / a0, b1 = (1 - cs) / a0, b2 = b0, a1 = (-2 * cs) / a0, a2 = (1 - al) / a0;
    const y = new Float32Array(x.length);
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const yi = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = xi; y2 = y1; y1 = yi; y[i] = yi;
    }
    return y;
  }

  /** Read the signal `rate` times faster (pitch x rate, length / rate). Catmull-Rom interpolation. */
  function resample(channels, sr, rate) {
    return channels.map(ch => {
      let x = ch;
      if (rate > 1.0001) {                       // anti-alias before reading faster
        const fc = Math.min(0.46 * sr / rate, 0.46 * sr);
        x = biquadLowpass(biquadLowpass(x, fc, sr, 0.7071), fc, sr, 0.7071);
      }
      const len = x.length;
      const M = Math.max(1, Math.floor((len - 1) / rate));
      const out = new Float32Array(M);
      for (let j = 0; j < M; j++) {
        const t = j * rate;
        const i = Math.floor(t);
        const f = t - i;
        const p0 = x[i > 0 ? i - 1 : 0];
        const p1 = x[i];
        const p2 = i + 1 < len ? x[i + 1] : p1;
        const p3 = i + 2 < len ? x[i + 2] : p2;
        out[j] = 0.5 * (2 * p1 + (-p0 + p2) * f + (2 * p0 - 5 * p1 + 4 * p2 - p3) * f * f + (-p0 + 3 * p1 - 3 * p2 + p3) * f * f * f);
      }
      return out;
    });
  }

  function processAudio(channels, sr, speed, semitones, report) {
    report = report || function () {};
    const p = Math.pow(2, semitones / 12);
    const r = p / speed;
    const doStretch = Math.abs(r - 1) > 1e-4;
    const doResample = Math.abs(p - 1) > 1e-4;
    let cur = channels;
    if (doStretch) cur = stretch(cur, sr, r, report);
    if (doResample) cur = resample(cur, sr, p);
    if (cur === channels) cur = copyAll(channels);
    let peak = 0;
    for (const c of cur) for (let i = 0; i < c.length; i++) { const v = Math.abs(c[i]); if (v > peak) peak = v; }
    if (peak > 0.995) { const g = 0.995 / peak; for (const c of cur) for (let i = 0; i < c.length; i++) c[i] *= g; }
    report(1);
    return cur;
  }

  const api = { processAudio, stretch, resample };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;

  if (typeof WorkerGlobalScope !== 'undefined' && typeof self !== 'undefined' && self instanceof WorkerGlobalScope) {
    self.onmessage = function (e) {
      const m = e.data;
      try {
        let last = 0;
        const out = processAudio(m.channels, m.sampleRate, m.speed, m.pitch, f => {
          const now = Date.now();
          if (f >= 1 || now - last > 80) { last = now; self.postMessage({ type: 'progress', frac: f }); }
        });
        self.postMessage({ type: 'done', channels: out, sampleRate: m.sampleRate }, out.map(c => c.buffer));
      } catch (err) {
        self.postMessage({ type: 'error', message: String((err && err.message) || err) });
      }
    };
  }
})(this);
