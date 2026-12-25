// Reusable UI building blocks used by the TTS page and all tools.
import { h, icon, clamp, fmtBytes, fmtTime, toast, isAbort } from './dom.js';
import { looksLikeMedia, encodeWav, encodeMp3, downloadBlob, baseName } from './audio.js';
import { MediaEngine, createPlayer } from './player.js';
import { reveal, scrollToSee, setOpen } from './motion.js';

/* ------------------------------------------------------------------ dropzone */

export function dropzone({ multiple = false, title, hint, accept = 'audio/*,video/*,.mp3,.wav,.m4a,.aac,.ogg,.opus,.flac,.webm,.mp4,.mov,.mkv,.wma,.aiff', onFiles, compact = false }) {
  const input = h('input', { type: 'file', accept, multiple, hidden: true, tabindex: '-1' });
  const zone = h('div', {
    class: `dropzone${compact ? ' compact' : ''}`, tabindex: '0', role: 'button', 'aria-label': title,
  }, icon('upload', compact ? 18 : 24), h('div', { class: 'dz-text' },
    h('div', { class: 'dz-title' }, title), hint ? h('div', { class: 'dz-hint' }, hint) : null), input);

  const take = (list) => {
    let files = [...list];
    const media = files.filter(looksLikeMedia);
    if (!media.length) { if (files.length) toast('That doesn’t look like an audio or video file.', 'error'); return; }
    if (media.length < files.length) toast(`Skipped ${files.length - media.length} file(s) that aren’t audio or video.`);
    files = multiple ? media : [media[0]];
    onFiles(files);
  };
  zone.addEventListener('click', e => { if (e.target !== input) input.click(); });
  zone.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } });
  input.addEventListener('change', () => { const files = [...input.files]; input.value = ''; if (files.length) take(files); });
  let depth = 0;
  zone.addEventListener('dragenter', e => { e.preventDefault(); depth++; zone.classList.add('over'); });
  zone.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  zone.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) zone.classList.remove('over'); });
  zone.addEventListener('drop', e => {
    e.preventDefault(); e.stopPropagation(); depth = 0; zone.classList.remove('over');
    if (e.dataTransfer?.files?.length) take(e.dataTransfer.files);
  });
  return zone;
}

/* ------------------------------------------------------------------ slider with numbers */

export function slider({
  label, min, max, step = 0.01, decimals = 2, suffix = '', nudge = 0.1, labelStep, majorStep,
  value, defaultValue, onInput, formatTick, hint,
}) {
  const def = defaultValue ?? value ?? min;
  let current = clamp(value ?? def, min, max);
  const factor = 10 ** decimals;
  const round = v => Math.round(v * factor) / factor;
  const fmt = v => v.toFixed(decimals);

  const range = h('input', { type: 'range', class: 'range', min, max, step, value: current, 'aria-label': label });
  const num = h('input', { type: 'text', inputmode: 'decimal', class: 'num', value: fmt(current), 'aria-label': `${label} (type a value)`, autocomplete: 'off', spellcheck: 'false' });
  const minus = h('button', { type: 'button', class: 'step-btn', 'aria-label': `Decrease ${label}` }, icon('minus', 14));
  const plus = h('button', { type: 'button', class: 'step-btn', 'aria-label': `Increase ${label}` }, icon('plus', 14));
  const reset = h('button', { type: 'button', class: 'link-btn', 'aria-label': `Reset ${label}` }, 'Reset');

  const ticks = h('div', { class: 'ticks', 'aria-hidden': 'true' });
  if (labelStep) {
    const n = Math.round((max - min) / labelStep);
    for (let i = 0; i <= n; i++) {
      const v = min + i * labelStep;
      const frac = (v - min) / (max - min);
      const major = !majorStep || Math.abs((v - min) / majorStep - Math.round((v - min) / majorStep)) < 1e-6;
      const text = formatTick ? formatTick(v) : String(Number(v.toFixed(2)));
      ticks.append(h('span', { class: `tick${major ? ' major' : ''}`, style: { '--f': String(frac) } }, h('i'), h('b', null, text)));
    }
  }

  const el = h('div', { class: 'slider-field' },
    h('div', { class: 'slider-head' },
      h('label', null, label),
      h('div', { class: 'slider-value' }, minus, num, suffix ? h('span', { class: 'suffix' }, suffix) : null, plus, reset)),
    h('div', { class: 'slider-body' }, range, ticks),
    hint ? h('div', { class: 'field-hint' }, hint) : null);

  function paint() {
    range.value = current;
    num.value = fmt(current);
    reset.style.visibility = Math.abs(current - def) > 1e-9 ? 'visible' : 'hidden';
    range.style.setProperty('--fill', `${((current - min) / (max - min)) * 100}%`);
  }
  function set(v, fire = false) {
    const next = clamp(round(v), min, max);
    const changed = next !== current;
    current = next;
    paint();
    if (fire && changed) onInput?.(current);
  }
  range.addEventListener('input', () => set(parseFloat(range.value), true));
  const commit = () => {
    const parsed = parseFloat(String(num.value).replace(',', '.'));
    if (Number.isNaN(parsed)) { paint(); return; }
    set(parsed, true);
    paint();
  };
  num.addEventListener('change', commit);
  num.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); num.blur(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); set(current + step * 10, true); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); set(current - step * 10, true); }
  });
  num.addEventListener('focus', () => num.select());
  minus.addEventListener('click', () => set(current - nudge, true));
  plus.addEventListener('click', () => set(current + nudge, true));
  reset.addEventListener('click', () => set(def, true));
  paint();

  return {
    el,
    get value() { return current; },
    set,
    setDisabled(b) { for (const x of [range, num, minus, plus, reset]) x.disabled = b; el.classList.toggle('disabled', b); },
  };
}

