// Audio merger: add several files, reorder, choose a gap or crossfade, render one file.
import { h, icon, toast, fmtTime, fmtBytes, isAbort } from '../dom.js';
import { workspace, slider, segmented, toggle, progress, notice, dropzone, ResultCard } from '../ui.js';
import { decodeFile, describeBuffer, normalizePeak, MAX_DECODE_BYTES } from '../audio.js';
import { MediaEngine } from '../player.js';

const MAX_FILES = 40;

/** Start time of every track, plus the total length — used by both the preview readout and the render. */
function placeTracks(durations, t, crossfade) {
  const starts = [];
  durations.forEach((d, i) => {
    if (i === 0) { starts.push(0); return; }
    const prevD = durations[i - 1];
    const cf = crossfade ? Math.min(t, prevD, d) : 0;
    starts.push(starts[i - 1] + prevD - cf + (crossfade ? 0 : t));
  });
  const total = durations.length ? Math.max(...durations.map((d, i) => starts[i] + d)) : 0;
  return { starts, total };
}

export default {
  mount(ctx) {
    let items = [];           // { id, file, name, status:'decoding'|'ready'|'error', buffer, error, url, engine }
    let nextId = 1;
    let playingId = null;
    let busy = false;
    let runId = 0;
    let dragId = null;

    const result = new ResultCard(ctx, { title: 'Merged audio' });
    const prog = progress();
    const errorSlot = h('div');
    const list = h('ol', { class: 'track-list', 'aria-label': 'Tracks, in play order' });
    const summary = h('div', { class: 'merge-total' });
    const emptyNote = h('div', { class: 'muted small' }, 'Add two or more files. They will be joined in the order shown.');

    const modeSeg = segmented({ label: 'Between tracks', options: [{ value: 'gap', label: 'Silent gap' }, { value: 'crossfade', label: 'Crossfade' }], value: 'gap', onChange: () => { syncTransition(); updateSummary(); } });
    const secs = slider({ label: 'Gap length', min: 0, max: 10, step: 0.1, decimals: 1, suffix: 's', nudge: 0.5, defaultValue: 0, value: 0, labelStep: 1, majorStep: 5, onInput: updateSummary });
    const normalize = toggle({ label: 'Normalize volume of the result', checked: true });
    const mergeBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('layers', 16), 'Merge files');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const clearBtn = h('button', { type: 'button', class: 'btn ghost small', hidden: true }, icon('trash', 14), 'Remove all');

    function syncTransition() {
      secs.el.querySelector('.slider-head label').textContent = modeSeg.value === 'gap' ? 'Gap length' : 'Crossfade length';
    }

    /* ---------------- items */
    function releaseItem(it) {
      if (playingId === it.id) playingId = null;
      it.engine?.destroy();
      if (it.url) URL.revokeObjectURL(it.url);
      it.engine = it.url = null;
    }

    async function addFiles(files) {
      errorSlot.replaceChildren();
      const room = MAX_FILES - items.length;
      if (files.length > room) { toast(`You can merge up to ${MAX_FILES} files; the extra ones were skipped.`); files = files.slice(0, Math.max(0, room)); }
      const fresh = files.map(f => ({ id: nextId++, file: f, name: f.name, status: 'decoding', buffer: null, error: '', url: null, engine: null }));
      items.push(...fresh);
      result.clear();
      render();
      let i = 0;
      const worker = async () => {
        while (i < fresh.length) {
          const it = fresh[i++];
          try {
            if (it.file.size > MAX_DECODE_BYTES) throw new Error('File too large for the browser');
            const buffer = await decodeFile(it.file);
            if (!ctx.alive || !items.includes(it)) continue;
            if (!buffer.length) throw new Error('No audio in this file');
            it.buffer = buffer; it.status = 'ready';
            it.url = URL.createObjectURL(it.file);
            it.engine = new MediaEngine(it.url);
            it.engine.on(() => { if (it.engine && playingId === it.id && !it.engine.playing) { playingId = null; render(); } });
          } catch (e) {
            if (!ctx.alive || !items.includes(it)) continue;
            it.status = 'error'; it.error = e.message || 'Could not read this file';
          }
          if (ctx.alive) render();
        }
      };
      await Promise.all([worker(), worker()]);
    }

    function remove(id) {
      const it = items.find(x => x.id === id);
      if (!it) return;
      releaseItem(it);
      items = items.filter(x => x !== it);
      result.clear();
      render();
    }
    function move(id, delta) {
      const i = items.findIndex(x => x.id === id), j = i + delta;
      if (i < 0 || j < 0 || j >= items.length) return;
      [items[i], items[j]] = [items[j], items[i]];
      result.clear();
      render();
      list.querySelector(`[data-id="${id}"] .${delta < 0 ? 'mv-up' : 'mv-down'}`)?.focus();
    }
    function moveTo(id, targetId, after) {
      const from = items.findIndex(x => x.id === id);
      if (from < 0 || id === targetId) return;
      const [it] = items.splice(from, 1);
      let to = items.findIndex(x => x.id === targetId);
      if (after) to += 1;
      items.splice(to, 0, it);
      result.clear();
      render();
    }
    function togglePreview(it) {
      if (!it.engine) return;
      if (playingId === it.id) { it.engine.pause(); playingId = null; render(); return; }
      for (const o of items) if (o.id !== it.id) o.engine?.pause();
      playingId = it.id;
      it.engine.seek(0);
      it.engine.play();
      render();
    }

    /* ---------------- rendering of the list */
    function trackRow(it, i) {
      const up = h('button', { type: 'button', class: 'icon-btn mv-up', 'aria-label': `Move ${it.name} up`, title: 'Move up', disabled: i === 0 || busy }, icon('up', 16));
      const down = h('button', { type: 'button', class: 'icon-btn mv-down', 'aria-label': `Move ${it.name} down`, title: 'Move down', disabled: i === items.length - 1 || busy }, icon('down', 16));
      const prev = h('button', { type: 'button', class: `icon-btn${playingId === it.id ? ' on' : ''}`, 'aria-label': `${playingId === it.id ? 'Stop' : 'Preview'} ${it.name}`, title: 'Preview', disabled: it.status !== 'ready' }, icon(playingId === it.id ? 'pause' : 'play', 16));
      const del = h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${it.name}`, title: 'Remove', disabled: busy }, icon('x', 16));
      up.addEventListener('click', () => move(it.id, -1));
      down.addEventListener('click', () => move(it.id, 1));
      prev.addEventListener('click', () => togglePreview(it));
      del.addEventListener('click', () => remove(it.id));
      const meta = it.status === 'ready' ? `${fmtTime(it.buffer.duration)} · ${describeBuffer(it.buffer)} · ${fmtBytes(it.file.size)}`
        : it.status === 'decoding' ? 'Reading audio…' : it.error;
      const li = h('li', { class: 'track-item', dataset: { id: String(it.id) }, draggable: busy ? null : 'true' },
        h('span', { class: 'grip', 'aria-hidden': 'true', title: 'Drag to reorder' }, icon('grip', 16)),
        h('span', { class: 'track-no' }, String(i + 1)),
        h('div', { class: 'track-info' }, h('div', { class: 'track-name', title: it.name }, it.name), h('div', { class: `track-meta${it.status === 'error' ? ' err' : ''}` }, meta)),
        h('div', { class: 'track-btns' }, it.status === 'decoding' ? h('span', { class: 'spinner' }) : prev, up, down, del));
      li.addEventListener('dragstart', e => { dragId = it.id; li.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', String(it.id)); } catch { /* ignore */ } });
      li.addEventListener('dragend', () => { dragId = null; li.classList.remove('dragging'); clearMarks(); });
      li.addEventListener('dragover', e => {
        if (dragId == null || dragId === it.id) return;
        e.preventDefault(); e.dataTransfer.dropEffect = 'move';
        const r = li.getBoundingClientRect(); clearMarks();
        li.classList.add(e.clientY < r.top + r.height / 2 ? 'drop-before' : 'drop-after');
      });
      li.addEventListener('dragleave', () => li.classList.remove('drop-before', 'drop-after'));
      li.addEventListener('drop', e => {
        if (dragId == null) return;
        e.preventDefault(); e.stopPropagation();
        const r = li.getBoundingClientRect();
        const after = e.clientY >= r.top + r.height / 2;
        const id = dragId; dragId = null; clearMarks();
        moveTo(id, it.id, after);
      });
      return li;
    }
    const clearMarks = () => list.querySelectorAll('.drop-before,.drop-after').forEach(n => n.classList.remove('drop-before', 'drop-after'));

    function readyItems() { return items.filter(x => x.status === 'ready'); }

    function updateSummary() {
      const ready = readyItems();
      if (!ready.length) { summary.textContent = ''; return; }
      const { total } = placeTracks(ready.map(x => x.buffer.duration), secs.value, modeSeg.value === 'crossfade');
      summary.textContent = `${ready.length} file${ready.length > 1 ? 's' : ''} · merged length ${fmtTime(total, true)}`;
    }

    function render() {
      list.replaceChildren(...items.map(trackRow));
      const anyDecoding = items.some(x => x.status === 'decoding');
      emptyNote.hidden = items.length > 0;
      clearBtn.hidden = !items.length;
      clearBtn.disabled = busy;
      mergeBtn.disabled = busy || anyDecoding || readyItems().length < 2;
      mergeBtn.title = readyItems().length < 2 ? 'Add at least two readable files' : '';
      updateSummary();
    }

    /* ---------------- merge */
    function setBusy(b) {
      busy = b;
      mergeBtn.hidden = b; cancelBtn.hidden = !b;
      secs.setDisabled(b); modeSeg.setDisabled(b);
      render();
    }
    function stop() { runId++; prog.hide(); if (busy) setBusy(false); }

    async function merge() {
      const ready = readyItems();
      if (ready.length < 2 || busy) return;
      errorSlot.replaceChildren(); result.clear();
      for (const it of items) it.engine?.pause();
      playingId = null;
      const my = ++runId;
      setBusy(true);
      prog.set(null, 'Joining files…');
      await new Promise(r => setTimeout(r, 30));
      try {
        const sr = 44100;
        const outCh = ready.some(x => x.buffer.numberOfChannels > 1) ? 2 : 1;
        const t = secs.value;
        const crossfade = modeSeg.value === 'crossfade';
        const { starts, total: totalSec } = placeTracks(ready.map(x => x.buffer.duration), t, crossfade);
        const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
        const oc = new OAC(outCh, Math.ceil(totalSec * sr), sr);
        ready.forEach((it, i) => {
          const src = oc.createBufferSource(); src.buffer = it.buffer;
          const g = oc.createGain();
          const d = it.buffer.duration;
          if (crossfade) {
            if (i > 0) { const cf = Math.min(t, ready[i - 1].buffer.duration, d); if (cf > 0) { g.gain.setValueAtTime(0, starts[i]); g.gain.linearRampToValueAtTime(1, starts[i] + cf); } }
            if (i < ready.length - 1) { const cf = Math.min(t, d, ready[i + 1].buffer.duration); if (cf > 0) { g.gain.setValueAtTime(1, starts[i] + d - cf); g.gain.linearRampToValueAtTime(0, starts[i] + d); } }
          }
          src.connect(g).connect(oc.destination);
          src.start(starts[i]);
        });
        const rendered = await oc.startRendering();
        if (my !== runId || !ctx.alive) return;
        const channels = Array.from({ length: rendered.numberOfChannels }, (_, c) => rendered.getChannelData(c).slice());
        if (normalize.checked) normalizePeak(channels, -1);
        prog.set(1, 'Preparing preview…');
        await result.show({ channels, sampleRate: sr, name: ready.length === 1 ? 'merged' : `${ready[0].name.replace(/\.[^.]+$/, '')} + ${ready.length - 1} more (merged)` });
      } catch (e) {
        if (my !== runId || !ctx.alive || isAbort(e)) return;
        console.error(e);
        errorSlot.replaceChildren(notice('error', /alloc|memory|range/i.test(e.message || '') ? 'These files are too long to merge in the browser. Try fewer or shorter files.' : `Could not merge: ${e.message || e}`));
      } finally {
        if (my === runId) { prog.hide(); setBusy(false); }
      }
    }
    mergeBtn.addEventListener('click', merge);
    cancelBtn.addEventListener('click', () => { stop(); toast('Cancelled.'); });
    clearBtn.addEventListener('click', () => { for (const it of items) releaseItem(it); items = []; result.clear(); errorSlot.replaceChildren(); render(); });
    ctx.onCleanup(() => { runId++; for (const it of items) releaseItem(it); items = []; });

    const zone = dropzone({ multiple: true, title: 'Drop audio files here, or click to choose', hint: 'Select several at once, or add more later', onFiles: addFiles });
    syncTransition();
    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: 'Audio Merger', subtitle: 'Join several clips into one file. Reorder by dragging, then choose a gap or a crossfade.',
      main: [
      h('section', { class: 'card stack' },
        zone, emptyNote, list,
        h('div', { class: 'tool-actions', style: { justifyContent: 'space-between' } }, summary, clearBtn)),
      result.el],
      side: [
      h('section', { class: 'card stack' },
        h('div', { class: 'card-head' }, h('h2', null, 'Join settings')),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Between tracks'), modeSeg.el),
        h('div', { class: 'sliders' }, secs.el),
        normalize.el,
        h('div', { class: 'tool-actions' }, mergeBtn, cancelBtn), prog.el, errorSlot)] }));
    render();
  },
};
