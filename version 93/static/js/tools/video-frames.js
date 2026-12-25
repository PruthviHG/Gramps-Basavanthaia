// Video to Frames: pick pictures out of a video at a steady rate (for example 1 frame every 2 seconds, or 30 frames per second).
// The video is never uploaded and never fully loaded into memory, so any length works.
import { h, icon, toast, fmtTime, fmtBytes, parseTime, isAbort, abortError } from '../dom.js';
import { workspace, selectBox, segmented, numberField, progress, notice, dropzone, fileChip, openModal } from '../ui.js';
import { downloadBlob, baseName } from '../audio.js';
import { reveal, scrollToSee } from '../motion.js';
import { planArchives, writeZipToStream, buildZipBlob } from '../zip.js';
import { frameGrid } from '../frame-grid.js';
import { queueView, runQueue, openSink, uniqueBases } from '../batch.js';

const FORMATS = { png: { mime: 'image/png', label: 'PNG (lossless, big)' }, jpg: { mime: 'image/jpeg', label: 'JPG (small)' }, webp: { mime: 'image/webp', label: 'WebP (small, sharp)' } };
const SCALES = [{ v: '0', l: 'Original size' }, { v: '2160', l: 'Up to 2160 px tall (4K)' }, { v: '1080', l: 'Up to 1080 px tall' }, { v: '720', l: 'Up to 720 px tall' }, { v: '480', l: 'Up to 480 px tall' }];
const MAX_FRAMES = 100000;

const stamp = t => { const ms = Math.round(t * 1000); return `${String(Math.floor(ms / 3600000)).padStart(2, '0')}h${String(Math.floor(ms / 60000) % 60).padStart(2, '0')}m${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}s${String(ms % 1000).padStart(3, '0')}`; };