/* ------------------------------------------------------------------ segmented control */

export function segmented({ label, options, value, onChange }) {
  let current = value ?? options[0].value;
  const buttons = options.map(o => h('button', {
    type: 'button', role: 'radio', class: 'seg-btn', dataset: { v: o.value },
    onclick: () => select(o.value, true),
  }, o.label));
  const el = h('div', { class: 'segmented', role: 'radiogroup', 'aria-label': label }, buttons);
  function paint() {
    for (const b of buttons) {
      const on = b.dataset.v === String(current);
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
      b.classList.toggle('on', on);
    }
  }
  function select(v, fire) {
    const changed = v !== current;
    current = v;
    paint();
    if (fire && changed) onChange?.(v);
  }
  el.addEventListener('keydown', e => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
    e.preventDefault();
    const i = options.findIndex(o => o.value === current);
    const d = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
    const nxt = options[(i + d + options.length) % options.length].value;
    select(nxt, true);
    buttons.find(b => b.dataset.v === String(nxt))?.focus();
  });
  paint();
  return {
    el, get value() { return current; }, set: v => select(v, false),
    setDisabled(b) { for (const x of buttons) x.disabled = b; },
  };
}

/* ------------------------------------------------------------------ progress */

export function progress() {
  const fill = h('div', { class: 'fill' });
  const text = h('div', { class: 'prog-text' });
  const el = h('div', { class: 'progress', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, hidden: true },
    h('div', { class: 'track' }, fill), text);
  return {
    el,
    show() { el.hidden = false; },
    hide() { el.hidden = true; },
    set(frac, msg) {
      el.hidden = false;
      el.classList.toggle('indeterminate', frac == null);
      if (frac != null) {
        const p = clamp(frac, 0, 1);
        fill.style.width = `${(p * 100).toFixed(1)}%`;
        el.setAttribute('aria-valuenow', String(Math.round(p * 100)));
      } else el.removeAttribute('aria-valuenow');
      if (msg !== undefined) text.textContent = msg;
    },
  };
}

/* ------------------------------------------------------------------ misc widgets */

