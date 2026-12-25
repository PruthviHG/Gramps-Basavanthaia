// Audio Cleaner: remove rumble / hum / background hiss, shorten long silences, and set the loudness.
import { h, icon, toast, fmtTime, isAbort, abortError, nextFrame } from '../dom.js';
import { workspace, selectBox, toggle, miniRange, progress, notice, ResultCard } from '../ui.js';
import { bufferChannels, baseName } from '../audio.js';
import { singleFileLoader } from './_common.js';
import { highpass, removeHum, reduceNoise, shortenSilence, studioVoice, normalizeLoudness, loudness, peakDb } from '../clean.js';

const fmtL = v => (Number.isFinite(v) ? `${v.toFixed(1)} LUFS` : 'silent');
const fmtP = v => (Number.isFinite(v) ? `${v.toFixed(1)} dBFS` : '—');

export default {
  mount(ctx) {
    let busy = false, ac = null;
    const errorSlot = h('div'), prog = progress();
    const result = new ResultCard(ctx, { title: 'Cleaned audio' });
    const report = h('div', { class: 'clean-report', hidden: true });

    const rumble = toggle({ label: 'Remove low rumble (below 80 Hz)', checked: true });
    const humSel = selectBox({ label: 'Hum', options: [{ value: '0', label: 'No hum removal' }, { value: '50', label: 'Remove 50 Hz mains hum (India, Europe)' }, { value: '60', label: 'Remove 60 Hz mains hum (USA)' }], value: '0' });
    const noiseTg = toggle({ label: 'Reduce steady background noise (hiss, fan, room tone)', checked: true });
    const noiseAmt = miniRange({ label: 'Noise reduction strength', min: 10, max: 100, step: 5, value: 60, format: v => `${v}%` });
    const studioTg = toggle({ label: 'Studio voice finish (clearer, fuller, more even)', checked: true });
    const silTg = toggle({ label: 'Shorten long silences', checked: false });
    const silThr = miniRange({ label: 'Counts as silence below', min: -70, max: -25, step: 1, value: -45, format: v => `${v} dB` });
    const silMin = miniRange({ label: 'Only if longer than', min: 0.2, max: 3, step: 0.1, value: 0.6, format: v => `${v.toFixed(1)} s` });
    const silKeep = miniRange({ label: 'Leave a pause of', min: 0.05, max: 1, step: 0.05, value: 0.25, format: v => `${v.toFixed(2)} s` });
    const trimEnds = toggle({ label: 'Trim silence at the start and end', checked: true });
    const loudSel = selectBox({ label: 'Loudness', options: [{ value: 'off', label: 'Leave as it is' }, { value: '-16', label: 'Podcast / voiceover (−16 LUFS)' }, { value: '-14', label: 'YouTube / Spotify (−14 LUFS)' }, { value: '-23', label: 'Broadcast TV (−23 LUFS)' }, { value: '-18', label: 'Quiet listening (−18 LUFS)' }], value: '-16' });
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('sliders', 16), 'Clean audio');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    const loader = singleFileLoader(ctx, {
      title: 'Drop an audio or video file here, or click to choose', hint: 'Voiceovers, podcasts, recordings … it is processed privately in your browser', previewLabel: 'Original',
      onClear: () => { stop(true); result.clear(); report.hidden = true; errorSlot.replaceChildren(); goBtn.disabled = true; },
      onLoad: st => {
        goBtn.disabled = false; report.hidden = false;
        const ch = bufferChannels(st.buffer);
        report.replaceChildren(h('div', null, h('b', null, 'Original'), ` · ${fmtL(loudness(ch, st.buffer.sampleRate))} · peak ${fmtP(peakDb(ch))}`));
      },
    });
    function setBusy(b) { busy = b; goBtn.hidden = b; cancelBtn.hidden = !b; goBtn.disabled = b || !loader.state.buffer; }
    function stop(silent) { ac?.abort(); ac = null; prog.hide(); if (busy) setBusy(false); if (!silent) toast('Cancelled.'); }
    const step = async (signal) => { if (signal.aborted) throw abortError(); await nextFrame(); };

    async function run() {
      const st = loader.state;
      if (!st.buffer || busy) return;
      errorSlot.replaceChildren(); result.clear();
      const a = ac = new AbortController(), signal = a.signal;
      setBusy(true);
      try {
        const sr = st.buffer.sampleRate;
        let ch = bufferChannels(st.buffer).map(c => Float32Array.from(c));
        const origLoud = loudness(ch, sr), origDur = ch[0].length / sr;
        const notes = [];
        if (rumble.checked) { prog.set(0.05, 'Removing rumble…'); await step(signal); ch = ch.map(c => highpass(c, sr, 80)); }
        if (humSel.value !== '0') { prog.set(0.1, 'Removing hum…'); await step(signal); ch = ch.map(c => removeHum(c, sr, parseInt(humSel.value, 10))); notes.push(`${humSel.value} Hz hum removed`); }
        if (noiseTg.checked) {
          const out = [];
          for (let k = 0; k < ch.length; k++) {
            out.push(await reduceNoise(ch[k], noiseAmt.value / 100, f => prog.set(0.15 + 0.5 * ((k + f) / ch.length), 'Reducing background noise…'), () => step(signal)));
          }
          ch = out; notes.push(`noise reduced (${noiseAmt.value}%)`);
        }
        if (studioTg.checked) { prog.set(0.66, 'Adding studio finish…'); await step(signal); ch = ch.map(c => studioVoice(c, sr)); notes.push('studio voice finish'); }
        if (silTg.checked || trimEnds.checked) {
          prog.set(0.7, 'Shortening silences…'); await step(signal);
          const r = shortenSilence(ch, sr, { thresholdDb: silThr.value, minSilence: silTg.checked ? silMin.value : 1e9, keep: silKeep.value, trimEnds: trimEnds.checked });
          ch = r.channels; if (r.removed > 0.05) notes.push(`${r.removed.toFixed(1)} s of silence removed`);
        }
        let after = loudness(ch, sr);
        if (loudSel.value !== 'off') {
          prog.set(0.85, 'Setting the loudness…'); await step(signal);
          const r = normalizeLoudness(ch, sr, parseFloat(loudSel.value)); ch = r.channels; after = r.after;
          notes.push(`loudness ${r.gainDb >= 0 ? '+' : ''}${r.gainDb.toFixed(1)} dB`);
        }
        prog.set(0.95, 'Preparing the result…');
        if (!ctx.alive || signal.aborted) return;
        report.replaceChildren(
          h('div', null, h('b', null, 'Original'), ` · ${fmtTime(origDur)} · ${fmtL(origLoud)}`),
          h('div', null, h('b', null, 'Cleaned'), ` · ${fmtTime(ch[0].length / sr)} · ${fmtL(after)} · peak ${fmtP(peakDb(ch))}`),
          notes.length ? h('div', { class: 'muted' }, notes.join(' · ')) : h('div', { class: 'muted' }, 'No changes were selected.'));
        await result.show({ channels: ch, sampleRate: sr, name: `${baseName(st.file.name)}-clean` });
        prog.hide(); setBusy(false); ac = null;
      } catch (e) {
        prog.hide(); setBusy(false); ac = null;
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', e.message || 'Could not clean this audio.'));
      }
    }

    goBtn.addEventListener('click', run);
    cancelBtn.addEventListener('click', () => stop(false));
    ctx.onCleanup(() => stop(true));
    ctx.keepAlive(() => busy);
    const group = (title, ...kids) => h('div', { class: 'stack clean-group' }, h('div', { class: 'field-label' }, title), ...kids);
    ctx.root.append(workspace({ title: 'Audio Cleaner', subtitle: 'Reduce noise and give voice recordings a studio finish: remove rumble, hum and hiss, clearer tone, even volume, set loudness. Private — it all happens in your browser.',
      main: [h('section', { class: 'card stack' }, loader.el, report), result.el],
      side: [h('section', { class: 'card stack' },
        h('div', { class: 'card-head' }, h('h2', null, 'Clean up')),
        group('Noise', rumble.el, h('div', { class: 'field' }, humSel.el), noiseTg.el, noiseAmt.el),
        group('Studio', studioTg.el),
        group('Silence', silTg.el, silThr.el, silMin.el, silKeep.el, trimEnds.el),
        group('Loudness', loudSel.el),
        h('div', { class: 'field-hint' }, 'Noise reduction works best on steady noise. It learns the noise from the quietest moments of the recording. Always listen to the result.'),
        h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot)] }));
  },
};
