// Draws the "sound spectrum" visuals. The same code feeds the live preview and the exported video.
// All options live in one plain object (`cfg`), so presets, the preview and the exporter share them.

export const PALETTES = {
  terracotta: { label: 'Terracotta', colors: ['#f0b08a', '#c96442'], bg: ['#1f1d1a', '#2d2823'], text: '#f4efe6' },
  ocean: { label: 'Ocean', colors: ['#818cf8', '#38bdf8'], bg: ['#050d1c', '#0c1d3a'], text: '#e6f1ff' },
  neon: { label: 'Neon', colors: ['#ff2bd6', '#22ff99'], bg: ['#07060c', '#150d22'], text: '#f4ecff' },
  sunset: { label: 'Sunset', colors: ['#ffd166', '#ff7a59', '#ef476f'], bg: ['#2a0f24', '#4d1c2e'], text: '#fff1e6' },
  forest: { label: 'Forest', colors: ['#b9f6ca', '#34d399', '#059669'], bg: ['#06150f', '#0d2a1f'], text: '#e8fff3' },
  mono: { label: 'Mono', colors: ['#ffffff'], bg: ['#0a0a0a', '#1c1c1c'], text: '#ffffff' },
  paper: { label: 'Light', colors: ['#e2a07c', '#c96442'], bg: ['#faf9f5', '#ece6d9'], text: '#2b2621' },
  candy: { label: 'Candy', colors: ['#ff9ad5', '#a78bfa', '#60a5fa'], bg: ['#170a2b', '#2a1450'], text: '#fdf2ff' },
};

export const STYLES = [
  { id: 'bars', label: 'Bars', icon: '<path d="M4 20V12M10 20V6M16 20V9M22 20V14" />' },
  { id: 'mirror', label: 'Mirror', icon: '<path d="M4 15V9M10 18V6M16 16V8M22 14V10" />' },
  { id: 'blocks', label: 'Blocks', icon: '<path d="M4 20h4M4 16h4M4 12h4M12 20h4M12 16h4M12 12h4M12 8h4M12 4h4M20 20h4M20 16h4" />' },
  { id: 'dots', label: 'Dots', icon: '<circle cx="6" cy="20" r="1.6"/><circle cx="6" cy="14" r="1.6"/><circle cx="14" cy="20" r="1.6"/><circle cx="14" cy="14" r="1.6"/><circle cx="14" cy="8" r="1.6"/><circle cx="22" cy="20" r="1.6"/>' },
  { id: 'line', label: 'Line', icon: '<path d="M2 14C6 4 9 20 13 11s6 5 11-3" fill="none"/>' },
  { id: 'filled', label: 'Filled', icon: '<path d="M2 20V14C6 6 9 18 13 10s6 4 11-2v12z" fill="currentColor" fill-opacity=".35"/>' },
  { id: 'wave', label: 'Waveform', icon: '<path d="M2 12h3l2-7 3 14 3-10 2 6 2-3h7" fill="none"/>' },
  { id: 'circle', label: 'Circle bars', icon: '<circle cx="13" cy="13" r="5" fill="none"/><path d="M13 1v4M13 21v4M1 13h4M21 13h4M4.5 4.5l2.8 2.8M18.7 18.7l2.8 2.8M4.5 21.5l2.8-2.8M18.7 7.3l2.8-2.8" />' },
  { id: 'ring', label: 'Circle wave', icon: '<path d="M13 2c4 0 4 3 8 4s4 6 3 9-5 4-8 6-6 2-9-1-3-6-2-9 4-3 8-9z" fill="none"/>' },
];

export const FONTS = {
  serif: { label: 'Serif', css: '"Source Serif 4", Georgia, "Times New Roman", serif' },
  sans: { label: 'Sans', css: 'Inter, ui-sans-serif, system-ui, "Segoe UI", Arial, sans-serif' },
  mono: { label: 'Mono', css: 'ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace' },
};

