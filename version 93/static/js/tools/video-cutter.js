// Video Cutter: mark the parts of a video to keep, or split it into equal parts. By default nothing is re-encoded (lossless, same size).
// FFmpeg does the cutting on this computer and the original is never touched.
import { h, icon, toast, fmtTime, fmtBytes, isAbort, abortError } from '../dom.js';
import { workspace, selectBox, progress, notice, dropzone, fileChip, field, toggle } from '../ui.js';

const clock = (t, ms = true) => {
  t = Math.max(0, Number.isFinite(t) ? t : 0);
  const h_ = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60;
  const sec = ms ? s.toFixed(3).padStart(6, '0') : String(Math.floor(s)).padStart(2, '0');
  return h_ ? `${h_}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
/** "1:02.5", "62.5", "1:02:03" -> seconds, or null */
const parse = str => {
  const p = String(str).trim().replace(',', '.').split(':');
  if (!p.length || p.length > 3 || p.some(x => x === '' || !/^\d+(\.\d+)?$/.test(x))) return null;
  return p.reduce((a, x) => a * 60 + parseFloat(x), 0);
};
const COLORS = ['#c8644a', '#4a8fc8', '#5aa66b', '#b08a2e', '#8a5ac8', '#c85a8f'];

export default {
  mount(ctx) {
    let file = null, url = null, vid = null, dur = 0, vw = 0, vh = 0, parts = [], sel = -1, busy = false, ac = null, playEnd = null, uid = 0;
    const errorSlot = h('div'), prog = progress(), result = h('section', { class: 'card stack', hidden: true });
    const loaderSlot = h('div', { class: 'loader' }), stage = h('div', { class: 'cut-stage' });
    const listEl = h('div', { class: 'cut-list' }), bar = h('div', { class: 'cut-bar', role: 'presentation' }), head = h('div', { class: 'cut-head' });
    const playhead = h('div', { class: 'cut-playhead' });
    const exactT = toggle({ label: 'Exact to the frame (slower, re-encodes)', onChange: () => paint() });
    const joinT = toggle({ label: 'Join the parts into one video', onChange: () => paint() });
    const nIn = h('input', { type: 'number', class: 'field-input cut-n-in', min: 2, max: 20, value: 2, 'aria-label': 'Number of equal parts', inputmode: 'numeric' });
    const splitBtn = h('button', { type: 'button', class: 'btn', disabled: true }, icon('scissors', 14), 'Split');
    const splitRow = h('div', { class: 'cut-split' }, h('span', null, 'Split into'), nIn, h('span', null, 'equal parts'), splitBtn);
    splitBtn.addEventListener('click', () => {
      if (!vid) return;
      const n = Math.max(2, Math.min(20, Math.floor(Number(nIn.value)) || 2)); nIn.value = n;
      parts = Array.from({ length: n }, (_, i) => ({ id: ++uid, s: dur * i / n, e: dur * (i + 1) / n })); sel = 0; paint();
    });
    const fmtSel = selectBox({ label: 'Save as', options: [{ value: 'mp4', label: 'MP4 (plays everywhere)' }, { value: 'mkv', label: 'MKV' }, { value: 'mov', label: 'MOV' }], value: 'mp4' });
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('scissors', 16), 'Cut video');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const summary = h('div', { class: 'cut-summary', role: 'status' });
    const fmtField = field('Save as', fmtSel.el);
    let ffmpeg = null;
    fetch('/merge/info', { signal: ctx.signal }).then(r => (r.ok ? r.json() : null)).then(i => { ffmpeg = i; paint(); }).catch(() => {});

    const btn = (label, ic, fn, title) => { const b = h('button', { type: 'button', class: 'btn small', title: title || label }, ic ? icon(ic, 14) : null, label); b.addEventListener('click', fn); return b; };
    const tools = h('div', { class: 'cut-tools' },
      btn('Start here', null, () => setEdge('s'), 'Start the selected part at the current moment (I)'),
      btn('End here', null, () => setEdge('e'), 'End the selected part at the current moment (O)'),
      btn('New part here', 'plus', () => addPart(vid?.currentTime || 0)),
      btn('−1 frame', null, () => nudge(-1 / 30)), btn('+1 frame', null, () => nudge(1 / 30)));

    /* ---------- file */
    const zone = dropzone({ title: 'Drop a video here, or click to choose', hint: 'MP4, MOV, WEBM, MKV. It stays on your computer until you press Cut.', accept: 'video/*,.mp4,.webm,.mov,.m4v,.mkv,.ogv,.avi', onFiles: fs => loadFile(fs[0]) });
    function release() { if (url) URL.revokeObjectURL(url); vid?.removeAttribute('src'); vid?.load?.(); file = url = vid = null; dur = 0; parts = []; sel = -1; }
    function loadFile(f) {
      stop(); release(); result.hidden = true; result.replaceChildren(); errorSlot.replaceChildren(); stage.replaceChildren();
      file = f; url = URL.createObjectURL(f);
      const v = h('video', { class: 'cut-video', controls: true, preload: 'metadata', playsinline: true, src: url });
      loaderSlot.replaceChildren(h('div', { class: 'file-chip' }, h('span', { class: 'spinner' }), h('div', { class: 'file-info' }, h('div', { class: 'file-name' }, f.name), h('div', { class: 'file-meta' }, 'Reading the video…'))));
      v.addEventListener('loadedmetadata', () => {
        if (file !== f) return;
        if (!Number.isFinite(v.duration) || !v.videoWidth) { fail('This video could not be read here. Try an MP4 or WebM file.'); return; }
        vid = v; dur = v.duration; vw = v.videoWidth; vh = v.videoHeight;
        loaderSlot.replaceChildren(fileChip({ name: f.name, meta: `${fmtTime(dur)} · ${vw}×${vh} · ${fmtBytes(f.size)}`, onRemove: clear, removeLabel: 'Remove this video' }));
        stage.replaceChildren(v, bar);
        parts = [{ id: ++uid, s: 0, e: dur }]; sel = 0; paint();
      }, { once: true });
      v.addEventListener('timeupdate', () => { tick(); if (playEnd !== null && v.currentTime >= playEnd) { v.pause(); playEnd = null; } });
      v.addEventListener('seeked', tick); v.addEventListener('pause', () => { playEnd = null; });
      v.addEventListener('error', () => { if (file === f && !vid) fail('This video could not be read here. Try an MP4 or WebM file.'); }, { once: true });
    }
    function fail(msg) { loaderSlot.replaceChildren(zone, notice('error', msg)); if (url) URL.revokeObjectURL(url); file = url = null; }
    function clear() { stop(); release(); stage.replaceChildren(); result.hidden = true; loaderSlot.replaceChildren(zone); paint(); }

    /* ---------- parts */
    const kept = () => parts.reduce((a, p) => a + Math.max(0, p.e - p.s), 0);
    const norm = () => { parts.sort((a, b) => a.s - b.s); };
    function addPart(at) {
      if (!vid) return;
      const s = Math.min(Math.max(0, at), Math.max(0, dur - 0.1));
      parts.push({ id: ++uid, s, e: Math.min(dur, s + Math.max(1, Math.min(5, dur / 10))) });
      norm(); sel = parts.findIndex(p => p.s === s); paint();
    }
    function setEdge(which) {
      if (!vid || sel < 0) { toast('Pick a part first.'); return; }
      const t = vid.currentTime, p = parts[sel];
      if (which === 's') { if (t >= p.e - 0.05) p.e = Math.min(dur, t + 1); p.s = t; } else { if (t <= p.s + 0.05) { toast('The end must come after the start.'); return; } p.e = t; }
      paint();
    }
    function nudge(d) { if (!vid) return; vid.pause(); vid.currentTime = Math.min(dur, Math.max(0, vid.currentTime + d)); }
    function playPart(i) { const p = parts[i]; if (!p || !vid) return; sel = i; vid.currentTime = p.s; playEnd = p.e; vid.play().catch(() => {}); paintRows(); }
    function commit(i, which, input) {
      const t = parse(input.value), p = parts[i];
      if (t === null) { input.value = clock(p[which]); return; }
      const v = Math.min(dur, Math.max(0, t));
      if (which === 's' && v < p.e - 0.04) p.s = v; else if (which === 'e' && v > p.s + 0.04) p.e = v; else toast('The end must come after the start.');
      paint();
    }
    function paintRows() {
      listEl.replaceChildren(...parts.map((p, i) => {
        const s = h('input', { type: 'text', class: 'field-input cut-time', value: clock(p.s), 'aria-label': `Part ${i + 1} start`, inputmode: 'decimal' });
        const e = h('input', { type: 'text', class: 'field-input cut-time', value: clock(p.e), 'aria-label': `Part ${i + 1} end`, inputmode: 'decimal' });
        for (const [inp, k] of [[s, 's'], [e, 'e']]) { inp.addEventListener('change', () => commit(i, k, inp)); inp.addEventListener('keydown', ev => { if (ev.key === 'Enter') inp.blur(); }); inp.addEventListener('focus', () => { sel = i; paintBar(); }); }
        const del = h('button', { type: 'button', class: 'btn icon-btn', 'aria-label': `Remove part ${i + 1}`, title: 'Remove this part', disabled: parts.length < 2 }, icon('trash', 15));
        del.addEventListener('click', () => { parts.splice(i, 1); sel = Math.min(sel, parts.length - 1); paint(); });
        const play = h('button', { type: 'button', class: 'btn icon-btn', 'aria-label': `Play part ${i + 1}`, title: 'Play this part' }, icon('play', 14));
        play.addEventListener('click', () => playPart(i));
        const row = h('div', { class: `cut-row${i === sel ? ' sel' : ''}` },
          h('span', { class: 'cut-dot', style: `background:${COLORS[i % COLORS.length]}` }), h('span', { class: 'cut-n' }, String(i + 1)), s, h('span', { class: 'muted' }, '→'), e,
          h('span', { class: 'cut-len muted small' }, clock(p.e - p.s, false)), play, del);
        row.addEventListener('pointerdown', ev => { if (!ev.target.closest('button,input')) { sel = i; paintRows(); paintBar(); } });
        return row;
      }));
    }
    function paintBar() {
      if (!dur) return;
      bar.replaceChildren(...parts.map((p, i) => h('div', { class: `cut-seg${i === sel ? ' sel' : ''}`, style: `left:${p.s / dur * 100}%;width:${Math.max(0.3, (p.e - p.s) / dur * 100)}%;background:${COLORS[i % COLORS.length]}` })), playhead);
    }
    bar.addEventListener('pointerdown', ev => {
      if (!vid) return;
      const r = bar.getBoundingClientRect(); vid.currentTime = Math.min(dur, Math.max(0, (ev.clientX - r.left) / r.width * dur));
    });
    function tick() { if (vid && dur) playhead.style.left = `${vid.currentTime / dur * 100}%`; head.textContent = vid ? `${clock(vid.currentTime)} / ${clock(dur)}` : ''; }
    function paint() {
      norm(); if (sel >= parts.length) sel = parts.length - 1;
      paintRows(); paintBar(); tick();
      const k = kept();
      summary.textContent = vid ? `${parts.length} ${parts.length === 1 ? 'part' : 'parts'} · ${clock(k, false)} kept of ${clock(dur, false)}` : '';
      splitBtn.disabled = !vid || dur < 2; fmtField.hidden = !exactT.checked;
      goBtn.disabled = !vid || busy || k <= 0.05 || ffmpeg?.ffmpeg === false;
      if (ffmpeg?.ffmpeg === false && vid) errorSlot.replaceChildren(notice('error', 'FFmpeg was not found. Run the start file again so it can be installed.'));
    }

    ctx.on(document, 'keydown', ev => {
      if (!vid || ev.target.closest?.('input,textarea,select,[contenteditable]') || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      if (ev.key === 'i' || ev.key === 'I') { setEdge('s'); ev.preventDefault(); } else if (ev.key === 'o' || ev.key === 'O') { setEdge('e'); ev.preventDefault(); }
      else if (ev.key === ',' ) nudge(-1 / 30); else if (ev.key === '.') nudge(1 / 30);
    });

    /* ---------- cutting */
    function setBusy(b) { busy = b; goBtn.hidden = b; stopBtn.hidden = !b; paint(); }
    function stop() { ac?.abort(); }
    async function run() {
      if (!file || busy) return;
      vid?.pause(); errorSlot.replaceChildren(); result.hidden = true;
      const my = ac = new AbortController(), signal = my.signal; let id = null;
      setBusy(true); prog.set(0.02, 'Sending the video to the cutter…');
      try {
        const fd = new FormData();
        fd.append('mode', 'cut'); fd.append('video', file, file.name);
        fd.append('ranges', parts.map(p => `${p.s.toFixed(3)}-${p.e.toFixed(3)}`).join(';'));
        fd.append('format', fmtSel.value); fd.append('name', file.name); fd.append('bitrate', '128');
        if (exactT.checked) fd.append('exact', '1'); if (joinT.checked) fd.append('join', '1');
        const r = await fetch('/merge/start', { method: 'POST', body: fd, signal });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'The cut could not start.');
        id = j.id;
        for (;;) {
          await new Promise(res => setTimeout(res, 350));
          if (signal.aborted) throw abortError();
          const s = await (await fetch(`/merge/status/${id}`, { signal })).json();
          if (s.state === 'error') throw new Error(s.message || 'The cut failed.');
          if (s.state === 'done') { done(id, s); return; }
          prog.set(0.05 + s.progress * 0.93, `Cutting… ${Math.round(s.progress * 100)}%`);
        }
      } catch (e) {
        if (id && signal.aborted) fetch(`/merge/cancel/${id}`, { method: 'POST' }).catch(() => {});
        prog.hide(); ac = null; setBusy(false);
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', e.message || 'Could not cut the video.'));
      }
    }
    function done(id, s) {
      prog.hide(); ac = null; setBusy(false);
      const u = `/merge/file/${id}`, zip = s.format === 'zip', playable = !zip && !!document.createElement('video').canPlayType({ mkv: 'video/x-matroska', mov: 'video/quicktime', webm: 'video/webm', avi: 'video/x-msvideo' }[s.format] || 'video/mp4');
      const dl = h('a', { class: 'btn primary', href: `${u}?dl=1`, download: '' }, icon('download', 16), zip ? `Download ${s.parts} parts (.zip)` : `Download .${s.format}`);
      result.replaceChildren(h('div', { class: 'result-head' }, h('h3', null, zip ? `${s.parts} parts` : 'Cut video'), h('div', { class: 'muted small' }, `Took ${fmtTime(s.took || 0)} · ${s.how}`)),
        ...(playable ? [h('video', { class: 'video-preview', controls: true, playsinline: true, preload: 'metadata', src: u })] : []), h('div', { class: 'actions' }, dl));
      result.hidden = false; result.scrollIntoView?.({ block: 'nearest' });
    }
    goBtn.addEventListener('click', run); stopBtn.addEventListener('click', stop);
    ctx.onCleanup(() => { stop(); release(); });
    ctx.keepAlive(() => busy);
    loaderSlot.append(zone);
    ctx.root.append(workspace({ title: 'Video Cutter', subtitle: 'Cut or split a video without losing quality or growing the file.',
      main: [h('section', { class: 'card stack compact' }, loaderSlot, stage, h('div', { class: 'cut-meta' }, head, tools), listEl), result],
      side: [h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Your cut')), splitRow, summary, joinT.el, exactT.el, fmtField,
        h('div', { class: 'tool-actions' }, goBtn, stopBtn), prog.el, errorSlot)] }));
    paint();
  },
};
