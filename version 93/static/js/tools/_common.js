// Shared by the single-file tools (speed/pitch, 8D, cutter): pick a file, decode it,
// show it with an original-audio preview, and tidy everything up when replaced or left.
import { h, icon, toast, fmtTime, fmtBytes } from '../dom.js';
import { dropzone, fileChip, notice } from '../ui.js';
import { decodeFile, describeBuffer, MAX_DECODE_BYTES } from '../audio.js';
import { MediaEngine, createPlayer } from '../player.js';

export function singleFileLoader(ctx, { title = 'Drop an audio file here, or click to choose', hint = 'MP3, WAV, M4A, OGG, FLAC, MP4 … decoded privately in your browser', onLoad, onClear, previewLabel = 'Original', preview = true } = {}) {
  const holder = h('div', { class: 'loader' });
  const st = { file: null, buffer: null, url: null, engine: null, player: null };
  let token = 0;

  const zone = dropzone({ title, hint, onFiles: files => load(files[0]) });

  function releaseMedia() {
    st.player?.destroy();
    st.engine?.destroy();
    if (st.url) URL.revokeObjectURL(st.url);
    st.file = st.buffer = st.url = st.engine = st.player = null;
  }

  function showZone(message) {
    holder.replaceChildren(...[zone, message ? notice('error', message) : null].filter(Boolean));
  }

  async function load(file) {
    const my = ++token;
    onClear?.(true);
    releaseMedia();
    if (file.size > MAX_DECODE_BYTES) {
      showZone(`That file is ${fmtBytes(file.size)} — too large to process in the browser. Try a shorter clip (under ~${fmtBytes(MAX_DECODE_BYTES)}).`);
      return;
    }
    holder.replaceChildren(h('div', { class: 'file-chip' }, h('span', { class: 'spinner' }), h('div', { class: 'file-info' }, h('div', { class: 'file-name' }, file.name), h('div', { class: 'file-meta' }, 'Reading audio…'))));
    try {
      const buffer = await decodeFile(file);
      if (!ctx.alive || my !== token) return;
      if (!buffer.length) throw new Error('This file contains no audio.');
      st.file = file; st.buffer = buffer; st.url = URL.createObjectURL(file);
      st.engine = new MediaEngine(st.url);
      st.player = preview ? createPlayer(st.engine, { label: `${previewLabel} audio` }) : null;
      holder.replaceChildren(...[
        fileChip({ name: file.name, meta: `${fmtTime(buffer.duration)} · ${describeBuffer(buffer)} · ${fmtBytes(file.size)}`, onRemove: clear, removeLabel: 'Remove this file' }),
        st.player ? h('div', { class: 'preview-row' }, h('div', { class: 'field-label' }, `${previewLabel} preview`), st.player.el) : null].filter(Boolean));
      onLoad?.(st);
    } catch (e) {
      if (!ctx.alive || my !== token) return;
      releaseMedia();
      showZone(e.message || 'Could not read that file.');
      toast(e.message || 'Could not read that file.', 'error');
    }
  }

  function clear() {
    token++;
    onClear?.(false);
    releaseMedia();
    showZone();
  }

  ctx.onCleanup(() => { token++; releaseMedia(); });
  showZone();
  return { el: holder, state: st, clear, load };
}

export function busyRow(label = 'Cancel') {
  return h('button', { type: 'button', class: 'btn' }, icon('stop', 14), label);
}