export const DEFAULTS = {
  style: 'bars', palette: 'terracotta',
  colors: ['#f0b08a', '#c96442'],
  bgType: 'gradient', bg: ['#1f1d1a', '#2d2823'], bgImage: null, bgDim: 0.45, bgBlur: 0, beatZoom: 0.4,
  bars: 64, thickness: 0.66, roundness: 1, height: 0.46, width: 0.84, posY: 0.5, reflect: true, symmetry: false,
  glow: 0, sensitivity: 1, smoothing: 0.8, blockGap: 0.35,
  lineWidth: 0.008, radius: 0.2, spin: 0, ringPulse: 0.6,
  logo: null, logoSize: 0.3, logoShape: 'circle', logoPulse: true,
  title: '', subtitle: '', font: 'serif', titleSize: 0.055, textColor: '#f4efe6', textPos: 'bottom', textAlign: 'center',
  progress: false, progressColor: '#c96442',
};

const N = 2048;
const HANN = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
const COS = new Float32Array(N / 2).map((_, i) => Math.cos((2 * Math.PI * i) / N));
const SIN = new Float32Array(N / 2).map((_, i) => -Math.sin((2 * Math.PI * i) / N));
const REV = (() => { const r = new Uint16Array(N); const bits = Math.log2(N); for (let i = 0; i < N; i++) { let x = i, y = 0; for (let b = 0; b < bits; b++) { y = (y << 1) | (x & 1); x >>= 1; } r[i] = y; } return r; })();

function fft(re, im) {
  for (let i = 0; i < N; i++) { const j = REV[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let i = 0; i < N; i += size) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half;
        const tr = re[b] * COS[k] - im[b] * SIN[k];
        const ti = re[b] * SIN[k] + im[b] * COS[k];
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
      }
    }
  }
}

const rr = (p, x, y, w, h, r) => { r = Math.min(r, w / 2, h / 2); if (r > 0.5) p.roundRect(x, y, w, h, r); else p.rect(x, y, w, h); };

export class SpectrumRenderer {
  constructor(mono, sampleRate, cfg = {}) {
    this.mono = mono; this.sr = sampleRate; this.duration = mono.length / sampleRate;
    this.cfg = { ...DEFAULTS, ...cfg };
    this.vals = new Float32Array(0);
    this.lastT = -1; this.bass = 0;
    this.re = new Float32Array(N); this.im = new Float32Array(N);
    let peak = 0; for (let i = 0; i < mono.length; i += 7) { const v = Math.abs(mono[i]); if (v > peak) peak = v; }
    this.gain = peak > 0.01 ? Math.min(6, 0.9 / peak) : 1;
    this._bgKey = ''; this._bgCanvas = null;
    this._layout();
  }
  setOptions(o) { Object.assign(this.cfg, o); this._layout(); }
  _layout() {
    const n = Math.max(8, Math.min(256, Math.round(this.cfg.bars)));
    if (this.vals.length === n) return;
    this.vals = new Float32Array(n);
    const lo = 50, hi = Math.min(15000, this.sr / 2 - 100);
    this.edges = Array.from({ length: n + 1 }, (_, i) => Math.max(1, Math.round((lo * Math.pow(hi / lo, i / n)) * N / this.sr)));
    for (let i = 1; i < this.edges.length; i++) if (this.edges[i] <= this.edges[i - 1]) this.edges[i] = this.edges[i - 1] + 1;
  }

