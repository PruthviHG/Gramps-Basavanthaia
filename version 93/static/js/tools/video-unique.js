// Unique Frames: finds the pictures of a video that really differ from each other.
// The video is read once into small fingerprints; the uniqueness slider then re-sorts them instantly, so the pictures update while you drag.
import { h, icon, toast, fmtTime, fmtBytes, isAbort, abortError } from '../dom.js';
import { workspace, slider, selectBox, progress, notice, dropzone, fileChip } from '../ui.js';
import { downloadBlob, baseName } from '../audio.js';
import { planArchives, writeZipToStream, buildZipBlob } from '../zip.js';
import { frameGrid } from '../frame-grid.js';

const FORMATS = { jpg: { mime: 'image/jpeg', label: 'JPG (small)' }, png: { mime: 'image/png', label: 'PNG (lossless, big)' }, webp: { mime: 'image/webp', label: 'WebP (small, sharp)' } };
const SW = 32, SH = 18, SN = SW * SH, PIXEL_STEP = 20, THUMB_W = 320;
const stamp = t => { const ms = Math.round(t * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}h${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}m${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}s${String(ms % 1000).padStart(3, '0')}`; };

/** Indexes of the samples that differ from every picture kept so far by at least `pct` percent of their area. */
export function pickUnique(samples, pct) {
  const need = Math.max(1, Math.ceil(SN * pct / 100)), keep = [];
  for (let i = 0; i < samples.length; i++) {
    const a = samples[i].sig;
    let unique = true;
    for (let k = keep.length - 1; k >= 0 && unique; k--) {
      const b = samples[keep[k]].sig;
      let d = 0;
      for (let p = 0; p < SN; p++) { const x = a[p] - b[p]; if (x > PIXEL_STEP || x < -PIXEL_STEP) { d++; if (d >= need) break; } }
      if (d < need) unique = false;
    }
    if (unique) keep.push(i);
  }
  return keep;
}

export default {
  mount(ctx) {
    let file = null, url = null, vid = null, dur = 0, vw = 0, vh = 0;
    let samples = [], kept = [], busy = false, scanning = false, ac = null, step = 0.5, raf = 0, lastPick = 0;
    const errorSlot = h('div'), prog = progress(), saveProg = progress();
    const loaderSlot = h('div', { class: 'loader' });
    const previewSlot = h('div', { class: 'stack' });

    const grid = frameGrid({ onOpen: () => {}, onDownload: i => saveOne(i), onSelection: () => paintActions() });
    const counter = h('div', { class: 'uf-count', role: 'status', 'aria-live': 'polite' });
    const uniq = slider({ label: 'Uniqueness', min: 1, max: 100, step: 1, decimals: 0, suffix: '%', nudge: 1, defaultValue: 10, value: 10, labelStep: 33, majorStep: 33,
      hint: 'Low keeps almost every change. High keeps only pictures that look completely different from all the others.', onInput: () => schedule() });
    const fmtSel = selectBox({ label: 'Image format', options: Object.entries(FORMATS).map(([value, f]) => ({ value, label: f.label })), value: 'jpg' });
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('search', 16), 'Find unique frames');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const zipBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('download', 16), 'Download (ZIP)');
    const folderBtn = h('button', { type: 'button', class: 'btn', hidden: !window.showDirectoryPicker, disabled: true }, icon('file', 16), 'Save to a folder');
    const mk = (label, fn) => { const b = h('button', { type: 'button', class: 'btn small' }, label); b.addEventListener('click', fn); return b; };
    const selInfo = h('div', { class: 'muted small fg-info grow', role: 'status' });
    const selBar = h('div', { class: 'fg-bar' }, mk('Select all', () => grid.selectAll()), mk('None', () => grid.selectNone()), mk('Invert', () => grid.invert()), selInfo);
    const resultsCard = h('section', { class: 'card stack', hidden: true });

    /* ---------- file */
    const zone = dropzone({ title: 'Drop a video here, or click to choose', hint: 'MP4, WEBM, MOV … It stays on your computer.', accept: 'video/*,.mp4,.webm,.mov,.m4v,.mkv,.ogv', onFiles: fs => loadFile(fs[0]) });
    function release() {
      clearResults();
      if (url) URL.revokeObjectURL(url);
      vid?.removeAttribute('src'); vid?.load?.();
      file = url = vid = null; dur = 0;
    }
    function loadFile(f) {
      stop(true); release(); errorSlot.replaceChildren(); previewSlot.replaceChildren(); goBtn.disabled = true;
      file = f; url = URL.createObjectURL(f);
      const v = h('video', { class: 'frame-preview', controls: true, preload: 'metadata', muted: true, playsinline: true, src: url });
      loaderSlot.replaceChildren(h('div', { class: 'file-chip' }, h('span', { class: 'spinner' }), h('div', { class: 'file-info' }, h('div', { class: 'file-name' }, f.name), h('div', { class: 'file-meta' }, 'Reading the video…'))));
      v.addEventListener('loadedmetadata', () => {
        if (file !== f) return;
        if (!v.videoWidth || !Number.isFinite(v.duration)) { fail('This video could not be read. Try an MP4 or WebM file.'); return; }
        vid = v; dur = v.duration; vw = v.videoWidth; vh = v.videoHeight;
        step = Math.min(2, Math.max(0.2, dur / 4000));
        loaderSlot.replaceChildren(fileChip({ name: f.name, meta: `${fmtTime(dur)} · ${vw}×${vh} · ${fmtBytes(f.size)}`, onRemove: clear, removeLabel: 'Remove this video' }));
        previewSlot.replaceChildren(v);
        goBtn.disabled = false;
      }, { once: true });
      v.addEventListener('error', () => { if (file === f && !vid) fail('This video could not be read. Try an MP4 or WebM file (H.264 / VP9).'); }, { once: true });
    }
    function fail(msg) { loaderSlot.replaceChildren(zone, notice('error', msg)); if (url) URL.revokeObjectURL(url); file = url = null; }
    function clear() { stop(true); release(); previewSlot.replaceChildren(); loaderSlot.replaceChildren(zone); goBtn.disabled = true; errorSlot.replaceChildren(); }

    /* ---------- scanning */
    const seekTo = (v, t, signal) => new Promise((resolve, reject) => {
      let done = false;
      const fin = ok => { if (done) return; done = true; clearTimeout(tm); v.removeEventListener('seeked', onS); signal?.removeEventListener('abort', onA); ok ? resolve() : reject(new Error('Seek timed out')); };
      const onS = () => fin(true), onA = () => { done = true; clearTimeout(tm); v.removeEventListener('seeked', onS); reject(abortError()); };
      const tm = setTimeout(() => fin(false), 15000);
      v.addEventListener('seeked', onS); signal?.addEventListener('abort', onA, { once: true });
      if (Math.abs(v.currentTime - t) < 1e-4) { requestAnimationFrame(() => fin(true)); return; }
      v.currentTime = t;
    });
    function setBusy(b) { busy = b; goBtn.hidden = b; cancelBtn.hidden = !b; paintActions(); }
    function stop(silent) { const was = scanning; ac?.abort(); ac = null; scanning = false; prog.hide(); if (busy) setBusy(false); if (!silent && was) toast('Stopped.'); }
    function clearResults() { samples = []; kept = []; grid.setFrames([]); resultsCard.hidden = true; counter.textContent = ''; }

    async function scan() {
      if (!file || busy) return;
      errorSlot.replaceChildren(); clearResults();
      const a = ac = new AbortController(), signal = a.signal;
      setBusy(true); scanning = true; prog.set(0, 'Starting…');
      const v = h('video', { muted: true, preload: 'auto', playsinline: true, src: url });
      const small = document.createElement('canvas'); small.width = SW; small.height = SH;
      const sx = small.getContext('2d', { willReadFrequently: true, alpha: false }); sx.imageSmoothingQuality = 'high';
      const tw = Math.min(THUMB_W, vw), th = Math.max(2, Math.round(tw * vh / vw));
      const big = document.createElement('canvas'); big.width = tw; big.height = th;
      const bx = big.getContext('2d', { alpha: false }); bx.imageSmoothingQuality = 'high';
      const n = Math.max(1, Math.floor(dur / step) + 1), t0 = performance.now();
      resultsCard.hidden = false;
      try {
        await new Promise((res, rej) => { if (v.readyState >= 2) res(); else { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error('The video could not be opened.')), { once: true }); } });
        for (let i = 0; i < n; i++) {
          if (signal.aborted) throw abortError();
          const t = Math.min(i * step, Math.max(0, dur - 0.02));
          await seekTo(v, t, signal);
          sx.drawImage(v, 0, 0, SW, SH);
          const px = sx.getImageData(0, 0, SW, SH).data, sig = new Uint8Array(SN);
          for (let p = 0, q = 0; p < SN; p++, q += 4) sig[p] = (px[q] * 77 + px[q + 1] * 150 + px[q + 2] * 29) >> 8;
          bx.drawImage(v, 0, 0, tw, th);
          const blob = await new Promise(r => big.toBlob(r, 'image/jpeg', 0.72));
          samples.push({ t, sig, blob });
          if (i % 3 === 0 || i === n - 1) {
            const f = (i + 1) / n, el = (performance.now() - t0) / 1000;
            prog.set(f, `Looking at the video… ${Math.round(f * 100)}%${f > 0.03 ? ` · about ${fmtTime(Math.max(0, el / f - el))} left` : ''}`);
            schedule();
          }
          if (i % 8 === 0) await new Promise(r => setTimeout(r, 0));
        }
        prog.hide(); scanning = false; setBusy(false); ac = null; schedule(true);
      } catch (e) {
        prog.hide(); scanning = false; setBusy(false); ac = null; schedule(true);
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', `${e.message || 'Could not read the video.'}${samples.length ? ' The part read so far is kept.' : ''}`));
      } finally { v.removeAttribute('src'); v.load?.(); }
    }

    /* ---------- live results */
    function schedule(now) {
      if (raf) return;
      const wait = now ? 0 : Math.max(0, 120 - (performance.now() - lastPick));
      raf = setTimeout(() => { raf = 0; repaint(); }, wait);
    }
    function repaint() {
      lastPick = performance.now();
      if (!samples.length) return;
      const pct = uniq.value, idx = pickUnique(samples, pct);
      const base = baseName(file?.name || 'video');
      kept = idx.map((s, i) => ({ t: samples[s].t, blob: samples[s].blob, name: `${base}_unique_${String(i + 1).padStart(5, '0')}_${stamp(samples[s].t)}` }));
      grid.setAspect(vw && vh ? vw / vh : 16 / 9);
      grid.setFrames(kept);
      counter.replaceChildren(h('span', { class: 'uf-num' }, kept.length.toLocaleString()), h('span', { class: 'uf-of' }, ` unique ${kept.length === 1 ? 'frame' : 'frames'} of ${samples.length.toLocaleString()} checked${scanning ? ' so far' : ''}`));
      paintActions();
    }
    function paintActions() {
      const n = grid.selected.length;
      const can = kept.length > 0 && !busy;
      zipBtn.disabled = folderBtn.disabled = !can;
      zipBtn.lastChild.textContent = n === 0 ? 'Download all (ZIP)' : n === 1 ? 'Download this frame' : `Download ${n.toLocaleString()} selected (ZIP)`;
      folderBtn.lastChild.textContent = n ? 'Save selected to a folder' : 'Save to a folder';
      selInfo.textContent = n ? `${n.toLocaleString()} of ${grid.count.toLocaleString()} selected` : 'Click to select, Shift-click for a range';
    }
    const chosen = () => { const s = grid.selected; return s.length ? s.map(i => kept[i]) : kept; };

    /* ---------- full-size export: only the chosen moments are read again at full quality */
    async function render(list, signal, onStep) {
      const v = h('video', { muted: true, preload: 'auto', playsinline: true, src: url });
      const ext = fmtSel.value, fmt = FORMATS[ext];
      const cv = document.createElement('canvas'); cv.width = vw; cv.height = vh;
      const cx = cv.getContext('2d', { alpha: false });
      const out = [];
      try {
        await new Promise((res, rej) => { if (v.readyState >= 2) res(); else { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error('The video could not be opened.')), { once: true }); } });
        for (let i = 0; i < list.length; i++) {
          if (signal.aborted) throw abortError();
          await seekTo(v, Math.min(list[i].t, Math.max(0, dur - 0.02)), signal);
          cx.drawImage(v, 0, 0, vw, vh);
          const blob = await new Promise(r => cv.toBlob(r, fmt.mime, 0.92));
          if (!blob) throw new Error('The browser could not create the picture.');
          out.push({ name: `${list[i].name}.${ext}`, blob });
          onStep?.((i + 1) / list.length, i + 1);
        }
      } finally { v.removeAttribute('src'); v.load?.(); }
      return out;
    }
    async function saveOne(i) {
      if (!kept[i] || busy) return;
      busy = true;
      try { const [f] = await render([kept[i]], new AbortController().signal); downloadBlob(f.blob, f.name); }
      catch (e) { toast(e.message || 'Could not save that frame.', 'error'); }
      finally { busy = false; paintActions(); }
    }
    async function saveZip() {
      const list = chosen(); if (!list.length || busy) return;
      const my = ac = new AbortController(); busy = true; paintActions();
      try {
        const files = await render(list, my.signal, (f, k) => saveProg.set(f, `Making full-size pictures… ${k} of ${list.length}`));
        const parts = planArchives(files), base = baseName(file?.name || 'video');
        for (let k = 0; k < parts.length; k++) {
          const name = parts.length > 1 ? `${base}-unique-part${k + 1}.zip` : `${base}-unique-frames.zip`;
          const blob = await buildZipBlob(parts[k], f => saveProg.set(f, `Building the ZIP… ${Math.round(f * 100)}%`), my.signal);
          downloadBlob(blob, name);
          await new Promise(r => setTimeout(r, 400));
        }
        toast('ZIP saved.');
      } catch (e) { if (!isAbort(e)) toast(e.message || 'Could not build the ZIP.', 'error', 6000); }
      finally { saveProg.hide(); busy = false; ac = null; paintActions(); }
    }
    async function saveFolder() {
      const list = chosen(); if (!list.length || busy || !window.showDirectoryPicker) return;
      let dir;
      try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); } catch { return; }
      const my = ac = new AbortController(); busy = true; paintActions();
      try {
        const files = await render(list, my.signal, (f, k) => saveProg.set(f, `Making full-size pictures… ${k} of ${list.length}`));
        for (const f of files) { const fh = await dir.getFileHandle(f.name, { create: true }); const w = await fh.createWritable(); await w.write(f.blob); await w.close(); }
        toast('Frames saved to the folder.');
      } catch (e) { if (!isAbort(e)) toast(e.message || 'Could not save to the folder.', 'error', 6000); }
      finally { saveProg.hide(); busy = false; ac = null; paintActions(); }
    }

    goBtn.addEventListener('click', scan);
    cancelBtn.addEventListener('click', () => stop(false));
    zipBtn.addEventListener('click', saveZip); folderBtn.addEventListener('click', saveFolder);
    ctx.onCleanup(() => { clearTimeout(raf); stop(true); release(); grid.destroy(); });
    loaderSlot.append(zone);
    resultsCard.append(selBar, grid.el);
    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: 'Unique Frames', subtitle: 'Keeps only the pictures of a video that really differ from each other. Move the slider and watch the frames change.',
      main: [h('section', { class: 'card stack compact' }, loaderSlot, previewSlot), resultsCard],
      side: [h('section', { class: 'card stack uf-side' },
        h('div', { class: 'card-head' }, h('h2', null, 'Unique frames')),
        counter, uniq.el,
        h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot,
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Format for the download'), fmtSel.el),
        h('div', { class: 'tool-actions' }, zipBtn, folderBtn), saveProg.el)] }));
    paintActions();
  },
};
