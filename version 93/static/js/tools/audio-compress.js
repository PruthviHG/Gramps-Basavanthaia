// Audio Compressor: make audio files much smaller as MP3 (works everywhere) or Opus (smallest, .webm).
import { h, icon, fmtBytes, fmtTime, isAbort, toast } from '../dom.js';
import { workspace, segmented, selectBox, progress, notice } from '../ui.js';
import { bufferChannels, encodeMp3, downloadBlob, baseName } from '../audio.js';
import { hasWebCodecs, NEEDS_CHROME, encodeOpus, resampleChannels } from '../codecs.js';
import { WebMWriter } from '../webm.js';
import { MediaEngine, createPlayer } from '../player.js';
import { singleFileLoader } from './_common.js';

const MP3_RATES = [32, 48, 64, 96, 128, 160, 192];
const OPUS_RATES = [16, 24, 32, 48, 64, 96];

export default {
  mount(ctx) {
    let busy = false, ac = null;
    let out = null;           // { blob, name, url, engine, player }
    const errorSlot = h('div'), prog = progress();
    const resultEl = h('section', { class: 'card result', hidden: true, 'aria-live': 'polite' });
    const settings = h('section', { class: 'card stack', hidden: true });

    const fmtSeg = segmented({ label: 'Format', options: [{ value: 'mp3', label: 'MP3 — plays everywhere' }, { value: 'opus', label: 'Opus — smallest (.webm)' }], value: 'mp3', onChange: () => { fillRates(); est(); } });
    const rateSel = selectBox({ label: 'Bitrate', options: [{ value: '64', label: '64 kbps' }], value: '64', onChange: () => est() });
    const chSel = selectBox({ label: 'Channels', options: [{ value: 'keep', label: 'Keep as is' }, { value: 'mono', label: 'Mono (best for voice and podcasts)' }], value: 'keep', onChange: () => est() });
    const srSel = selectBox({ label: 'Sample rate', options: [{ value: 'orig', label: 'Keep original' }, { value: '22050', label: '22.05 kHz (voice, smaller)' }, { value: '16000', label: '16 kHz (speech only, smallest)' }], value: 'orig', onChange: () => est() });
    const estLine = h('div', { class: 'field-hint', role: 'status' });
    const goBtn = h('button', { type: 'button', class: 'btn primary' }, icon('layers', 16), 'Compress audio');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const srField = h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Sample rate'), srSel.el);

    function fillRates() {
      const opus = fmtSeg.value === 'opus';
      const list = opus ? OPUS_RATES : MP3_RATES;
      rateSel.el.replaceChildren(...list.map(r => h('option', { value: String(r) }, `${r} kbps${opus && r === 32 ? ' — good for voice' : ''}${!opus && r === 128 ? ' — good for music' : ''}`)));
      rateSel.el.value = String(opus ? 48 : 96);
      srField.hidden = opus;                          // Opus always runs at 48 kHz internally
    }
    fillRates();

    const loader = singleFileLoader(ctx, {
      title: 'Drop an audio file here, or click to choose', previewLabel: 'Original',
      onLoad: () => { settings.hidden = false; est(); },
      onClear: () => { clearResult(); settings.hidden = true; errorSlot.replaceChildren(); cancelWork(true); },
    });

    function est() {
      const st = loader.state;
      if (!st.buffer) return;
      const kbps = parseInt(rateSel.value, 10);
      const bytes = (kbps * 1000 * st.buffer.duration) / 8;
      estLine.textContent = `Estimated size ≈ ${fmtBytes(bytes)} (original ${fmtBytes(st.file.size)})`;
    }

    function clearResult() {
      if (out) { out.player?.destroy(); out.engine?.destroy(); URL.revokeObjectURL(out.url); out = null; }
      resultEl.replaceChildren(); resultEl.hidden = true;
    }
    function setBusy(b) {
      busy = b; goBtn.hidden = b; cancelBtn.hidden = !b;
      for (const c of [rateSel, chSel, srSel]) c.setDisabled(b);
      fmtSeg.setDisabled(b);
    }
    function cancelWork(silent) { ac?.abort(); ac = null; prog.hide(); if (busy) setBusy(false); if (!silent) toast('Cancelled.'); }

    async function compress() {
      const st = loader.state;
      if (!st.buffer || busy) return;
      errorSlot.replaceChildren(); clearResult();
      const my = ac = new AbortController(); const signal = my.signal;
      setBusy(true); prog.set(null, 'Preparing…');
      try {
        const kbps = parseInt(rateSel.value, 10);
        const mono = chSel.value === 'mono';
        let chs = bufferChannels(st.buffer);
        let sr = st.buffer.sampleRate;
        let blob, ext;
        if (fmtSeg.value === 'opus') {
          if (!hasWebCodecs()) throw new Error(NEEDS_CHROME);
          const enc = await encodeOpus(chs, sr, { bitrate: kbps * 1000, mono, signal, onProgress: f => prog.set(f, `Compressing… ${Math.round(f * 100)}%`) });
          const mux = new WebMWriter({ audio: { channels: enc.channels, sampleRate: 48000 } });
          enc.packets.forEach(p => mux.addAudioPacket(p));
          blob = mux.finish(); ext = 'webm';
        } else {
          if (srSel.value !== 'orig') { prog.set(null, 'Resampling…'); chs = await resampleChannels(chs, sr, parseInt(srSel.value, 10)); sr = parseInt(srSel.value, 10); }
          if (mono && chs.length > 1) { const m = new Float32Array(chs[0].length); for (let i = 0; i < m.length; i++) m[i] = (chs[0][i] + chs[1][i]) / 2; chs = [m]; }
          blob = await encodeMp3(chs, sr, kbps, { signal, onProgress: f => prog.set(f, `Compressing… ${Math.round(f * 100)}%`) });
          ext = 'mp3';
        }
        if (!ctx.alive || signal.aborted) return;
        prog.hide(); setBusy(false); ac = null;
        const url = URL.createObjectURL(blob);
        const engine = new MediaEngine(url);
        const player = createPlayer(engine, { label: 'Compressed audio preview' });
        out = { blob, url, engine, player };
        const pct = Math.round((1 - blob.size / st.file.size) * 100);
        const dl = h('button', { type: 'button', class: 'btn primary' }, icon('download', 16), `Download .${ext}`);
        dl.addEventListener('click', () => downloadBlob(blob, `${baseName(st.file.name)}-compressed.${ext}`));
        resultEl.replaceChildren(
          h('div', { class: 'result-head' }, h('h3', null, 'Compressed audio'), h('div', { class: 'muted small' }, `${fmtBytes(st.file.size)} → ${fmtBytes(blob.size)} · ${pct >= 0 ? `${pct}% smaller` : `${-pct}% larger`}`)),
          pct < 0 ? notice('error', 'The result is larger than the original. Pick a lower bitrate.') : null,
          player.el,
          h('div', { class: 'field-hint' }, 'Listen to it before downloading. If it sounds thin or watery, raise the bitrate.'),
          h('div', { class: 'actions' }, dl));
        resultEl.hidden = false;
        resultEl.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      } catch (e) {
        if (isAbort(e) || signal.aborted) { if (busy) { prog.hide(); setBusy(false); } return; }
        prog.hide(); setBusy(false); ac = null;
        errorSlot.replaceChildren(notice('error', e.message || 'Compression failed.'));
      }
    }

    goBtn.addEventListener('click', compress);
    cancelBtn.addEventListener('click', () => cancelWork(false));
    ctx.onCleanup(() => { cancelWork(true); clearResult(); });

    settings.append(
      h('div', { class: 'card-head' }, h('h2', null, 'Settings')),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Format'), fmtSeg.el),
      h('div', { class: 'form-row' }, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Bitrate'), rateSel.el), h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Channels'), chSel.el), srField),
      estLine,
      h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot);

    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: 'Audio Compressor', subtitle: 'Shrink audio for sharing or uploading. Private — it all happens in your browser.',
      main: [h('section', { class: 'card stack' }, loader.el), resultEl], side: [settings] }));
  },
};
