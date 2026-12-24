// Scene + the lettering on top, as one canvas per frame.
import { createScene } from './scene.js';

const SIDE = { A: '#ffd23f', B: '#ff74cf' };
export async function loadFont() {
  try { if (!document.fonts.check('800 20px Poppins')) { const f = new FontFace('Poppins', 'url(/static/mv/poppins-800.woff2)', { weight: '800' }); await f.load(); document.fonts.add(f); } } catch { /* the letters fall back to the system font */ }
}
export function createEngine({ song, title = '', versus = { on: false, A: '', B: '' }, width, height, msaa = 4 }) {
  const gl = document.createElement('canvas'); gl.width = width; gl.height = height;
  const scn = createScene({ canvas: gl, width, height, song, msaa }), out = document.createElement('canvas'); out.width = width; out.height = height;
  const ctx = out.getContext('2d', { alpha: false }); let W = width, H = height, meta = { title, versus };
  function text(str, y, size, color, op = 1, pop = 1) {
    if (!str || op <= 0) return; const u = Math.min(W, H) / 720;
    ctx.save(); ctx.globalAlpha = op; ctx.font = `800 ${size * u}px Poppins, system-ui, sans-serif`; { const wd = ctx.measureText(str).width, mx = W * 0.9; if (wd * pop > mx) pop = mx / wd; } ctx.textAlign = 'center'; ctx.textBaseline = 'top'; ctx.lineJoin = 'round';
    ctx.translate(W / 2, y * H / 1280 + size * u * 0.5); ctx.scale(pop, pop); const dy = -size * u * 0.5;
    ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = 14 * u; ctx.shadowOffsetY = 3 * u; ctx.lineWidth = 5 * u; ctx.strokeStyle = 'rgba(12,14,26,.85)'; ctx.strokeText(str, 0, dy);
    ctx.shadowColor = 'transparent'; ctx.fillStyle = color; ctx.fillText(str, 0, dy); ctx.restore();
  }
  function overlay(info) {
    const u = Math.min(W, H) / 720, g = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    ctx.save(); ctx.setTransform(W * 0.75, 0, 0, H * 0.62, W / 2, H / 2); g.addColorStop(0.55, 'rgba(8,10,22,0)'); g.addColorStop(1, 'rgba(8,10,22,.32)'); ctx.fillStyle = g; ctx.fillRect(-2, -2, 4, 4); ctx.restore();
    const r = scn.rounds[info.cur], k = Math.max(0, Math.min(1, info.since / 0.25)), pop = 1 + 0.18 * Math.exp(-info.since * 9);
    text(meta.title, 192, 45, '#fff');
    if (meta.versus.on) {
      text(meta.versus[r.side] || '', 258, 42, SIDE[r.side], k, pop); text(r.label, 312, 28, '#fff', k);
      // progress dots: one per part, grouped by team, the current one enlarged
      const rad = 11 * u, gap = 14 * u, groups = ['A', 'B'].map((s) => scn.rounds.map((x, i) => i).filter((i) => scn.rounds[i].side === s)), y = (356 + 12) * H / 1280;
      const vsW = 56 * u, wOf = (n) => n * (2 * rad + gap) - gap, total = wOf(groups[0].length) + vsW + wOf(groups[1].length); let x = (W - total) / 2 + rad;
      const row = (idxs, s) => { for (const i of idxs) { ctx.save(); const big = info.cur === i, on = info.cur >= i, rr = big ? rad * 1.45 : rad; ctx.beginPath(); ctx.arc(x, y, rr, 0, 7); ctx.fillStyle = on ? SIDE[s] : '#232a3c'; if (big) { ctx.shadowColor = SIDE[s]; ctx.shadowBlur = 18 * u; } ctx.fill(); ctx.lineWidth = 2 * u; ctx.strokeStyle = SIDE[s]; ctx.shadowColor = 'transparent'; ctx.stroke(); ctx.restore(); x += 2 * rad + gap; } };
      row(groups[0], 'A'); ctx.save(); ctx.font = `800 ${24 * u}px Poppins, system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.lineWidth = 4 * u; ctx.strokeStyle = 'rgba(12,14,26,.85)'; ctx.fillStyle = '#fff'; ctx.strokeText('VS', x - rad - gap / 2 + vsW / 2 - 2 * u, y); ctx.fillText('VS', x - rad - gap / 2 + vsW / 2 - 2 * u, y); ctx.restore();
      x += vsW - gap; row(groups[1], 'B');
    } else text(r.label, 258, 42, '#fff', k, pop);
  }
  return {
    duration: scn.duration, rounds: scn.rounds, width: () => W, height: () => H,
    setMeta(m) { meta = { ...meta, ...m }; },
    frame(t) { const info = scn.draw(t); ctx.drawImage(gl, 0, 0, W, H); overlay(info); return out; },
    resize(w, h) { W = out.width = w; H = out.height = h; gl.width = w; gl.height = h; scn.resize(w, h); },
    out, dispose() { scn.dispose(); },
  };
}