export default {
  mount(ctx) {
    let file = null, url = null, vid = null, dur = 0, vw = 0, vh = 0;
    let frames = [];                    // { name, blob, t }
    let busy = false, ac = null, shown = false;
    const errorSlot = h('div'), prog = progress();
    const loaderSlot = h('div', { class: 'loader' });
    const previewSlot = h('div', { class: 'stack' });

    const secs = numberField({ label: 'Every … seconds', value: 1, min: 0.01, max: 36000, step: 0.5, suffix: 's' });
    const count = numberField({ label: '… take this many frames', value: 1, min: 1, max: 240, step: 1, suffix: 'frames' });
    const from = h('input', { type: 'text', class: 'text-input', value: '0:00', 'aria-label': 'Start time', inputmode: 'text' });
    const to = h('input', { type: 'text', class: 'text-input', value: '0:00', 'aria-label': 'End time', inputmode: 'text' });
    const fmtSel = selectBox({ label: 'Image format', options: Object.entries(FORMATS).map(([value, f]) => ({ value, label: f.label })), value: 'jpg' });
    const scaleSel = selectBox({ label: 'Size', options: SCALES.map(s => ({ value: s.v, label: s.l })), value: '0' });
    const quality = numberField({ label: 'Quality (JPG / WebP)', value: 92, min: 40, max: 100, step: 1, suffix: '%' });
    const estimate = h('div', { class: 'est-line', role: 'status' }, 'Choose a video to begin.');
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('layers', 16), 'Extract frames');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const presets = h('div', { class: 'presets' }, [
      ['1 per second', 1, 1], ['1 every 5 s', 5, 1], ['1 every 10 s', 10, 1], ['5 per second', 1, 5], ['Every frame (30/s)', 1, 30],
    ].map(([label, n, m]) => { const b = h('button', { type: 'button', class: 'btn small' }, label); b.addEventListener('click', () => { secs.set(n); count.set(m); refresh(); }); return b; }));

    const fromToRow = h('div', { class: 'form-row' }, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'From'), from), h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'To'), to));
    const resHead = h('div', { class: 'card-head' });
    const grid = frameGrid({ onOpen: i => openFrame(i), onDownload: i => downloadBlob(frames[i].blob, frames[i].name), onSelection: () => paintActions() });
    const sizeSeg = segmented({ label: 'Picture size', options: [{ value: 'small', label: 'Small' }, { value: 'big', label: 'Big' }, { value: 'bigger', label: 'Bigger' }, { value: 'biggest', label: 'Biggest' }], value: 'big', onChange: v => grid.setSize(v) });
    const nth = h('input', { type: 'number', class: 'num', min: 1, max: 100000, value: 5, 'aria-label': 'Select every Nth frame' });
    const mk = (label, fn) => { const b = h('button', { type: 'button', class: 'btn small' }, label); b.addEventListener('click', fn); return b; };
    const selBar = h('div', { class: 'fg-bar' }, mk('Select all', () => grid.selectAll()), mk('None', () => grid.selectNone()), mk('Invert', () => grid.invert()),
      h('span', { class: 'fg-nth' }, 'Every', nth, mk('Select', () => grid.selectEvery(parseInt(nth.value, 10) || 1))), h('span', { class: 'grow' }), sizeSeg.el);
    const zipBtn = h('button', { type: 'button', class: 'btn primary' }, icon('download', 16), 'Download all (ZIP)');
    const folderBtn = h('button', { type: 'button', class: 'btn', hidden: !window.showDirectoryPicker }, icon('file', 16), 'Save to a folder');
    const clearBtn = h('button', { type: 'button', class: 'btn' }, icon('trash', 15), 'Clear');
    const saveProg = progress();
    const resultsCard = h('section', { class: 'card stack', hidden: true });

    const interval = () => Math.max(0.001, secs.value / Math.max(1, count.value));
    const range = () => {
      let a = parseTime(from.value), b = parseTime(to.value);
      if (!Number.isFinite(a) || a < 0) a = 0; if (!Number.isFinite(b) || b <= a || b > dur) b = dur;
      return [Math.min(a, dur), b];
    };
    function plan() {
      const [a, b] = range(), step = interval();
      const n = Math.floor((b - a) / step + 1e-9) + 1;
      return { a, b, step, n: Math.max(0, n) };
    }
    function outSize() {
      const maxH = parseInt(scaleSel.value, 10);
      if (!maxH || vh <= maxH) return [vw, vh];
      const r = maxH / vh; return [Math.round(vw * r / 2) * 2, maxH];
    }
    function refresh() {
      if (!vid) return;
      const p = plan(), [w, hh] = outSize();
      const per = fmtSel.value === 'png' ? w * hh * 1.3 : w * hh * 0.18;
      estimate.textContent = p.n > MAX_FRAMES ? `That would be ${p.n.toLocaleString()} frames — please keep it under ${MAX_FRAMES.toLocaleString()}.`
        : `${p.n.toLocaleString()} frame${p.n === 1 ? '' : 's'} · ${w}×${hh} · roughly ${fmtBytes(p.n * per)}`;
      goBtn.disabled = busy || p.n < 1 || p.n > MAX_FRAMES;
    }
    for (const el of [secs.input, count.input, from, to]) el.addEventListener('input', refresh);
    fmtSel.el.addEventListener('change', refresh); scaleSel.el.addEventListener('change', refresh);

    /* ---------- file */
    const zone = dropzone({ multiple: true, title: 'Drop videos here, or click to choose', hint: 'One video to look at its pictures, or many to take frames from all of them. It stays on your computer.', accept: 'video/*,.mp4,.webm,.mov,.m4v,.mkv,.ogv', onFiles: fs => (fs.length > 1 ? openBatch(fs) : loadFile(fs[0])) });
    function release() {
      clearFrames();
      if (url) URL.revokeObjectURL(url);
      vid?.removeAttribute('src'); vid?.load?.();
      file = url = vid = null; dur = 0;
    }
    function loadFile(f) {
      stop(true); release(); errorSlot.replaceChildren(); previewSlot.replaceChildren();
      goBtn.disabled = true;
      file = f; url = URL.createObjectURL(f);
      const v = h('video', { class: 'frame-preview', controls: true, preload: 'metadata', muted: true, playsinline: true, src: url });
      loaderSlot.replaceChildren(h('div', { class: 'file-chip' }, h('span', { class: 'spinner' }), h('div', { class: 'file-info' }, h('div', { class: 'file-name' }, f.name), h('div', { class: 'file-meta' }, 'Reading the video…'))));
      v.addEventListener('loadedmetadata', () => {
        if (file !== f) return;
        if (!v.videoWidth || !Number.isFinite(v.duration)) { fail('This video could not be read. Try an MP4 or WebM file.'); return; }
        vid = v; dur = v.duration; vw = v.videoWidth; vh = v.videoHeight;
        to.value = fmtTime(dur, true); from.value = '0:00';
        const chip = fileChip({ name: f.name, meta: `${fmtTime(dur)} · ${vw}×${vh} · ${fmtBytes(f.size)}`, onRemove: clear, removeLabel: 'Remove this video' });
        loaderSlot.replaceChildren(chip);
        const snap = h('button', { type: 'button', class: 'btn' }, icon('download', 15), 'Save the frame shown above');
        snap.addEventListener('click', saveCurrent);
        const setFrom = h('button', { type: 'button', class: 'btn small' }, 'Use as start'); setFrom.addEventListener('click', () => { from.value = fmtTime(v.currentTime, true); refresh(); });
        const setTo = h('button', { type: 'button', class: 'btn small' }, 'Use as end'); setTo.addEventListener('click', () => { to.value = fmtTime(v.currentTime, true); refresh(); });
        previewSlot.replaceChildren(v, h('div', { class: 'tool-actions' }, snap, setFrom, setTo),
          h('div', { class: 'field-hint' }, 'Pause on any moment to save that exact frame, or use it as the start / end of the range.'));
        refresh();
      }, { once: true });
      v.addEventListener('error', () => { if (file === f && !vid) fail('This video could not be read. Try an MP4 or WebM file (H.264 / VP9).'); }, { once: true });
    }
    function fail(msg) { loaderSlot.replaceChildren(zone, notice('error', msg)); if (url) URL.revokeObjectURL(url); file = url = null; }
    function clear() { stop(true); release(); previewSlot.replaceChildren(); loaderSlot.replaceChildren(zone); estimate.textContent = 'Choose a video to begin.'; goBtn.disabled = true; errorSlot.replaceChildren(); }

    /* ---------- extraction */
    const seekTo = (v, t, signal) => new Promise((resolve, reject) => {
      let done = false;
      const fin = ok => { if (done) return; done = true; clearTimeout(tm); v.removeEventListener('seeked', onS); signal?.removeEventListener('abort', onA); ok ? resolve() : reject(ok === false ? new Error('Seek timed out') : abortError()); };
      const onS = () => fin(true), onA = () => { done = true; clearTimeout(tm); v.removeEventListener('seeked', onS); reject(abortError()); };
      const tm = setTimeout(() => fin(false), 15000);
      v.addEventListener('seeked', onS); signal?.addEventListener('abort', onA, { once: true });
      if (Math.abs(v.currentTime - t) < 1e-4) { requestAnimationFrame(() => fin(true)); return; }
      v.currentTime = t;
    });
    function setBusy(b) { busy = b; goBtn.hidden = b; cancelBtn.hidden = !b; for (const c of [fmtSel, scaleSel]) c.setDisabled(b); refresh(); }
    function stop(silent) { ac?.abort(); ac = null; prog.hide(); if (busy) setBusy(false); if (!silent) toast('Cancelled.'); }
    function clearFrames() { frames = []; grid.setFrames(frames); resultsCard.hidden = true; shown = false; previewSlot.classList.remove('compact'); }


    /** Fast path: decode the video once, in order. Returns null when this browser cannot decode the file this way. */
    async function fastGrab(f, maxH, times, signal, each) {
      let fast = null; try { fast = await (await import('../vendor/frames-decode.js')).openFast(f, maxH); } catch { fast = null; }
      if (!fast) return null;
      try { let i = 0; for await (const wc of fast.frames(times)) { if (signal.aborted) throw abortError(); if (!wc) throw new Error('A picture could not be decoded.'); await each(i, times[i], wc.canvas); i++; } return i; }
      finally { fast.close(); }
    }
    const canvasBlob = (c, fmt, q) => c.convertToBlob ? c.convertToBlob({ type: fmt.mime, quality: q }) : new Promise(r => c.toBlob(r, fmt.mime, q));
    async function extract() {
      if (!file || busy) return;
      const p = plan();
      if (p.n < 1 || p.n > MAX_FRAMES) return;
      errorSlot.replaceChildren(); clearFrames();
      const a = ac = new AbortController(), signal = a.signal;
      setBusy(true); prog.set(0, 'Starting…');
      const v = h('video', { muted: true, preload: 'auto', playsinline: true, src: url });
      const fmt = FORMATS[fmtSel.value], q = Math.min(1, Math.max(0.4, quality.value / 100)), ext = fmtSel.value;
      const [w, hh] = outSize();
      const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, hh) : Object.assign(document.createElement('canvas'), { width: w, height: hh });
      const cx = cv.getContext('2d', { alpha: false });
      const pending = []; let total = 0;
      const toBlob = () => cv.convertToBlob ? cv.convertToBlob({ type: fmt.mime, quality: q }) : new Promise(r => cv.toBlob(r, fmt.mime, q));
      const base = baseName(file.name);
      const t0 = performance.now();
      const flush = async keep => {
        let got = false;
        while (pending.length > keep) { const it = pending.shift(); const blob = await it.p; if (!blob) throw new Error('The browser could not create the picture.'); frames.push({ t: it.t, blob, name: `${base}_${String(it.i + 1).padStart(6, '0')}_${stamp(it.t)}.${ext}` }); total += blob.size; got = true; }
        if (got) showResults();                                  // the pictures appear while they are being made
      };
      try {
        await new Promise((res, rej) => { if (v.readyState >= 2) res(); else { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error('The video could not be opened.')), { once: true }); } });
        const times = Array.from({ length: p.n }, (_, i) => Math.min(p.a + i * p.step, Math.max(0, dur - 0.02)));
        const tick = i => { if (i % 8 === 0 || i === p.n - 1) { const f = (i + 1) / p.n, el = (performance.now() - t0) / 1000; prog.set(f, `Frame ${i + 1} of ${p.n}${f > 0.02 ? ` · about ${fmtTime(Math.max(0, el / f - el))} left` : ''} · ${fmtBytes(total)} so far`); } };
        let fastDone = null;
        try { fastDone = await fastGrab(file, parseInt(scaleSel.value, 10) || 0, times, signal, async (i, t, canvas) => { pending.push({ i, t, p: canvasBlob(canvas, fmt, q) }); await flush(6); tick(i); if (i % 24 === 0) await new Promise(r => setTimeout(r, 0)); }); }
        catch (e) { if (isAbort(e) || signal.aborted || frames.length || pending.length) throw e; fastDone = null; }
        if (fastDone === null) for (let i = 0; i < p.n; i++) {
          if (signal.aborted) throw abortError();
          const t = times[i];
          await seekTo(v, t, signal);
          cx.drawImage(v, 0, 0, w, hh);
          pending.push({ i, t, p: toBlob() });
          await flush(3); tick(i);
          if (i % 12 === 0) await new Promise(r => setTimeout(r, 0));
        }
        await flush(0);
        prog.hide(); setBusy(false); ac = null;
        showResults(true);
        toast(`${frames.length.toLocaleString()} frames ready.`);
      } catch (e) {
        try { await flush(0); } catch { /* ignore */ }
        prog.hide(); setBusy(false); ac = null;
        if (frames.length) showResults();
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', `${e.message || 'Could not read the frames.'}${frames.length ? ' The frames made so far are kept below.' : ''}`));
      } finally { v.removeAttribute('src'); v.load?.(); }
    }

    /* ---------- results */
    function showResults(final) {
      const size = frames.reduce((n, f) => n + f.blob.size, 0);
      resHead.replaceChildren(h('h2', null, 'Frames'), h('div', { class: 'tr-stats' }, `${frames.length.toLocaleString()} · ${fmtBytes(size)}`));
      grid.setAspect(vw && vh ? vw / vh : 16 / 9);
      grid.setFrames(frames);
      if (!shown) { shown = true; previewSlot.classList.add('compact'); resultsCard.hidden = false; reveal(resultsCard); if (!busy || final) scrollToSee(resultsCard); }
      paintActions();
    }
    function paintActions() {
      const n = grid.selected.length;
      zipBtn.lastChild.textContent = n === 0 ? 'Download all (ZIP)' : n === 1 ? 'Download this frame' : `Download ${n.toLocaleString()} selected (ZIP)`;
      folderBtn.lastChild.textContent = n ? 'Save selected to a folder' : 'Save to a folder';
      selInfo.textContent = n ? `${n.toLocaleString()} of ${grid.count.toLocaleString()} selected` : 'Click pictures to select them · Shift-click for a range';
    }
    const chosen = () => { const s = grid.selected; return s.length ? s.map(i => frames[i]) : frames; };
    function openFrame(i) {
      const f = frames[i]; if (!f) return;
      const u = URL.createObjectURL(f.blob);
      const img = h('img', { src: u, alt: '', class: 'frame-big' });
      openModal({ title: `Frame ${i + 1} · ${fmtTime(f.t, true)}`, wide: true, body: h('div', { class: 'stack' }, img, h('div', { class: 'field-hint keep' }, `${f.name} · ${fmtBytes(f.blob.size)}`)),
        actions: [{ label: 'Close' }, { label: grid.isSelected(i) ? 'Unselect' : 'Select', onClick: () => { grid.toggle(i); } }, { label: 'Download this frame', primary: true, onClick: () => { downloadBlob(f.blob, f.name); return false; } }], onClose: () => URL.revokeObjectURL(u) });
    }
    async function saveCurrent() {
      if (!vid) return;
      try {
        const [w, hh] = outSize();
        const cv = document.createElement('canvas'); cv.width = w; cv.height = hh;
        cv.getContext('2d', { alpha: false }).drawImage(vid, 0, 0, w, hh);
        const blob = await new Promise(r => cv.toBlob(r, FORMATS[fmtSel.value].mime, Math.min(1, quality.value / 100)));
        downloadBlob(blob, `${baseName(file.name)}_${stamp(vid.currentTime)}.${fmtSel.value}`);
      } catch { toast('Could not save that frame.', 'error'); }
    }

    async function saveZip() {
      if (!frames.length || busy) return;
      const list = chosen();
      if (list.length === 1) { downloadBlob(list[0].blob, list[0].name); return; }
      const parts = planArchives(list), base = baseName(file?.name || 'frames');
      const my = ac = new AbortController();
      busy = true; zipBtn.disabled = folderBtn.disabled = true;
      try {
        for (let k = 0; k < parts.length; k++) {
          const name = parts.length > 1 ? `${base}-frames-part${k + 1}.zip` : `${base}-${list.length === frames.length ? 'frames' : 'selected'}.zip`;
          const label = parts.length > 1 ? ` (part ${k + 1} of ${parts.length})` : '';
          if (parts.length === 1 && window.showSaveFilePicker) {
            let handle;
            try { handle = await window.showSaveFilePicker({ suggestedName: name, types: [{ description: 'ZIP archive', accept: { 'application/zip': ['.zip'] } }] }); }
            catch (e) { if (e.name === 'AbortError') return; throw e; }
            const w = await handle.createWritable();
            await writeZipToStream(w, parts[k], f => saveProg.set(f, `Writing the ZIP… ${Math.round(f * 100)}%`), my.signal);
          } else {
            const blob = await buildZipBlob(parts[k], f => saveProg.set(f, `Building the ZIP${label}… ${Math.round(f * 100)}%`), my.signal);
            downloadBlob(blob, name);
            await new Promise(r => setTimeout(r, 400));
          }
        }
        toast('ZIP saved.');
      } catch (e) { if (!isAbort(e)) toast(e.message || 'Could not build the ZIP.', 'error', 6000); }
      finally { saveProg.hide(); busy = false; ac = null; zipBtn.disabled = folderBtn.disabled = false; refresh(); }
    }
    async function saveFolder() {
      if (!frames.length || !window.showDirectoryPicker) return;
      try {
        const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
        busy = true; zipBtn.disabled = folderBtn.disabled = true;
        const list = chosen();
        for (let i = 0; i < list.length; i++) {
          const fh = await dir.getFileHandle(list[i].name, { create: true });
          const w = await fh.createWritable(); await w.write(list[i].blob); await w.close();
          if (i % 10 === 0) saveProg.set((i + 1) / list.length, `Saving… ${i + 1} of ${list.length}`);
        }
        toast('Frames saved to the folder.');
      } catch (e) { if (e.name !== 'AbortError') toast(e.message || 'Could not save to the folder.', 'error', 6000); }
      finally { saveProg.hide(); busy = false; zipBtn.disabled = folderBtn.disabled = false; refresh(); }
    }


    /* ---------- batch: many videos, same settings, each saved as its own folder / ZIP */
    let bFiles = [], bBusy = false, bAbort = null, bQueue = null;
    const bCard = h('section', { class: 'card stack', hidden: true });
    const bGo = h('button', { type: 'button', class: 'btn primary' }, icon('layers', 16), 'Extract frames from all');
    const bStop = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const bBack = h('button', { type: 'button', class: 'btn' }, 'Choose other videos');
    const bProg = progress(), bNote = h('div', { class: 'field-hint', role: 'status' });
    function openBatch(fs) {
      stop(true); release(); previewSlot.replaceChildren(); errorSlot.replaceChildren(); clearFrames();
      bFiles = [...fs]; paintBatch(); loaderSlot.parentElement.hidden = true; bCard.hidden = false; for (const e of [goBtn, estimate, fromToRow]) e.hidden = true;
    }
    function paintBatch() {
      bQueue = queueView(bFiles, { onRemove: i => { bFiles.splice(i, 1); if (bFiles.length < 2) closeBatch(); else paintBatch(); } });
      bFiles.forEach((_, i) => bQueue.set(i, 'waiting'));
      bCard.replaceChildren(h('div', { class: 'card-head' }, h('h2', null, `Batch · ${bFiles.length} videos`)), bQueue.el,
        h('div', { class: 'field-hint' }, 'The frame rate, format and size on the right apply to every video, whole length. In Chrome or Edge you pick a folder once and each video gets its own folder; elsewhere each video downloads as its own ZIP.'),
        h('div', { class: 'tool-actions' }, bGo, bStop, bBack), bProg.el, bNote);
    }
    function closeBatch() { bAbort?.abort(); bFiles = []; bCard.hidden = true; loaderSlot.parentElement.hidden = false; for (const e of [goBtn, estimate, fromToRow]) e.hidden = false; bNote.textContent = ''; refresh(); goBtn.disabled = true; }
    bBack.addEventListener('click', closeBatch); bStop.addEventListener('click', () => bAbort?.abort());
    async function framesOf(f, base, o, onFrame, onP, signal) {
      const u = URL.createObjectURL(f), v = h('video', { muted: true, preload: 'auto', playsinline: true, src: u });
      try {
        await new Promise((res, rej) => { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error('This video could not be read.')), { once: true }); });
        const d = v.duration, vw0 = v.videoWidth, vh0 = v.videoHeight; if (!vw0 || !Number.isFinite(d)) throw new Error('This video could not be read.');
        const step = Math.max(0.001, o.secs / Math.max(1, o.count)), n = Math.floor(d / step + 1e-9) + 1; if (n > MAX_FRAMES) throw new Error(`${n.toLocaleString()} frames is too many for one video.`);
        let w = vw0, hh = vh0; if (o.maxH && vh0 > o.maxH) { const r = o.maxH / vh0; w = Math.round(vw0 * r / 2) * 2; hh = o.maxH; }
        const cv = typeof OffscreenCanvas !== 'undefined' ? new OffscreenCanvas(w, hh) : Object.assign(document.createElement('canvas'), { width: w, height: hh }), cx = cv.getContext('2d', { alpha: false });
        const toBlob = () => cv.convertToBlob ? cv.convertToBlob({ type: o.fmt.mime, quality: o.q }) : new Promise(r => cv.toBlob(r, o.fmt.mime, o.q));
        const pending = []; let made = 0;
        const tms = Array.from({ length: n }, (_, i) => Math.min(i * step, Math.max(0, d - 0.02)));
        const nameOf = (i, t) => `${base}_${String(i + 1).padStart(6, '0')}_${stamp(t)}.${o.ext}`;
        const flush = async keep => { while (pending.length > keep) { const it = pending.shift(), blob = await it.p; if (!blob) throw new Error('The browser could not create the picture.'); await onFrame({ t: it.t, blob, name: nameOf(it.i, it.t) }); made++; } };
        let fastN = null;
        try { fastN = await fastGrab(f, o.maxH, tms, signal, async (i, t, canvas) => { pending.push({ i, t, p: canvasBlob(canvas, o.fmt, o.q) }); await flush(6); if (i % 8 === 0 || i === n - 1) onP((i + 1) / n, `${i + 1} of ${n}`); if (i % 24 === 0) await new Promise(r => setTimeout(r, 0)); }); }
        catch (e) { if (isAbort(e) || signal.aborted || made || pending.length) throw e; fastN = null; }
        if (fastN !== null) { await flush(0); return made; }
        for (let i = 0; i < n; i++) {
          if (signal.aborted) throw abortError();
          const t = Math.min(i * step, Math.max(0, d - 0.02)); await seekTo(v, t, signal); cx.drawImage(v, 0, 0, w, hh); pending.push({ i, t, p: toBlob() }); await flush(3);
          if (i % 6 === 0 || i === n - 1) onP((i + 1) / n, `${i + 1} of ${n}`);
          if (i % 12 === 0) await new Promise(r => setTimeout(r, 0));
        }
        await flush(0); return made;
      } finally { v.removeAttribute('src'); v.load?.(); URL.revokeObjectURL(u); }
    }
    bGo.addEventListener('click', async () => {
      const sink = await openSink({ zipName: 'frames' }); if (!sink) return;
      const ac = bAbort = new AbortController(), bases = uniqueBases(bFiles), fmt = FORMATS[fmtSel.value], o = { secs: secs.value, count: count.value, fmt, ext: fmtSel.value, q: Math.min(1, Math.max(0.4, quality.value / 100)), maxH: parseInt(scaleSel.value, 10) || 0 };
      bBusy = true; bGo.hidden = true; bStop.hidden = false; bBack.disabled = true; bQueue.lock(true); bNote.textContent = ''; for (const c of [fmtSel, scaleSel]) c.setDisabled(true);
      let done = 0, total = 0; const part = new Array(bFiles.length).fill(0); const upd = () => bProg.set((done + part.reduce((a, b, i) => a + (b < 1 ? b : 0), 0)) / bFiles.length, `${done} of ${bFiles.length} videos done · ${total.toLocaleString()} frames`);
      bFiles.forEach((_, i) => bQueue.set(i, 'waiting')); upd();
      const res = await runQueue(bFiles, async (f, i) => {
        bQueue.set(i, 'running', 'Reading…'); const col = [];
        const n = await framesOf(f, bases[i], o, async fr => { if (sink.mode === 'folder') await sink.put(`${bases[i]}/${fr.name}`, fr.blob); else col.push(fr); total++; }, (fr, txt) => { part[i] = fr; bQueue.set(i, 'running', txt); upd(); }, ac.signal);
        if (sink.mode === 'zip') await sink.bundle(bases[i], col, `${bases[i]}-frames`);
        part[i] = 1; done++; bQueue.set(i, 'done', `${n.toLocaleString()} frames`); upd();
      }, { limit: 3, signal: ac.signal });
      let fail = 0; res.forEach((r, i) => { if (!r.ok && !r.aborted) { fail++; bQueue.set(i, 'failed', r.error?.message?.slice(0, 80) || 'Failed'); } else if (r.aborted) bQueue.set(i, 'waiting', 'Cancelled'); });
      try { await sink.finish(); } catch { /* nothing collected in this mode */ }
      bProg.hide(); bBusy = false; bAbort = null; bGo.hidden = false; bStop.hidden = true; bBack.disabled = false; bQueue.lock(false); for (const c of [fmtSel, scaleSel]) c.setDisabled(false);
      bNote.textContent = ac.signal.aborted ? `Cancelled after ${done} video${done === 1 ? '' : 's'}. Saved to ${sink.where}.` : `${done} of ${bFiles.length} videos done${fail ? `, ${fail} failed` : ''} · ${total.toLocaleString()} frames. Saved to ${sink.where}.`;
      if (!ac.signal.aborted) toast(`${done} video${done === 1 ? '' : 's'} done.`);
    });

    goBtn.addEventListener('click', extract);
    cancelBtn.addEventListener('click', () => stop(false));
    zipBtn.addEventListener('click', saveZip); folderBtn.addEventListener('click', saveFolder);
    clearBtn.addEventListener('click', clearFrames);
    ctx.onCleanup(() => { stop(true); release(); grid.destroy(); bAbort?.abort(); });
    loaderSlot.append(zone);

    const selInfo = h('div', { class: 'muted small fg-info', role: 'status' });
    resultsCard.append(resHead, selBar, selInfo, grid.el, h('div', { class: 'tool-actions' }, zipBtn, folderBtn, clearBtn), saveProg.el);
    ctx.keepAlive(() => busy || bBusy);
    ctx.root.append(workspace({ title: 'Video to Frames', subtitle: 'Turn a video into pictures — for example 1 frame every 2 seconds, or 30 frames per second. Private, any length.',
      main: [h('section', { class: 'card stack' }, loaderSlot, previewSlot), bCard, resultsCard],
      side: [h('section', { class: 'card stack' },
        h('div', { class: 'card-head' }, h('h2', null, 'How many frames')),
        h('div', { class: 'form-row' }, secs.el, count.el),
        h('div', { class: 'field-hint' }, 'Example: “Every 2 seconds · 1 frame” gives a picture every 2 seconds. “Every 1 second · 30 frames” gives 30 per second.'),
        presets,
        fromToRow,
        h('div', { class: 'form-row' }, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Format'), fmtSel.el), h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Size'), scaleSel.el)),
        quality.el, estimate,
        h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot)] }));
    refresh();
  },
};
