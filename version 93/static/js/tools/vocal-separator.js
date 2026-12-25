// Vocal & Music Separator: Spleeter splits a song into vocals and music, then rebalance or export the parts.
import { h, icon, isAbort, toast } from '../dom.js';
import { workspace, slider, progress, notice } from '../ui.js';
import { encodeWav, encodeMp3, downloadBlob, baseName } from '../audio.js';
import { MediaEngine, createPlayer } from '../player.js';
import { remix } from '../separate.js';
import { spleeter } from '../spleeter.js';
import { singleFileLoader } from './_common.js';

const PRESETS = [
  ['Original', 0, 0], ['Karaoke (no vocals)', -60, 0], ['Vocals only', 0, -60],
  ['Louder vocals', 6, 0], ['Quieter vocals', -8, 0], ['Background music', -60, 3],
];

export default {
  mount(ctx) {
    let busy = false, ac = null, stems = null, out = null, timer = 0, rendering = 0;
    const errorSlot = h('div'), prog = progress();
    const resultEl = h('section', { class: 'card result', hidden: true, 'aria-live': 'polite' });
    const settings = h('div', { class: 'stack', hidden: true });

    const goBtn = h('button', { type: 'button', class: 'btn primary' }, icon('layers', 16), 'Separate vocals and music');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    const loader = singleFileLoader(ctx, {
      title: 'Drop a song here, or click to choose', previewLabel: 'Original',
      onLoad: () => { errorSlot.replaceChildren(); settings.hidden = false; },
      onClear: () => { cancelWork(true); clearResult(); stems = null; settings.hidden = true; errorSlot.replaceChildren(); },
    });

    function clearResult() {
      clearTimeout(timer); rendering++;
      if (out) { out.player?.destroy(); out.engine?.destroy(); URL.revokeObjectURL(out.url); out = null; }
      resultEl.replaceChildren(); resultEl.hidden = true;
    }
    function setBusy(b) { busy = b; goBtn.hidden = b; cancelBtn.hidden = !b; }
    function cancelWork(silent) { ac?.abort(); ac = null; prog.hide(); if (busy) setBusy(false); if (!silent) toast('Cancelled.'); }

    /* ---- adjustor */
    const vol = slider({ label: 'Vocals', min: -60, max: 12, step: 0.5, decimals: 1, suffix: 'dB', defaultValue: 0, value: 0, nudge: 0.5, labelStep: 12, majorStep: 12, formatTick: v => (v <= -60 ? 'off' : String(v)), onInput: () => schedule() });
    const mus = slider({ label: 'Music', min: -60, max: 12, step: 0.5, decimals: 1, suffix: 'dB', defaultValue: 0, value: 0, nudge: 0.5, labelStep: 12, majorStep: 12, formatTick: v => (v <= -60 ? 'off' : String(v)), onInput: () => schedule() });
    const presetRow = h('div', { class: 'chip-row', style: 'display:flex;flex-wrap:wrap;gap:8px' }, PRESETS.map(([name, v, m]) => {
      const b = h('button', { type: 'button', class: 'chip' }, name);
      b.addEventListener('click', () => { vol.set(v, false); mus.set(m, false); schedule(); });
      return b;
    }));
    const dlRow = h('div', { class: 'actions' });
    const playerSlot = h('div');

    function schedule() { clearTimeout(timer); timer = setTimeout(renderMix, 220); }
    async function renderMix() {
      if (!stems || !ctx.alive) return;
      const my = ++rendering, sr = stems.sampleRate;
      const mix = remix(stems.vocals, stems.music, vol.value, mus.value);
      const blob = await encodeWav(mix, sr);
      if (!ctx.alive || my !== rendering) return;
      const pos = out?.engine?.time || 0, wasPlaying = out?.engine?.playing;
      if (out) { out.player.destroy(); out.engine.destroy(); URL.revokeObjectURL(out.url); }
      const url = URL.createObjectURL(blob), engine = new MediaEngine(url), player = createPlayer(engine, { label: 'Adjusted mix preview' });
      out = { url, engine, player, mix };
      playerSlot.replaceChildren(player.el);
      try { if (pos) engine.seek(pos); if (wasPlaying) engine.play(); } catch { /* optional */ }
    }

    function dlButton(text, fn, primary) {
      const b = h('button', { type: 'button', class: 'btn' + (primary ? ' primary' : '') }, icon('download', 16), text);
      b.addEventListener('click', async () => { b.disabled = true; try { await fn(); } catch (e) { toast(e.message || 'Could not export.'); } b.disabled = false; });
      return b;
    }
    function showResult() {
      const sr = stems.sampleRate, base = baseName(loader.state.file.name);
      dlRow.replaceChildren(
        dlButton('Mix (.wav)', async () => downloadBlob(await encodeWav(out.mix, sr), `${base}-adjusted.wav`), true),
        dlButton('Mix (.mp3)', async () => downloadBlob(await encodeMp3(out.mix, sr, 256), `${base}-adjusted.mp3`)),
        dlButton('Vocals (.wav)', async () => downloadBlob(await encodeWav(stems.vocals, sr), `${base}-vocals.wav`)),
        dlButton('Music (.wav)', async () => downloadBlob(await encodeWav(stems.music, sr), `${base}-music.wav`)));
      resultEl.replaceChildren(
        h('div', { class: 'result-head' }, h('h3', null, 'Adjust the mix')),
        playerSlot, vol.el, mus.el, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Quick settings'), presetRow), dlRow);
      resultEl.hidden = false;
    }

    async function run() {
      const st = loader.state;
      if (!st.file || busy) return;
      errorSlot.replaceChildren(); clearResult(); stems = null;
      const my = ac = new AbortController();
      setBusy(true); prog.set(0, 'Sending…');
      try {
        const res = await spleeter(st.file, { signal: my.signal, onProgress: (f, text) => prog.set(f, text) });
        if (!ctx.alive || my.signal.aborted) return;
        stems = res; prog.hide(); setBusy(false); ac = null;
        showResult(); await renderMix();
        resultEl.scrollIntoView?.({ block: 'nearest' });
      } catch (e) {
        if (my.signal.aborted || isAbort(e)) return;
        prog.hide(); setBusy(false); ac = null;
        errorSlot.replaceChildren(notice('error', e.message || 'Separation failed.'));
      }
    }
    goBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => cancelWork(false));
    ctx.onCleanup(() => { cancelWork(true); clearResult(); });
    ctx.keepAlive(() => busy);

    settings.append(
      h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot);
    ctx.root.append(workspace({ title: 'Vocal & Music Separator', subtitle: 'Split a song into vocals and music, then make either louder, quieter or silent.',
      main: [h('section', { class: 'card stack' }, loader.el, settings), resultEl] }));
  },
};