export function notice(kind, message) {
  return h('div', { class: `notice ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, icon(kind === 'error' ? 'alert' : 'check', 18), h('div', null, message));
}

export function fileChip({ name, meta, onRemove, removeLabel = 'Remove file' }) {
  return h('div', { class: 'file-chip' },
    h('span', { class: 'file-ic' }, icon('file', 20)),
    h('div', { class: 'file-info' }, h('div', { class: 'file-name', title: name }, name), meta ? h('div', { class: 'file-meta' }, meta) : null),
    onRemove ? h('button', { type: 'button', class: 'icon-btn', 'aria-label': removeLabel, title: removeLabel, onclick: onRemove }, icon('x', 16)) : null);
}

export function field(label, control, hint) {
  return h('div', { class: 'field' }, h('div', { class: 'field-label' }, label), control, hint ? h('div', { class: 'field-hint' }, hint) : null);
}

export function toggle({ label, checked = false, onChange }) {
  const input = h('input', { type: 'checkbox', class: 'switch', checked: checked || null });
  input.checked = checked;
  input.addEventListener('change', () => onChange?.(input.checked));
  return { el: h('label', { class: 'toggle' }, input, h('span', { class: 'switch-ui' }), h('span', null, label)), get checked() { return input.checked; }, set(v) { input.checked = v; } };
}

export function selectBox({ label, options, value, onChange }) {
  const sel = h('select', { class: 'select', 'aria-label': label }, options.map(o => h('option', { value: o.value }, o.label)));
  sel.value = value ?? options[0].value;
  sel.addEventListener('change', () => onChange?.(sel.value));
  return { el: sel, get value() { return sel.value; }, set(v) { sel.value = v; }, setDisabled(b) { sel.disabled = b; } };
}

/* ------------------------------------------------------------------ result card */

/**
 * Shows a finished audio result with a preview player and WAV / MP3 downloads.
 * `show({ channels, sampleRate, name })` replaces any previous result.
 */
export class ResultCard {
  constructor(ctx, { title = 'Result' } = {}) {
    this.ctx = ctx;
    this.title = title;
    this.el = h('section', { class: 'card result', hidden: true, 'aria-live': 'polite' });
    this._cleanup = () => this.clear();
    ctx.onCleanup(this._cleanup);
    this._mp3Abort = null;
  }

  clear() {
    this._mp3Abort?.abort();
    this._mp3Abort = null;
    this.player?.destroy();
    this.engine?.destroy();
    if (this.url) URL.revokeObjectURL(this.url);
    this.player = this.engine = this.url = this.wav = null;
    this.el.replaceChildren();
    this.el.hidden = true;
  }

  async show({ channels, sampleRate, name, scroll = true }) {
    this.clear();
    const wav = await encodeWav(channels, sampleRate, { signal: this.ctx.signal });
    if (!this.ctx.alive) return;
    this.wav = wav;
    this.url = URL.createObjectURL(wav);
    this.engine = new MediaEngine(this.url);
    this.player = createPlayer(this.engine, { label: `${this.title} preview` });

    const seconds = channels[0].length / sampleRate;
    const fileBase = String(name || 'audio').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120);
    const status = h('div', { class: 'dl-status', role: 'status' });
    const bar = progress();
    const bitrate = selectBox({ label: 'MP3 bitrate', options: [{ value: '128', label: '128 kbps' }, { value: '192', label: '192 kbps' }, { value: '256', label: '256 kbps' }, { value: '320', label: '320 kbps' }], value: '256' });
    const mp3Btn = h('button', { type: 'button', class: 'btn' }, icon('download', 16), 'Download MP3');
    const wavBtn = h('button', { type: 'button', class: 'btn primary' }, icon('download', 16), 'Download WAV');

    wavBtn.addEventListener('click', () => downloadBlob(wav, `${fileBase}.wav`));
    mp3Btn.addEventListener('click', async () => {
      if (this._mp3Abort) return;
      const ac = new AbortController();
      this._mp3Abort = ac;
      const onAbort = () => ac.abort();
      this.ctx.signal.addEventListener('abort', onAbort, { once: true });
      mp3Btn.disabled = true; bitrate.setDisabled(true);
      status.textContent = '';
      bar.set(0, 'Encoding MP3…');
      try {
        const blob = await encodeMp3(channels, sampleRate, parseInt(bitrate.value, 10), { signal: ac.signal, onProgress: f => bar.set(f, `Encoding MP3… ${Math.round(f * 100)}%`) });
        downloadBlob(blob, `${fileBase}.mp3`);
        status.textContent = `MP3 ready · ${fmtBytes(blob.size)}`;
      } catch (e) {
        if (!isAbort(e)) { status.textContent = ''; toast(e.message || 'MP3 export failed.', 'error', 6000); }
      } finally {
        this.ctx.signal.removeEventListener('abort', onAbort);
        bar.hide();
        this._mp3Abort = null;
        mp3Btn.disabled = false; bitrate.setDisabled(false);
      }
    });

    this.el.replaceChildren(
      h('div', { class: 'result-head' },
        h('h3', null, this.title),
        h('div', { class: 'muted small' }, `${fmtTime(seconds)} · ${channels.length === 1 ? 'Mono' : 'Stereo'} · ${(sampleRate / 1000).toFixed(1)} kHz · ${fmtBytes(wav.size)} WAV`)),
      this.player.el,
      h('div', { class: 'actions' }, wavBtn, h('div', { class: 'mp3-group' }, mp3Btn, bitrate.el)),
      bar.el, status);
    this.el.hidden = false;
    reveal(this.el);
    if (scroll) scrollToSee(this.el);
  }
}

/** A quiet "more options" row that opens smoothly. */
export function disclosure({ title, body, open = false }) {
  const panel = h('div', { class: 'disc-body stack' }, body);
  panel.hidden = !open;
  const btn = h('button', { type: 'button', class: 'disc-btn', 'aria-expanded': String(open) }, h('span', null, title), icon('chevronDown', 16));
  const wrap = h('div', { class: `disc${open ? ' open' : ''}` }, btn, panel);
  btn.addEventListener('click', () => { const on = panel.hidden; btn.setAttribute('aria-expanded', String(on)); wrap.classList.toggle('open', on); setOpen(panel, on); });
  return { el: wrap, open: on => { btn.setAttribute('aria-expanded', String(on)); wrap.classList.toggle('open', on); setOpen(panel, on, true); } };
}

/* ------------------------------------------------------------------ page header */

export function pageHead({ title, subtitle, back = true }) {
  return h('header', { class: 'page-head' },
    back ? h('a', { class: 'back-link', href: '#/' }, icon('arrowLeft', 15), document.documentElement.dataset.home || 'Home') : null,
    h('h1', null, title),
    subtitle ? h('p', { class: 'lede' }, subtitle) : null);
}

/** Full-width page: a compact heading, then a main column and (optionally) a sticky side column of controls. */
export function workspace({ title, subtitle, back = true, main = [], side = [] }) {
  const sideEl = side.length ? h('aside', { class: 'ws-side' }, side) : null;
  return h('section', { class: 'page ws' },
    pageHead({ title, subtitle, back }),
    h('div', { class: 'workspace' }, h('div', { class: 'ws-main' }, main), sideEl));
}

/** Native <dialog> modal. Returns { close, el }. */
export function openModal({ title, body, actions = [], onClose, wide = false }) {
  const dlg = h('dialog', { class: `modal${wide ? ' wide' : ''}`, 'aria-label': title });
  const close = () => { if (dlg.open) dlg.close(); };
  const x = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close' }, icon('x', 18));
  x.addEventListener('click', close);
  const foot = h('div', { class: 'modal-foot' }, actions.map(a => {
    const b = h('button', { type: 'button', class: `btn${a.primary ? ' primary' : ''}${a.danger ? ' danger' : ''}` }, a.label);
    b.addEventListener('click', () => { if (a.onClick?.() !== false) close(); });
    return b;
  }));
  dlg.append(h('div', { class: 'modal-head' }, h('h2', null, title), x), h('div', { class: 'modal-body' }, body), foot);
  dlg.addEventListener('close', () => { dlg.remove(); onClose?.(); });
  dlg.addEventListener('mousedown', e => { if (e.target === dlg) close(); });
  document.body.append(dlg);
  dlg.showModal();
  return { close, el: dlg };
}

/** Labelled number input. */
export function numberField({ label, value = 0, min = 0, max = 9999, step = 1, hint, suffix }) {
  const input = h('input', { type: 'number', class: 'text-input', min: String(min), max: String(max), step: String(step), value: String(value), inputmode: 'decimal' });
  const el = h('label', { class: 'field' }, h('span', { class: 'field-label' }, label),
    h('span', { class: 'input-wrap' }, input, suffix ? h('span', { class: 'input-suffix' }, suffix) : null),
    hint ? h('span', { class: 'field-hint' }, hint) : null);
  return { el, input, get value() { const v = parseFloat(input.value); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : 0; }, set(v) { input.value = String(v); } };
}

/** Compact labelled range slider with a live value read-out. */
export function miniRange({ label, min, max, step = 1, value, format, onInput }) {
  const fmt = format || (v => String(Math.round(v * 100) / 100));
  const out = h('span', { class: 'mini-val' }, fmt(value));
  const range = h('input', { type: 'range', class: 'range', min, max, step, value, 'aria-label': label });
  const paint = () => range.style.setProperty('--fill', `${((range.value - min) / (max - min)) * 100}%`);
  range.addEventListener('input', () => { paint(); out.textContent = fmt(parseFloat(range.value)); onInput?.(parseFloat(range.value)); });
  paint();
  return { el: h('div', { class: 'mini' }, h('div', { class: 'mini-head' }, h('span', null, label), out), range),
    get value() { return parseFloat(range.value); }, set(v) { range.value = v; paint(); out.textContent = fmt(v); } };
}

/** Colour swatch + hex read-out. */
export function colorField({ label, value, onInput }) {
  const input = h('input', { type: 'color', class: 'color-input', value, 'aria-label': label });
  const hex = h('span', { class: 'color-hex' }, value.toUpperCase());
  input.addEventListener('input', () => { hex.textContent = input.value.toUpperCase(); onInput?.(input.value); });
  return { el: h('label', { class: 'color-field' }, input, h('span', { class: 'color-meta' }, h('span', null, label), hex)),
    get value() { return input.value; }, set(v) { input.value = v; hex.textContent = v.toUpperCase(); } };
}

/** Tab strip + panels. `tabs`: [{id,label,el}]. */
export function tabs(list, { initial } = {}) {
  const bar = h('div', { class: 'tabs', role: 'tablist' });
  const panels = h('div', { class: 'tab-panels' });
  const btns = new Map(), els = new Map();
  const show = id => { for (const [k, b] of btns) { b.setAttribute('aria-selected', String(k === id)); b.tabIndex = k === id ? 0 : -1; els.get(k).hidden = k !== id; } };
  for (const t of list) {
    const b = h('button', { type: 'button', role: 'tab', class: 'tab' }, t.label);
    b.addEventListener('click', () => show(t.id));
    b.addEventListener('keydown', e => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const ids = list.map(x => x.id), i = ids.indexOf(t.id), n = ids[(i + (e.key === 'ArrowRight' ? 1 : ids.length - 1)) % ids.length];
      show(n); btns.get(n).focus();
    });
    btns.set(t.id, b); els.set(t.id, h('div', { class: 'tab-panel', role: 'tabpanel', hidden: true }, t.el)); bar.append(b); panels.append(els.get(t.id));
  }
  show(initial || list[0].id);
  return { el: h('div', { class: 'tabset' }, bar, panels), show };
}

/** Pick a local image; calls onImage(ImageBitmap|null). */
export function imagePicker({ label, onImage }) {
  const input = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', hidden: true });
  const name = h('span', { class: 'pick-name' }, 'No image');
  const pick = h('button', { type: 'button', class: 'btn small' }, icon('upload', 14), label);
  const clear = h('button', { type: 'button', class: 'btn small', hidden: true }, 'Remove');
  pick.addEventListener('click', () => input.click());
  let bmp = null;
  const reset = () => { bmp?.close?.(); bmp = null; name.textContent = 'No image'; clear.hidden = true; input.value = ''; onImage(null); };
  clear.addEventListener('click', reset);
  input.addEventListener('change', async () => {
    const f = input.files?.[0]; if (!f) return;
    try { const b = await createImageBitmap(f); bmp?.close?.(); bmp = b; name.textContent = f.name; clear.hidden = false; onImage(b); }
    catch { toast('That image could not be read.', 'error'); reset(); }
  });
  return { el: h('div', { class: 'pick-row' }, pick, clear, name, input), reset };
}
