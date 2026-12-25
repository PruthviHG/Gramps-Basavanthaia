// Audio Mixer: several recordings on one timeline, each with its own volume, speed and start time. Nothing else touches the sound.
// FFmpeg on this computer writes the mix as 32-bit float WAV or 24-bit FLAC (both lossless).
import { h, icon, toast, fmtBytes } from '../dom.js';
import { workspace, selectBox, progress, notice, dropzone, fileChip, field, miniRange, numberField } from '../ui.js';

const MAX = 12;
const dB = v => (v > 0 ? '+' : '') + (Math.round(v * 10) / 10) + ' dB';
const len = s => { s = Math.round(s); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

export default {
  mount(ctx) {
    let tracks = [], uid = 0, busy = false, ac = null, resultUrl = null;
    const listEl = h('div', { class: 'mix-list' }), errorSlot = h('div'), prog = progress();
    const result = h('section', { class: 'card stack', hidden: true });
    const fmt = selectBox({ label: 'Save as', options: [{ value: 'wav', label: 'WAV (32-bit float)' }, { value: 'flac', label: 'FLAC (24-bit)' }], value: 'wav' });
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('layers', 16), 'Mix');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    const zone = dropzone({ multiple: true, title: 'Drop audio files here, or click to choose', onFiles: fs => add(fs), compact: false });

    function add(files) {
      for (const f of files) {
        if (tracks.length >= MAX) { toast(`Up to ${MAX} tracks.`, 'error'); break; }
        const t = { id: ++uid, file: f, url: URL.createObjectURL(f), dur: 0 };
        t.vol = miniRange({ label: 'Volume', min: -30, max: 12, step: 0.5, value: 0, format: dB });
        t.speed = miniRange({ label: 'Speed', min: 0.5, max: 2, step: 0.01, value: 1, format: v => v.toFixed(2) + '×' });
        t.start = numberField({ label: 'Starts at (s)', value: 0, min: 0, max: 99999, step: 0.1 });
        t.from = numberField({ label: 'Use from (s)', value: 0, min: 0, max: 99999, step: 0.1 });
        t.to = numberField({ label: 'Use until (s)', value: 0, min: 0, max: 99999, step: 0.1, hint: '0 = to the end' });
        t.audio = h('audio', { controls: true, preload: 'metadata', src: t.url, class: 'mix-audio' });
        t.meta = h('span', { class: 'muted small' });
        t.audio.addEventListener('loadedmetadata', () => { t.dur = t.audio.duration; t.meta.textContent = len(t.dur); });
        tracks.push(t);
      }
      paint();
    }
    function remove(t) { URL.revokeObjectURL(t.url); tracks = tracks.filter(x => x !== t); paint(); }
    function paint() {
      listEl.replaceChildren(...tracks.map((t, i) => h('section', { class: 'card stack compact mix-track' },
        h('div', { class: 'mix-head' }, h('b', null, `${i + 1}`), h('span', { class: 'mix-name', title: t.file.name }, t.file.name), t.meta,
          h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Remove', title: 'Remove', onclick: () => remove(t) }, icon('x', 16))),
        t.audio,
        h('div', { class: 'mix-grid' }, t.vol.el, t.speed.el, t.start.el, t.from.el, t.to.el))));
      goBtn.disabled = !tracks.length || busy;
      zone.classList.toggle('compact', tracks.length > 0);
    }
    function setBusy(b) { busy = b; goBtn.hidden = b; stopBtn.hidden = !b; goBtn.disabled = b || !tracks.length; }

    async function run() {
      if (busy || !tracks.length) return;
      errorSlot.replaceChildren(); result.hidden = true;
      const fd = new FormData();
      fd.append('format', fmt.value);
      fd.append('cfg', JSON.stringify(tracks.map(t => ({ db: t.vol.value, speed: t.speed.value, start: t.start.value, from: t.from.value, to: t.to.value }))));
      tracks.forEach((t, i) => fd.append(`a${i}`, t.file, t.file.name));
      ac = new AbortController(); setBusy(true); prog.set(0.5, 'Mixing…');
      try {
        const r = await fetch('/mix/render', { method: 'POST', body: fd, signal: ac.signal });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'The mix failed.');
        showResult(j);
      } catch (e) {
        if (e.name !== 'AbortError') errorSlot.replaceChildren(notice('error', e.message || 'The mix failed.'));
      } finally { prog.hide(); setBusy(false); ac = null; }
    }
    function showResult(j) {
      const u = `/mix/file/${j.id}`;
      const over = j.peak != null && j.peak > 1.0001;
      result.replaceChildren(
        h('div', { class: 'result-head' }, h('h3', null, 'Mix'), h('div', { class: 'muted small' }, `${j.channels === 1 ? 'Mono' : 'Stereo'} · ${(j.rate / 1000).toFixed(1)} kHz · ${fmtBytes(j.bytes)} ${j.format.toUpperCase()}`)),
        h('audio', { controls: true, preload: 'metadata', src: u, class: 'mix-audio' }),
        ...(over ? [notice('warn', j.format === 'flac' ? 'The loudest part goes past full scale and is clipped in FLAC. Lower a volume, or save as WAV.' : 'The loudest part goes past full scale. WAV keeps it intact, but lower a volume before you play it on other devices.')] : []),
        h('div', { class: 'actions' }, h('a', { class: 'btn primary', href: `${u}?dl=1`, download: `mix.${j.format}` }, icon('download', 16), `Download .${j.format}`)));
      result.hidden = false; result.scrollIntoView({ block: 'nearest' });
    }
    goBtn.addEventListener('click', run); stopBtn.addEventListener('click', () => ac?.abort());
    ctx.onCleanup(() => { ac?.abort(); tracks.forEach(t => URL.revokeObjectURL(t.url)); });
    ctx.keepAlive(() => busy);

    ctx.root.append(workspace({ title: 'Audio Mixer', subtitle: 'Volume, speed and start time for each track. The sound is not changed in any other way.',
      main: [zone, listEl, result],
      side: [h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Mix')), field('Save as', fmt.el),
        h('div', { class: 'tool-actions' }, goBtn, stopBtn), prog.el, errorSlot)] }));
    paint();
  },
};