  /** Update band heights for time t (seconds). Call with increasing t for smooth motion. */
  analyse(t) {
    const c = this.cfg, n = this.vals.length;
    const start = Math.round(t * this.sr) - N / 2;
    const re = this.re, im = this.im, m = this.mono;
    for (let i = 0; i < N; i++) { const k = start + i; re[i] = (k >= 0 && k < m.length ? m[k] : 0) * HANN[i]; im[i] = 0; }
    fft(re, im);
    const dt = this.lastT < 0 ? 0.033 : Math.min(0.2, Math.max(0.001, Math.abs(t - this.lastT)));
    const decay = Math.pow(Math.min(0.97, Math.max(0, c.smoothing)), dt * 30);
    const lift = (c.sensitivity - 1) * 22;
    for (let b = 0; b < n; b++) {
      let mx = 0;
      for (let k = this.edges[b]; k < this.edges[b + 1] && k < N / 2; k++) { const mag = Math.hypot(re[k], im[k]) / (N / 4); if (mag > mx) mx = mag; }
      const tilt = 1.6 * Math.log2((this.edges[b] * this.sr) / N / 100);
      const db = 20 * Math.log10(mx * this.gain + 1e-7) + tilt + lift;
      const v = Math.min(1, Math.max(0, (db + 62) / 58));
      const cur = this.vals[b];
      this.vals[b] = v > cur ? cur + (v - cur) * 0.7 : cur * decay + v * (1 - decay);
    }
    let bs = 0; const bn = Math.max(2, n >> 4); for (let i = 0; i < bn; i++) bs += this.vals[i];
    this.bass = bs / bn;
    this.lastT = t;
  }

  _grad(ctx, x0, y0, x1, y1, alpha = 1) {
    const cols = this.cfg.colors;
    if (cols.length === 1) return cols[0];
    const g = ctx.createLinearGradient(x0, y0, x1, y1);
    cols.forEach((c, i) => g.addColorStop(i / (cols.length - 1), c));
    return g;
  }

