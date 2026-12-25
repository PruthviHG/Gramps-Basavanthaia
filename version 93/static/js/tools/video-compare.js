// Video Compare: two to four videos side by side, played in perfect sync (together or one at a time, one sound at a time),
// with every measurable difference in a table, a live difference picture, and picture-quality scores (PSNR, SSIM).
import { h, icon, fmtTime, fmtBytes, toast } from '../dom.js';
import { workspace, dropzone, segmented, toggle, notice } from '../ui.js';
import { createPlayer } from '../player.js';
import { decodeFile, bufferChannels, MAX_DECODE_BYTES } from '../audio.js';
import { COLORS, LABELS, SyncVideo, monoOf, findOffset } from '../compare.js';
import { metricTable, trackRow, fx, kbps, qualityBanner } from '../compare-ui.js';

const MAX = 4;
const isVideo = f => /^video\//.test(f.type) || /\.(mp4|mov|webm|mkv|m4v|avi|ogv)$/i.test(f.name);

async function post(url, fd, signal) {
  try { const r = await fetch(url, { method: 'POST', body: fd, signal }); return r.ok ? await r.json() : null; } catch { return null; }
}

export default {
  mount(ctx) {
    const engine = new SyncVideo();
    const tracks = [];                       // { file, name, url, video, cell, probe, quality }
    let hear = 0, diffOn = false, diffAgainst = 1, diffTimer = 0, busy = 0;
    const errorSlot = h('div'), listSlot = h('div', { class: 'stack' }), gridEl = h('div', { class: 'vc-grid' });
    const tableSlot = h('div'), hearSlot = h('div'), toolsSlot = h('div', { class: 'stack' });
    const player = createPlayer(engine, { label: 'Synced player' });
    const readout = h('div', { class: 'small muted' });
    const diffCanvas = h('canvas', { width: 320, height: 180 });
    const diffCell = h('div', { class: 'vc-cell', hidden: true }, h('span', { class: 'mt-tag', style: 'background:#888' }, 'Δ'), diffCanvas);
    ctx.onCleanup(() => { player.destroy(); engine.destroy(); clearInterval(diffTimer); tracks.forEach(t => URL.revokeObjectURL(t.url)); });
    ctx.keepAlive?.(() => busy > 0);

    const zone = dropzone({ title: 'Drop two to four videos, or click to choose', multiple: true, compact: true, accept: 'video/*,.mp4,.mov,.webm,.mkv,.m4v,.avi', onFiles: fs => add(fs.filter(isVideo)) });
    const speedSeg = segmented({ label: 'Speed', options: [{ value: '0.25', label: '¼×' }, { value: '0.5', label: '½×' }, { value: '1', label: '1×' }, { value: '2', label: '2×' }], value: '1', onChange: v => { engine.rate = +v; } });
    const stepBtn = (dir) => { const b = h('button', { type: 'button', class: 'icon-btn', 'aria-label': dir < 0 ? 'Previous frame' : 'Next frame', title: dir < 0 ? 'Previous frame' : 'Next frame' }, icon(dir < 0 ? 'arrowLeft' : 'chevronUp', 16)); if (dir > 0) b.style.transform = 'rotate(90deg)'; b.addEventListener('click', () => engine.step(dir, fps())); return b; };
    const fps = () => Math.max(...tracks.map(t => t.probe?.video?.fps || 0), 24);
    const diffTg = toggle({ label: 'Show the difference picture', checked: false, onChange: v => { diffOn = v; paintDiffSetup(); } });
    const alignBtn = h('button', { type: 'button', class: 'btn' }, icon('sliders', 16), 'Line up by sound');
    const resetBtn = h('button', { type: 'button', class: 'btn ghost' }, 'Reset timing');
    alignBtn.addEventListener('click', alignBySound);
    resetBtn.addEventListener('click', () => { engine.offsets = engine.offsets.map(() => 0); engine.seek(engine.time); paintList(); toast('Timing reset.'); });

    async function add(files) {
      const room = MAX - tracks.length;
      if (room <= 0) { toast(`Up to ${MAX} videos at a time.`, 'error'); return; }
      const take = files.slice(0, room);
      busy++;
      for (const f of take) {
        const url = URL.createObjectURL(f);
        const v = h('video', { src: url, playsinline: true, preload: 'auto', muted: true });
        const ok = await new Promise(res => { v.addEventListener('loadeddata', () => res(true), { once: true }); v.addEventListener('error', () => res(false), { once: true }); });
        const t = { file: f, name: f.name, url, video: v, probe: null, quality: null, ok };
        if (!ok) errorSlot.replaceChildren(notice('error', `“${f.name}” cannot be played in this browser, but its facts are still measured below.`));
        tracks.push(t);
        const fd = new FormData(); fd.append('file', f, f.name);
        post('/compare/probe', fd).then(p => { t.probe = p || false; renderTable(); });
        rebuild();
      }
      busy--;
      measureQuality();
    }
    function remove(i) { URL.revokeObjectURL(tracks[i].url); tracks.splice(i, 1); engine.offsets.splice(i, 1); hear = 0; diffAgainst = 1; rebuild(); measureQuality(); }

    function rebuild() {
      const playable = tracks.filter(t => t.ok);
      engine.setVideos(playable.map(t => t.video));
      engine.setListen(hear >= playable.length ? 0 : hear);
      gridEl.style.setProperty('--cols', String(tracks.length <= 1 ? 1 : 2));
      gridEl.replaceChildren(...tracks.map((t, i) => {
        const cell = h('div', { class: `vc-cell${hear === i ? ' hear' : ''}` }, h('span', { class: 'mt-tag', style: `background:${COLORS[i]}` }, LABELS[i]), t.ok ? t.video : null);
        cell.addEventListener('click', () => { hear = i; engine.setListen(i); paintList(); gridEl.querySelectorAll('.vc-cell').forEach((c, k) => c.classList.toggle('hear', k === i)); });
        t.cell = cell; return cell;
      }), diffCell);
      zone.hidden = tracks.length >= MAX;
      paintList(); paintHear(); paintDiffSetup(); renderTable();
    }
    function paintList() {
      listSlot.replaceChildren(...tracks.map((t, i) => trackRow({ i, name: t.name, soloOn: hear === i,
        meta: `${t.probe?.duration ? fmtTime(t.probe.duration) : t.video.duration ? fmtTime(t.video.duration) : ''} · ${fmtBytes(t.file.size)}${engine.offsets[i] ? ` · moved ${(engine.offsets[i] * 1000).toFixed(0)} ms` : ''}`,
        onSolo: () => { hear = i; engine.setListen(i); paintList(); paintHear(); gridEl.querySelectorAll('.vc-cell').forEach((c, k) => c.classList.toggle('hear', k === i)); }, onRemove: () => remove(i) })));
      toolsSlot.replaceChildren(...(tracks.length > 1 ? [h('div', { class: 'vc-bar' }, alignBtn, resetBtn)] : []));
    }
    function paintHear() {
      hearSlot.replaceChildren();
      if (tracks.length < 2) return;
      const seg = segmented({ label: 'Sound from', options: [...tracks.map((_, i) => ({ value: String(i), label: LABELS[i] })), { value: 'all', label: 'All' }], value: hear === 'all' ? 'all' : String(hear),
        onChange: v => { hear = v === 'all' ? 'all' : +v; engine.setListen(hear); paintList(); gridEl.querySelectorAll('.vc-cell').forEach((c, k) => c.classList.toggle('hear', hear === 'all' || k === hear)); } });
      hearSlot.append(seg.el);
    }

    /* ---------------- difference picture */
    function paintDiffSetup() {
      clearInterval(diffTimer);
      const can = diffOn && tracks.filter(t => t.ok).length >= 2;
      diffCell.hidden = !can;
      readout.textContent = '';
      if (!can) return;
      const A = tracks[0].video, ca = document.createElement('canvas'), cb = document.createElement('canvas');
      diffTimer = setInterval(() => {
        const B = tracks[Math.min(diffAgainst, tracks.length - 1)].video;
        if (!A.videoWidth || !B.videoWidth) return;
        const w = 320, hh = Math.round(w * A.videoHeight / A.videoWidth);
        for (const c of [ca, cb, diffCanvas]) { c.width = w; c.height = hh; }
        const ga = ca.getContext('2d', { willReadFrequently: true }), gb = cb.getContext('2d', { willReadFrequently: true });
        ga.drawImage(A, 0, 0, w, hh); gb.drawImage(B, 0, 0, w, hh);
        const da = ga.getImageData(0, 0, w, hh), db = gb.getImageData(0, 0, w, hh), out = new ImageData(w, hh);
        let se = 0, ab = 0;
        for (let k = 0; k < da.data.length; k += 4) {
          for (let c = 0; c < 3; c++) { const d = da.data[k + c] - db.data[k + c]; se += d * d; ab += Math.abs(d); out.data[k + c] = Math.min(255, Math.abs(d) * 6); }
          out.data[k + 3] = 255;
        }
        diffCanvas.getContext('2d').putImageData(out, 0, 0);
        const n = da.data.length / 4 * 3, mse = se / n;
        readout.textContent = `This frame, ${LABELS[0]} against ${LABELS[Math.min(diffAgainst, tracks.length - 1)]}: average difference ${(ab / n / 2.55).toFixed(2)} %  ·  ${mse < 1e-9 ? 'identical' : `PSNR ${(10 * Math.log10(255 * 255 / mse)).toFixed(1)} dB`}`;
      }, 140);
    }

    async function alignBySound() {
      if (tracks.length < 2) return;
      busy++; alignBtn.disabled = true;
      try {
        const get = async t => { if (t.file.size > MAX_DECODE_BYTES) throw new Error('too big'); const b = await decodeFile(t.file, 11025); return monoOf(bufferChannels(b)); };
        const a = await get(tracks[0]);
        for (let i = 1; i < tracks.length; i++) {
          try { const b = await get(tracks[i]);  /* a clip that starts later is moved back, so the same moment shows in every picture */ engine.offsets[i] = -findOffset(a, b, 11025, 10) / 11025; }
          catch { toast(`${LABELS[i]} has no readable sound to line up with.`, 'error'); }
        }
        engine.seek(engine.time); paintList(); toast('Lined up by their sound.');
      } finally { busy--; alignBtn.disabled = false; }
    }

    /* ---------------- measurements */
    async function measureQuality() {
      if (tracks.length < 2) return;
      const A = tracks[0];
      for (let i = 1; i < tracks.length; i++) {
        const t = tracks[i]; if (t.quality) continue;
        t.quality = 'working'; renderTable();
        const fd = new FormData(); fd.append('ref', A.file, A.name); fd.append('test', t.file, t.name);
        t.quality = (await post('/compare/quality', fd)) || false; renderTable();
      }
    }
/** 0–100 from the picture's measurable properties: size, detail per pixel (counting how efficient the codec is), smoothness, colour. */
    function scoreVideo() {
      const V = tracks.map(t => (t.probe === null ? null : t.probe?.video || false));
      if (V.some(v => v === null || v === false)) return null;
      const EFF = { av1: 1.9, hevc: 1.6, h265: 1.6, vp9: 1.5, h264: 1, avc: 1, mpeg4: 0.55, mpeg2video: 0.4, mjpeg: 0.5, prores: 4, dnxhd: 4, ffv1: 6 };
      const raw = V.map((v, i) => {
        const px = (v.width || 0) * (v.height || 0), fps = v.fps || 30;
        const br = v.bitrate || Math.max(0, (tracks[i].probe.bitrate || 0) - (tracks[i].probe.audio?.bitrate || 0));
        const eff = ((EFF[(v.codec || '').toLowerCase()] ?? 1) * br) / Math.max(1, px * fps);
        const chroma = /444|rgb|gbr/.test(v.pix_fmt || '') ? 1 : /422/.test(v.pix_fmt || '') ? 0.92 : 0.84;
        const depth = /10|12/.test(v.pix_fmt || '') ? 1.05 : 1;
        return { px, fps, eff, chroma: chroma * depth };
      });
      const mx = k => Math.max(...raw.map(r => r[k])) || 1;
      const sc = raw.map(r => 100 * (0.40 * r.px / mx('px') + 0.35 * Math.min(1, r.eff / Math.max(mx('eff'), 1e-9)) + 0.15 * r.fps / mx('fps') + 0.10 * r.chroma / mx('chroma')));
      const w = sc.indexOf(Math.max(...sc)), reasons = tracks.map(() => []);
      raw.forEach((r, i) => { if (i !== w) return; const o = raw.filter((_, k) => k !== i);
        if (r.px > Math.max(...o.map(x => x.px)) * 1.05) reasons[i].push('more pixels');
        if (r.eff > Math.max(...o.map(x => x.eff)) * 1.1) reasons[i].push('more detail kept per pixel');
        if (r.fps > Math.max(...o.map(x => x.fps)) * 1.05) reasons[i].push('smoother motion');
        if (r.chroma > Math.max(...o.map(x => x.chroma)) * 1.02) reasons[i].push('richer colour'); });
      return { sc, reasons };
    }
    function renderTable() {
      tableSlot.replaceChildren();
      if (!tracks.length) return;
      const P = tracks.map(t => t.probe || null), V = P.map(p => p?.video || null), Au = P.map(p => p?.audio || null), L = P.map(p => p?.loudness || null);
      const nv = f => V.map(v => (v ? f(v) : null));
      const q = tracks.map(t => (t.quality && typeof t.quality === 'object' ? t.quality : null));
      const rows = [
        { group: 'File', label: 'Size', vals: tracks.map(t => fmtBytes(t.file.size)), nums: tracks.map(t => t.file.size / 1048576), digits: 2, unit: 'MB' },
        { label: 'Container', vals: P.map(p => p?.container?.split(',')[0] || null) },
        { label: 'Length', vals: P.map((p, i) => (p?.duration ? fmtTime(p.duration, true) : tracks[i].video.duration ? fmtTime(tracks[i].video.duration, true) : null)), nums: P.map(p => p?.duration ?? null), digits: 2, unit: 's' },
        { best: 'high', label: 'Total bitrate', vals: P.map(p => kbps(p?.bitrate)), nums: P.map(p => (p?.bitrate ? p.bitrate / 1000 : null)), digits: 0, unit: 'kb/s' },
        { label: 'Checksum (SHA-256)', vals: P.map(p => (p?.sha256 ? p.sha256.slice(0, 12) + '…' : null)) },
        { group: 'Picture', label: 'Codec', vals: nv(v => `${v.codec}${v.profile ? ` (${v.profile})` : ''}`) },
        { best: 'high', label: 'Size in pixels', vals: nv(v => (v.width ? `${v.width} × ${v.height}` : null)), nums: nv(v => (v.width ? v.width * v.height / 1e6 : null)), digits: 2, unit: 'MP' },
        { label: 'Shape', vals: nv(v => v.dar || null) },
        { best: 'high', label: 'Frames per second', vals: nv(v => fx(v.fps, 3)), nums: nv(v => v.fps), digits: 3 },
        { label: 'Frames (about)', vals: nv(v => (v.frames_est ? String(v.frames_est) : null)), nums: nv(v => v.frames_est ?? null), digits: 0 },
        { best: 'high', label: 'Picture bitrate', vals: nv(v => kbps(v.bitrate)), nums: nv(v => (v.bitrate ? v.bitrate / 1000 : null)), digits: 0, unit: 'kb/s' },
        { label: 'Colour format', vals: nv(v => v.pix_fmt || null) },
        { label: 'Colour space', vals: nv(v => v.color || null) },
        { group: 'Quality against A', label: 'PSNR (higher is closer)', vals: q.map((x, i) => (i === 0 ? '—' : x ? (x.identical ? 'identical' : fx(x.psnr?.average, 2, ' dB')) : tracks[i].quality === 'working' ? 'measuring…' : null)), nums: q.map((x, i) => (i && x && !x.identical ? x.psnr?.average ?? null : null)), digits: 2, unit: 'dB' },
        { label: 'Worst frame PSNR', vals: q.map((x, i) => (i === 0 ? '—' : x ? (x.identical ? 'identical' : fx(x.psnr?.min, 2, ' dB')) : null)) },
        { label: 'SSIM (1.000 = same)', vals: q.map((x, i) => (i === 0 ? '—' : x ? fx(x.ssim?.all, 4) : null)) },
        { group: 'Sound', label: 'Audio codec', vals: Au.map(a => (a ? `${a.codec}${a.profile ? ` (${a.profile})` : ''}` : P[0] === null ? null : 'none')) },
        { best: 'high', label: 'Sample rate', vals: Au.map(a => (a?.rate ? `${a.rate} Hz` : null)), nums: Au.map(a => a?.rate ?? null), digits: 0, unit: 'Hz' },
        { label: 'Channels', vals: Au.map(a => a?.layout || null) },
        { best: 'high', label: 'Audio bitrate', vals: Au.map(a => kbps(a?.bitrate)), nums: Au.map(a => (a?.bitrate ? a.bitrate / 1000 : null)), digits: 0, unit: 'kb/s' },
        { label: 'Integrated loudness', vals: L.map(l => fx(l?.integrated, 1, ' LUFS')), nums: L.map(l => l?.integrated ?? null), digits: 1, unit: 'LU' },
        { label: 'Loudness range', vals: L.map(l => fx(l?.range, 1, ' LU')), nums: L.map(l => l?.range ?? null), digits: 1, unit: 'LU' },
        { label: 'True peak', vals: L.map(l => fx(l?.true_peak, 1, ' dBTP')), nums: L.map(l => l?.true_peak ?? null), digits: 1, unit: 'dB' },
      ];
      const bs = scoreVideo();
      const banner = bs && qualityBanner(tracks.map(t => t.name), bs.sc, bs.reasons, 'Estimated from the picture\'s size, how much detail is kept per pixel (counting codec efficiency), frame rate and colour format. PSNR and SSIM below measure closeness to A, which is only "better" if A is your original.');
      tableSlot.append(h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Measurements')), banner, metricTable(tracks.map(t => t.name), rows)));
    }

    ctx.root.append(workspace({
      title: 'Video Compare',
      main: [
        h('section', { class: 'card stack' }, gridEl, player.el, h('div', { class: 'vc-bar' }, stepBtn(-1), stepBtn(1), speedSeg.el), readout),
        tableSlot,
      ],
      side: [h('section', { class: 'card stack' }, zone, listSlot, errorSlot, hearSlot, toolsSlot, diffTg.el)],
    }));
  },
};
