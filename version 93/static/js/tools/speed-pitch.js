// Speed & Pitch changer: tempo and pitch are independent (WSOLA time-stretch + resample, in a worker).
import { h, icon, toast } from '../dom.js';
import { workspace, slider, toggle, miniRange, progress, notice, ResultCard } from '../ui.js';
import { shortenSilence } from '../clean.js';
import { bufferChannels, baseName } from '../audio.js';
import { singleFileLoader } from './_common.js';

const PRESETS = [
  { label: 'Nightcore', speed: 1.25, pitch: 3 },
  { label: 'Slowed', speed: 0.85, pitch: -2 },
  { label: 'Deeper voice', speed: 1, pitch: -4 },
  { label: 'Higher voice', speed: 1, pitch: 4 },
  { label: '1.5× podcast', speed: 1.5, pitch: 0 },
];

export default {
  mount(ctx) {
    let worker = null;
    let busy = false;
    let runId = 0;

    const result = new ResultCard(ctx, { title: 'Result' });
    const prog = progress();
    const errorSlot = h('div');

    const speed = slider({
      label: 'Speed', min: 0.25, max: 3, step: 0.01, decimals: 2, suffix: '×', nudge: 0.05, defaultValue: 1, value: 1,
      labelStep: 0.25, majorStep: 0.5, hint: 'Changes tempo without changing pitch. Best quality between 0.5× and 2×.',
      onInput: () => staleResult(),
    });
    const pitch = slider({
      label: 'Pitch', min: -12, max: 12, step: 0.1, decimals: 1, suffix: 'st', nudge: 0.5, defaultValue: 0, value: 0,
      labelStep: 1, majorStep: 4, formatTick: v => (v > 0 ? `+${v}` : String(v)), hint: 'Semitones (12 = one octave). Changes pitch without changing tempo.',
      onInput: () => staleResult(),
    });
    const silOpts = h('div', { class: 'stack', hidden: true });
    const silTg = toggle({ label: 'Remove silences', checked: false, onChange: on => { silOpts.hidden = !on; } });
    const silThr = miniRange({ label: 'Counts as silence below', min: -70, max: -25, step: 1, value: -45, format: v => `${v} dB` });
    const silMin = miniRange({ label: 'Only if longer than', min: 0.1, max: 3, step: 0.05, value: 0.4, format: v => `${v.toFixed(2)} s` });
    const silKeep = miniRange({ label: 'Leave a pause of', min: 0, max: 1, step: 0.05, value: 0.15, format: v => `${v.toFixed(2)} s` });
    const silEnds = toggle({ label: 'Trim silence at the start and end', checked: true });
    silOpts.append(silThr.el, silMin.el, silKeep.el, silEnds.el);
    function staleResult() { /* result stays until the next Apply; nothing to do */ }

    const applyBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('sliders', 16), 'Apply');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const presetBtns = PRESETS.map(p => {
      const b = h('button', { type: 'button', class: 'chip' }, p.label);
      b.addEventListener('click', () => { speed.set(p.speed); pitch.set(p.pitch); });
      return b;
    });

    const loader = singleFileLoader(ctx, {
      onLoad: () => { applyBtn.disabled = false; errorSlot.replaceChildren(); },
      onClear: () => { stopWork(); result.clear(); applyBtn.disabled = true; errorSlot.replaceChildren(); },
    });

    function setBusy(b) {
      busy = b;
      applyBtn.disabled = b || !loader.state.buffer;
      applyBtn.hidden = b;
      cancelBtn.hidden = !b;
      speed.setDisabled(b); pitch.setDisabled(b);
      presetBtns.forEach(x => { x.disabled = b; });
    }
    function stopWork() {
      runId++;
      if (worker) { worker.terminate(); worker = null; }
      prog.hide();
      setBusy(false);
    }

    function apply() {
      const { buffer, file } = loader.state;
      if (!buffer || busy) return;
      const noMove = Math.abs(speed.value - 1) < 1e-6 && Math.abs(pitch.value) < 1e-6;
      if (noMove && !silTg.checked) { toast('Move the speed or pitch, or turn on silence removal — right now nothing would change.'); return; }
      errorSlot.replaceChildren();
      result.clear();
      const my = ++runId;
      const spd = speed.value, pit = pitch.value;
      setBusy(true);
      prog.set(0, 'Processing…');
      let channels = bufferChannels(buffer).map(c => c.slice());     // copies we can hand over to the worker
      let cutS = 0;
      if (silTg.checked) {
        const r = shortenSilence(channels, buffer.sampleRate, { thresholdDb: silThr.value, minSilence: silMin.value, keep: silKeep.value, trimEnds: silEnds.checked });
        channels = r.channels.map(c => c.slice()); cutS = r.removed;
        if (!(cutS > 0.01)) toast('No silences found at this level.');
      }
      if (noMove) {
        setBusy(false); prog.hide();
        result.show({ channels, sampleRate: buffer.sampleRate, name: `${baseName(file.name)} (silence removed)` }).catch(e => errorSlot.replaceChildren(notice('error', e.message || 'Could not prepare the result.')));
        return;
      }
      try {
        worker = new Worker(new URL('../workers/dsp.worker.js', import.meta.url));
      } catch (e) {
        setBusy(false); prog.hide();
        errorSlot.replaceChildren(notice('error', 'Your browser could not start a background worker.'));
        return;
      }
      const w = worker;
      w.onmessage = async ev => {
        if (my !== runId) return;
        const m = ev.data;
        if (m.type === 'progress') { prog.set(m.frac, `Processing… ${Math.round(m.frac * 100)}%`); }
        else if (m.type === 'done') {
          w.terminate(); if (worker === w) worker = null;
          prog.set(1, 'Preparing preview…');
          try {
            const tag = `${silTg.checked ? 'silence removed ' : ''}speed ${spd.toFixed(2)}x pitch ${pit >= 0 ? '+' : ''}${pit.toFixed(1)}st`;
            await result.show({ channels: m.channels, sampleRate: m.sampleRate, name: `${baseName(file.name)} (${tag})` });
          } catch (e) { if (my === runId) errorSlot.replaceChildren(notice('error', e.message || 'Could not prepare the result.')); }
          if (my === runId) { prog.hide(); setBusy(false); }
        } else if (m.type === 'error') {
          w.terminate(); if (worker === w) worker = null;
          prog.hide(); setBusy(false);
          errorSlot.replaceChildren(notice('error', `Processing failed: ${m.message}`));
        }
      };
      w.onerror = ev => {
        if (my !== runId) return;
        w.terminate(); if (worker === w) worker = null;
        prog.hide(); setBusy(false);
        errorSlot.replaceChildren(notice('error', `Processing failed: ${ev.message || 'worker error'}`));
      };
      w.postMessage({ channels, sampleRate: buffer.sampleRate, speed: spd, pitch: pit }, channels.map(c => c.buffer));
    }
    applyBtn.addEventListener('click', apply);
    cancelBtn.addEventListener('click', () => { stopWork(); toast('Cancelled.'); });
    ctx.onCleanup(stopWork);

    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: 'Speed & Pitch', subtitle: 'Faster, slower, higher or deeper. Tempo and pitch move independently.',
      main: [h('section', { class: 'card stack' }, loader.el), result.el],
      side: [
      h('section', { class: 'card stack' },
        h('div', { class: 'card-head' }, h('h2', null, 'Adjust')),
        h('div', { class: 'presets', role: 'group', 'aria-label': 'Presets' }, presetBtns),
        h('div', { class: 'sliders' }, speed.el, pitch.el),
        silTg.el, silOpts,
        h('div', { class: 'tool-actions' }, applyBtn, cancelBtn),
        prog.el, errorSlot)] }));
  },
};