  _background(ctx, w, h) {
    const c = this.cfg;
    if (c.bgType === 'image' && c.bgImage) {
      const key = `${w}x${h}|${c.bgDim}|${c.bgBlur}|${c.bgImage.width}x${c.bgImage.height}`;
      if (key !== this._bgKey || this._bgSrc !== c.bgImage) {
        const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
        const x = cv.getContext('2d');
        const sc = Math.max(w / c.bgImage.width, h / c.bgImage.height) * (c.bgBlur > 0 ? 1.06 : 1);
        const iw = c.bgImage.width * sc, ih = c.bgImage.height * sc;
        if (c.bgBlur > 0) x.filter = `blur(${Math.round(c.bgBlur * Math.min(w, h) / 100)}px)`;
        x.drawImage(c.bgImage, (w - iw) / 2, (h - ih) / 2, iw, ih);
        x.filter = 'none';
        x.fillStyle = `rgba(0,0,0,${c.bgDim})`; x.fillRect(0, 0, w, h);
        this._bgCanvas = cv; this._bgKey = key; this._bgSrc = c.bgImage;
      }
      const z = 1 + this.bass * 0.05 * c.beatZoom;
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, w, h);
      if (z > 1.0005) { ctx.save(); ctx.translate(w / 2, h / 2); ctx.scale(z, z); ctx.drawImage(this._bgCanvas, -w / 2, -h / 2); ctx.restore(); }
      else ctx.drawImage(this._bgCanvas, 0, 0);
    } else if (c.bgType === 'solid') { ctx.fillStyle = c.bg[0]; ctx.fillRect(0, 0, w, h); }
    else {
      // Smooth gradients band visibly after video compression. Bake it once with fine dither noise instead.
      const key = `g${w}x${h}|${c.bg[0]}|${c.bg[1]}`;
      if (key !== this._gKey) {
        const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, h) : Object.assign(document.createElement('canvas'), { width: w, height: h });
        const x = cv.getContext('2d');
        const g = x.createLinearGradient(0, 0, w * 0.3, h);
        g.addColorStop(0, c.bg[0]); g.addColorStop(1, c.bg[1]);
        x.fillStyle = g; x.fillRect(0, 0, w, h);
        try {
          const img = x.getImageData(0, 0, w, h), d = img.data;
          let seed = 0x9e3779b9;
          for (let i = 0; i < d.length; i += 4) {
            seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
            const n = ((seed >>> 0) % 5) - 2;                       // −2…+2 levels
            d[i] += n; d[i + 1] += n; d[i + 2] += n;
          }
          x.putImageData(img, 0, 0);
        } catch { /* canvas not readable: keep the plain gradient */ }
        this._gCanvas = cv; this._gKey = key;
      }
      ctx.drawImage(this._gCanvas, 0, 0);
    }
  }

  draw(ctx, t, w, h) {
    const c = this.cfg;
    this._layout();
    this.analyse(t);
    this._background(ctx, w, h);
    const v = this.vals, n = v.length, unit = Math.min(w, h);
    // symmetric view: low frequencies in the middle
    const val = i => (c.symmetry ? v[Math.min(n - 1, Math.floor(Math.abs(i - (n - 1) / 2) * 2 * (n / (n + 1))))] : v[i]);
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    if (c.glow > 0) { ctx.shadowColor = c.colors[Math.floor(c.colors.length / 2)]; ctx.shadowBlur = c.glow * unit / 260; }
    const aw = w * c.width, x0 = (w - aw) / 2, cy = h * c.posY, maxH = h * c.height;

    if (c.style === 'bars' || c.style === 'mirror') {
      const mirror = c.style === 'mirror', step = aw / n, bw = Math.max(1, step * c.thickness), rad = (bw / 2) * c.roundness;
      const base = mirror ? cy : cy + maxH / 2, minH = Math.max(unit * 0.006, bw * 0.4);
      const p = new Path2D(), pr = new Path2D();
      for (let i = 0; i < n; i++) {
        const bh = Math.max(minH, val(i) * maxH * (mirror ? 0.5 : 1)), x = x0 + i * step + (step - bw) / 2;
        if (mirror) rr(p, x, base - bh, bw, bh * 2, rad);
        else { rr(p, x, base - bh, bw, bh, rad); if (c.reflect) rr(pr, x, base + unit * 0.012, bw, bh * 0.4, rad); }
      }
      ctx.fillStyle = this._grad(ctx, 0, base - maxH * (mirror ? 0.5 : 1), 0, base + (mirror ? maxH * 0.5 : 0));
      ctx.fill(p);
      if (!mirror && c.reflect) { ctx.shadowBlur = 0; ctx.globalAlpha = 0.16; ctx.fill(pr); ctx.globalAlpha = 1; }
    } else if (c.style === 'blocks' || c.style === 'dots') {
      const step = aw / n, bw = Math.max(1, step * c.thickness), rows = Math.max(4, Math.round(maxH / (bw * (1 + c.blockGap))));
      const cell = maxH / rows, size = Math.min(bw, cell * (1 - c.blockGap * 0.6)), base = cy + maxH / 2;
      const p = new Path2D();
      for (let i = 0; i < n; i++) {
        const lit = Math.max(1, Math.round(val(i) * rows)), x = x0 + i * step + step / 2;
        for (let r = 0; r < lit; r++) {
          const y = base - (r + 0.5) * cell;
          if (c.style === 'dots') { p.moveTo(x + size / 2, y); p.arc(x, y, size / 2, 0, Math.PI * 2); } else rr(p, x - size / 2, y - size / 2, size, size, size / 2 * c.roundness * 0.6);
        }
      }
      ctx.fillStyle = this._grad(ctx, 0, base - maxH, 0, base);
      ctx.fill(p);
    } else if (c.style === 'line' || c.style === 'filled') {
      const pts = [];
      const m = Math.min(n, 96);
      for (let i = 0; i < m; i++) { const j = Math.min(n - 1, Math.round(i * (n - 1) / (m - 1))); pts.push([x0 + (i / (m - 1)) * aw, val(j) * maxH * 0.5]); }
      const curve = (path, sign) => {
        path.moveTo(pts[0][0], cy - sign * pts[0][1]);
        for (let i = 1; i < pts.length - 1; i++) { const mx = (pts[i][0] + pts[i + 1][0]) / 2, my = (sign * -pts[i][1] + sign * -pts[i + 1][1]) / 2; path.quadraticCurveTo(pts[i][0], cy - sign * pts[i][1], mx, cy + my); }
        path.lineTo(pts[pts.length - 1][0], cy - sign * pts[pts.length - 1][1]);
      };
      const top = new Path2D(), bot = new Path2D();
      curve(top, 1); curve(bot, -1);
      ctx.lineWidth = Math.max(2, unit * c.lineWidth * (c.style === 'line' ? 1 : 0.6));
      const g = this._grad(ctx, x0, 0, x0 + aw, 0);
      if (c.style === 'filled') {
        const f = new Path2D(); f.addPath(top);
        const last = pts[pts.length - 1];
        for (let i = pts.length - 1; i >= 0; i--) f.lineTo(pts[i][0], cy + pts[i][1]);
        f.closePath();
        ctx.fillStyle = g; ctx.globalAlpha = 0.55; ctx.fill(f); ctx.globalAlpha = 1;
      }
      ctx.strokeStyle = g; ctx.stroke(top); ctx.stroke(bot);
    } else if (c.style === 'wave') {
      const m = this.mono, k0 = Math.round(t * this.sr), win = Math.round(this.sr * 0.03), cols = Math.min(Math.round(aw), 900);
      ctx.lineWidth = Math.max(2, unit * c.lineWidth);
      const amp = maxH * 0.5 * c.sensitivity;
      const p = new Path2D();
      for (let i = 0; i <= cols; i++) {
        const k = k0 - (win >> 1) + Math.floor((i / cols) * win);
        const s = k >= 0 && k < m.length ? m[k] * this.gain : 0;
        const x = x0 + (i / cols) * aw, y = cy - Math.max(-1, Math.min(1, s)) * amp;
        i ? p.lineTo(x, y) : p.moveTo(x, y);
      }
      ctx.strokeStyle = this._grad(ctx, x0, 0, x0 + aw, 0); ctx.stroke(p);
    } else {                                                                     // circle / ring
      const cx = w / 2, cyc = h * (c.posY < 0.5 ? c.posY : 0.5), pulse = 1 + this.bass * 0.08 * c.ringPulse;
      const r0 = unit * c.radius * pulse, len = unit * 0.2 * (c.height / 0.46), rot = (t * c.spin * Math.PI) / 8;
      const spokes = n * 2;
      const g = this._grad(ctx, cx - r0 - len, cyc - r0 - len, cx + r0 + len, cyc + r0 + len);
      if (c.style === 'circle') {
        const lw = Math.max(1.5, (2 * Math.PI * r0) / spokes * c.thickness);
        ctx.lineWidth = lw; ctx.strokeStyle = g; ctx.lineCap = c.roundness > 0.4 ? 'round' : 'butt';
        const p = new Path2D();
        for (let i = 0; i < spokes; i++) {
          const idx = i < n ? i : spokes - 1 - i, a = (i / spokes) * Math.PI * 2 - Math.PI / 2 + rot;
          const l = Math.max(unit * 0.006, val(idx) * len), ca = Math.cos(a), sa = Math.sin(a);
          p.moveTo(cx + ca * r0, cyc + sa * r0); p.lineTo(cx + ca * (r0 + l), cyc + sa * (r0 + l));
        }
        ctx.stroke(p);
      } else {
        const pts = [];
        const m = 120;
        for (let i = 0; i < m; i++) {
          const f = i / m, sym = f < 0.5 ? f * 2 : (1 - f) * 2, idx = Math.min(n - 1, Math.floor(sym * (n - 1)));
          const a = f * Math.PI * 2 - Math.PI / 2 + rot, l = val(idx) * len;
          pts.push([cx + Math.cos(a) * (r0 + l), cyc + Math.sin(a) * (r0 + l)]);
        }
        const p = new Path2D();
        const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
        let s = mid(pts[m - 1], pts[0]); p.moveTo(s[0], s[1]);
        for (let i = 0; i < m; i++) { const e = mid(pts[i], pts[(i + 1) % m]); p.quadraticCurveTo(pts[i][0], pts[i][1], e[0], e[1]); }
        p.closePath();
        ctx.fillStyle = g; ctx.globalAlpha = 0.28; ctx.fill(p); ctx.globalAlpha = 1;
        ctx.lineWidth = Math.max(2, unit * c.lineWidth); ctx.strokeStyle = g; ctx.stroke(p);
      }
      ctx.shadowBlur = 0;
      this._logo(ctx, cx, cyc, r0 * 0.9, pulse);
      ctx.restore(); this._text(ctx, w, h, unit); this._progress(ctx, t, w, h, unit);
      return;
    }
    ctx.restore();
    if (c.logo) this._logo(ctx, w / 2, Math.max(unit * 0.14, cy - maxH / 2 - unit * 0.12), unit * 0.1 * (c.logoSize / 0.3) * 1.2, 1, true);
    this._text(ctx, w, h, unit); this._progress(ctx, t, w, h, unit);
  }

  _logo(ctx, cx, cy, r, pulse, small) {
    const c = this.cfg, img = c.logo;
    if (!img) return;
    const size = small ? r * 2 : r * 2 * Math.max(0.2, c.logoSize / 0.3 * 0.9) * (c.logoPulse ? 1 + this.bass * 0.04 : 1);
    ctx.save();
    ctx.beginPath();
    if (c.logoShape === 'circle') ctx.arc(cx, cy, size / 2, 0, Math.PI * 2);
    else if (c.logoShape === 'rounded') ctx.roundRect(cx - size / 2, cy - size / 2, size, size, size * 0.18);
    else ctx.rect(cx - size / 2, cy - size / 2, size, size);
    if (c.logoShape !== 'none') ctx.clip();
    const sc = c.logoShape === 'none' ? Math.min(size / img.width, size / img.height) : Math.max(size / img.width, size / img.height);
    ctx.drawImage(img, cx - (img.width * sc) / 2, cy - (img.height * sc) / 2, img.width * sc, img.height * sc);
    ctx.restore();
  }

  _text(ctx, w, h, unit) {
    const c = this.cfg;
    if (!c.title && !c.subtitle) return;
    ctx.save();
    ctx.fillStyle = c.textColor; ctx.textBaseline = 'middle'; ctx.textAlign = c.textAlign;
    const x = c.textAlign === 'left' ? w * 0.07 : c.textAlign === 'right' ? w * 0.93 : w / 2, maxW = w * 0.86;
    const size = Math.max(10, Math.round(unit * c.titleSize)), ff = FONTS[c.font]?.css || FONTS.serif.css;
    const lines = [];
    const wrap = (text, font, limit) => {
      ctx.font = font; const out = []; let line = '';
      for (const word of text.split(/\s+/)) { const test = line ? `${line} ${word}` : word; if (ctx.measureText(test).width > limit && line) { out.push(line); line = word; } else line = test; }
      if (line) out.push(line); return out;
    };
    const tFont = `600 ${size}px ${ff}`, sFont = `400 ${Math.round(size * 0.55)}px ${ff}`;
    const tl = c.title ? wrap(c.title, tFont, maxW).slice(0, 3).map(t => ({ t, font: tFont, lh: size * 1.2, a: 1 })) : [];
    const sl = c.subtitle ? wrap(c.subtitle, sFont, maxW).slice(0, 2).map(t => ({ t, font: sFont, lh: size * 0.75, a: 0.75 })) : [];
    lines.push(...tl, ...sl);
    const total = lines.reduce((n, l) => n + l.lh, 0);
    const top = c.textPos === 'top' ? h * 0.07 : c.textPos === 'center' ? (h - total) / 2 : h * 0.93 - total;
    let y = top;
    for (const l of lines) { ctx.font = l.font; ctx.globalAlpha = l.a; ctx.fillText(l.t, x, y + l.lh / 2); y += l.lh; }
    ctx.restore();
  }

  _progress(ctx, t, w, h, unit) {
    const c = this.cfg;
    if (!c.progress || !this.duration) return;
    const th = Math.max(3, unit * 0.007), f = Math.min(1, t / this.duration);
    ctx.save();
    ctx.globalAlpha = 0.25; ctx.fillStyle = c.progressColor; ctx.fillRect(0, h - th, w, th);
    ctx.globalAlpha = 1; ctx.fillRect(0, h - th, w * f, th);
    ctx.restore();
  }
}
