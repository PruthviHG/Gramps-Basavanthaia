// Result card for video outputs: preview, size stats, download.
import { h, icon, fmtBytes, fmtTime } from '../dom.js';
import { notice } from '../ui.js';
import { downloadBlob } from '../audio.js';

export function videoResult(ctx, { title = 'Result' } = {}) {
  const el = h('section', { class: 'card result', hidden: true, 'aria-live': 'polite' });
  let url = null;
  function clear() {
    if (url) URL.revokeObjectURL(url);
    url = null;
    el.replaceChildren();
    el.hidden = true;
  }
  ctx.onCleanup(clear);
  function show({ blob, name, duration, originalSize, note, warn }) {
    clear();
    url = URL.createObjectURL(blob);
    const video = h('video', { class: 'video-preview', controls: true, playsinline: true, preload: 'metadata', src: url });
    let stat = `${fmtBytes(blob.size)}${duration ? ` · ${fmtTime(duration)}` : ''}`;
    if (originalSize) {
      const pct = Math.round((1 - blob.size / originalSize) * 100);
      stat = `${fmtBytes(originalSize)} → ${fmtBytes(blob.size)} · ${pct >= 0 ? `${pct}% smaller` : `${-pct}% larger`}`;
    }
    const dl = h('button', { type: 'button', class: 'btn primary' }, icon('download', 16), 'Download .webm');
    dl.addEventListener('click', () => downloadBlob(blob, `${String(name).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120)}.webm`));
    el.append(...[
      h('div', { class: 'result-head' }, h('h3', null, title), h('div', { class: 'muted small' }, stat)),
      warn ? notice('error', warn) : null,
      video,
      note ? h('div', { class: 'field-hint' }, note) : null,
      h('div', { class: 'actions' }, dl)].filter(Boolean));
    el.hidden = false;
    el.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
  }
  return { el, show, clear };
}
