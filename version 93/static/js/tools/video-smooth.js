// Smooth to 60 fps: RIFE frame interpolation through Video2X, on the graphics card of this computer.
import { h, icon, toast, fmtTime, fmtBytes, isAbort, abortError } from '../dom.js';
import { workspace, progress, notice, dropzone, fileChip } from '../ui.js';

export default {
  mount(ctx) {
    let file = null, dur = 0, busy = false, ac = null, eng = null, poll = 0;
    const errorSlot = h('div'), prog = progress(), result = h('section', { class: 'card stack', hidden: true });
    const loaderSlot = h('div', { class: 'loader' }), previewSlot = h('div');
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('play', 16), 'Make it 60 fps');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const instBtn = h('button', { type: 'button', class: 'btn primary' }, icon('download', 16), 'Install the smoothing engine');
    const instNote = h('div', { class: 'muted small' });
    const engineCard = h('section', { class: 'card stack', hidden: true }, h('div', { class: 'card-head' }, h('h2', null, 'One-time setup')),
      h('p', { class: 'muted' }, 'The smoothing engine (about 200 MB) is downloaded once from its official page and kept on this computer.'), instBtn, instNote);
    const instProg = progress();
    engineCard.append(instProg.el);

    async function refresh() {
      try { eng = await (await fetch('/interp/info', { signal: ctx.signal })).json(); } catch { return; }
      engineCard.hidden = eng.ready || !eng.platform_ok;
      instBtn.disabled = eng.installing;
      if (!eng.platform_ok) errorSlot.replaceChildren(notice('error', 'The smoothing engine is available for Windows.'));
      if (eng.installing) instProg.set(eng.progress, eng.message || 'Downloading…'); else instProg.hide();
      instNote.textContent = eng.state === 'error' ? eng.message : '';
      if (eng.installing && !poll) poll = setInterval(refresh, 1200);
      if (!eng.installing && poll) { clearInterval(poll); poll = 0; }
      paint();
    }
    instBtn.addEventListener('click', async () => { instBtn.disabled = true; await fetch('/interp/install', { method: 'POST' }).catch(() => {}); refresh(); });

    const zone = dropzone({ title: 'Drop a video here, or click to choose', hint: 'Any video under 60 fps. It stays on your computer.', accept: 'video/*,.mp4,.webm,.mov,.m4v,.mkv,.avi', onFiles: fs => loadFile(fs[0]) });
    function loadFile(f) {
      stop(); result.hidden = true; errorSlot.replaceChildren(); previewSlot.replaceChildren();
      file = f; dur = 0;
      const url = URL.createObjectURL(f), v = h('video', { class: 'frame-preview', controls: true, preload: 'metadata', muted: true, playsinline: true, src: url });
      v.addEventListener('loadedmetadata', () => { dur = v.duration; loaderSlot.replaceChildren(fileChip({ name: f.name, meta: `${fmtTime(dur)} · ${v.videoWidth}×${v.videoHeight} · ${fmtBytes(f.size)}`, onRemove: clear, removeLabel: 'Remove this video' })); previewSlot.replaceChildren(v); paint(); }, { once: true });
      v.addEventListener('error', () => { previewSlot.replaceChildren(); loaderSlot.replaceChildren(fileChip({ name: f.name, meta: fmtBytes(f.size), onRemove: clear, removeLabel: 'Remove this video' })); paint(); }, { once: true });
      ctx.onCleanup(() => URL.revokeObjectURL(url));
      loaderSlot.replaceChildren(h('div', { class: 'file-chip' }, h('span', { class: 'spinner' }), h('div', { class: 'file-info' }, h('div', { class: 'file-name' }, f.name), h('div', { class: 'file-meta' }, 'Reading the video…'))));
    }
    function clear() { stop(); file = null; previewSlot.replaceChildren(); result.hidden = true; loaderSlot.replaceChildren(zone); paint(); }
    function paint() { goBtn.disabled = !file || busy || !eng?.ready; }
    function setBusy(b) { busy = b; goBtn.hidden = b; stopBtn.hidden = !b; paint(); }
    function stop() { ac?.abort(); }

    async function run() {
      if (!file || busy) return;
      errorSlot.replaceChildren(); result.hidden = true;
      const my = ac = new AbortController(), signal = my.signal; let id = null;
      setBusy(true); prog.set(0.02, 'Sending the video…');
      try {
        const fd = new FormData(); fd.append('video', file, file.name); fd.append('name', file.name);
        const r = await fetch('/interp/start', { method: 'POST', body: fd, signal });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'It could not start.');
        id = j.id;
        for (;;) {
          await new Promise(res => setTimeout(res, 500));
          if (signal.aborted) throw abortError();
          const s = await (await fetch(`/interp/status/${id}`, { signal })).json();
          if (s.state === 'error') throw new Error(s.message || 'Smoothing failed.');
          if (s.state === 'done') { done(id, s); return; }
          prog.set(0.04 + s.progress * 0.94, `Adding frames… ${Math.round(s.progress * 100)}%`);
        }
      } catch (e) {
        if (id && signal.aborted) fetch(`/interp/cancel/${id}`, { method: 'POST' }).catch(() => {});
        prog.hide(); ac = null; setBusy(false);
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', e.message || 'Could not smooth the video.'));
      }
    }
    function done(id, s) {
      prog.hide(); ac = null; setBusy(false);
      const u = `/interp/file/${id}`;
      result.replaceChildren(h('div', { class: 'result-head' }, h('h3', null, '60 fps video'), h('div', { class: 'muted small' }, `${s.fps_in ? `${+s.fps_in.toFixed(2)} → ` : ''}60 fps · took ${fmtTime(s.took || 0)} · ${s.how}`)),
        h('video', { class: 'video-preview', controls: true, playsinline: true, preload: 'metadata', src: u }),
        h('div', { class: 'actions' }, h('a', { class: 'btn primary', href: `${u}?dl=1`, download: '' }, icon('download', 16), 'Download .mp4')));
      result.hidden = false; result.scrollIntoView?.({ block: 'nearest' });
    }
    goBtn.addEventListener('click', run); stopBtn.addEventListener('click', stop);
    ctx.onCleanup(() => { stop(); clearInterval(poll); });
    ctx.keepAlive(() => busy);
    loaderSlot.append(zone);
    ctx.root.append(workspace({ title: 'Smooth to 60 fps', subtitle: 'Adds the in-between frames, so motion looks fluid. The sound is kept.',
      main: [engineCard, h('section', { class: 'card stack compact' }, loaderSlot, previewSlot), result],
      side: [h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Smooth video')), h('div', { class: 'tool-actions' }, goBtn, stopBtn), prog.el, errorSlot)] }));
    refresh();
  },
};
