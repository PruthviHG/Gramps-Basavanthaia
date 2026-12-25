// 8D converter: the sound orbits your head. HRTF panner on a circular path + room reverb,
// rendered offline in the browser. Best on headphones.
import { h, icon, toast, fmtTime, isAbort } from '../dom.js';
import { workspace, slider, segmented, progress, notice, ResultCard } from '../ui.js';
import { baseName, normalizePeak } from '../audio.js';
import { singleFileLoader } from './_common.js';

function impulseResponse(ctx, seconds) {
  const sr = ctx.sampleRate, n = Math.floor(sr * seconds);
  const buf = ctx.createBuffer(2, n, sr);
  for (let c = 0; c < 2; c++) {
    const d = buf.getChannelData(c);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const env = Math.pow(1 - i / n, 2.6);
      lp += 0.45 * ((Math.random() * 2 - 1) - lp);          // soften the noise a little
      d[i] = lp * env;
    }
  }
  return buf;
}

export async function render8D(buffer, { period, direction, radius, reverb }) {
  const sr = buffer.sampleRate;
  const len = buffer.length;
  const tail = reverb > 0 ? Math.ceil(sr * 2.2) : Math.ceil(sr * 0.1);
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new OAC(2, len + tail, sr);

  const src = ctx.createBufferSource();
  src.buffer = buffer;

  const panner = ctx.createPanner();
  panner.panningModel = 'HRTF';
  panner.distanceModel = 'inverse';
  panner.refDistance = 1;
  panner.rolloffFactor = 0.35;
  const dur = len / sr;
  const pts = Math.max(2, Math.ceil(dur * 40));
  const X = new Float32Array(pts), Z = new Float32Array(pts);
  for (let i = 0; i < pts; i++) {
    const t = (i / (pts - 1)) * dur;
    const a = direction * 2 * Math.PI * (t / period);
    X[i] = radius * Math.sin(a);
    Z[i] = -radius * Math.cos(a);                           // start in front, then orbit
  }
  if (panner.positionX) {
    panner.positionX.setValueCurveAtTime(X, 0, dur);
    panner.positionZ.setValueCurveAtTime(Z, 0, dur);
    panner.positionY.value = 0;
  } else panner.setPosition(X[0], 0, Z[0]);

  const master = ctx.createGain();
  const comp = ctx.createDynamicsCompressor();
  src.connect(panner);
  const wetAmt = reverb / 100;
  const dry = ctx.createGain(); dry.gain.value = 1 - 0.25 * wetAmt;
  panner.connect(dry).connect(master);
  if (wetAmt > 0) {
    const conv = ctx.createConvolver();
    conv.buffer = impulseResponse(ctx, 2.0);
    const wet = ctx.createGain(); wet.gain.value = 0.9 * wetAmt;
    panner.connect(conv).connect(wet).connect(master);
  }
  master.connect(comp).connect(ctx.destination);
  src.start(0);
  const rendered = await ctx.startRendering();
  const channels = [rendered.getChannelData(0).slice(), rendered.getChannelData(1).slice()];
  normalizePeak(channels, -1);
  return { channels, sampleRate: sr };
}

export default {
  mount(ctx) {
    let runId = 0, busy = false, timer = 0;
    const result = new ResultCard(ctx, { title: 'Your 8D audio' });
    const prog = progress();
    const errorSlot = h('div');

    const period = slider({ label: 'Rotation time', min: 2, max: 30, step: 0.5, decimals: 1, suffix: 's', nudge: 1, defaultValue: 8, value: 8, labelStep: 2, majorStep: 4, hint: 'Seconds for one full circle around your head. 6–12 s feels natural.' });
    const radius = slider({ label: 'Distance', min: 1, max: 8, step: 0.1, decimals: 1, suffix: '', nudge: 0.5, defaultValue: 3, value: 3, labelStep: 1, majorStep: 1, hint: 'Larger values place the sound farther from your ears.' });
    const reverb = slider({ label: 'Room reverb', min: 0, max: 100, step: 1, decimals: 0, suffix: '%', nudge: 5, defaultValue: 25, value: 25, labelStep: 10, majorStep: 50, hint: 'Adds space. 0% keeps the sound dry.' });
    const direction = segmented({ label: 'Direction', options: [{ value: '1', label: 'Clockwise' }, { value: '-1', label: 'Counter-clockwise' }], value: '1' });

    const convertBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('headphones', 16), 'Convert to 8D');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    const loader = singleFileLoader(ctx, {
      onLoad: () => { convertBtn.disabled = false; errorSlot.replaceChildren(); },
      onClear: () => { stop(); result.clear(); convertBtn.disabled = true; errorSlot.replaceChildren(); },
    });

    function setBusy(b) {
      busy = b;
      convertBtn.hidden = b; cancelBtn.hidden = !b;
      convertBtn.disabled = b || !loader.state.buffer;
      for (const s of [period, radius, reverb, direction]) s.setDisabled(b);
    }
    function stop() { runId++; clearInterval(timer); prog.hide(); setBusy(false); }

    async function convert() {
      const { buffer, file } = loader.state;
      if (!buffer || busy) return;
      errorSlot.replaceChildren(); result.clear();
      const my = ++runId;
      setBusy(true);
      const t0 = performance.now();
      prog.set(null, 'Rendering the 8D effect…');
      timer = setInterval(() => prog.set(null, `Rendering the 8D effect… ${Math.round((performance.now() - t0) / 1000)} s`), 500);
      try {
        const out = await render8D(buffer, { period: period.value, direction: parseInt(direction.value, 10), radius: radius.value, reverb: reverb.value });
        if (my !== runId || !ctx.alive) return;
        clearInterval(timer);
        prog.set(1, 'Preparing preview…');
        await result.show({ ...out, name: `${baseName(file.name)} (8D)` });
        if (my === runId) toast('Your 8D audio is ready — use headphones.');
      } catch (e) {
        if (my !== runId || !ctx.alive || isAbort(e)) return;
        console.error(e);
        errorSlot.replaceChildren(notice('error', /alloc|memory|range/i.test(e.message || '')
          ? 'This file is too long to process in the browser. Try a shorter clip.'
          : `Could not create the 8D version: ${e.message || e}`));
      } finally {
        if (my === runId) { clearInterval(timer); prog.hide(); setBusy(false); }
      }
    }
    convertBtn.addEventListener('click', convert);
    cancelBtn.addEventListener('click', () => { stop(); toast('Cancelled.'); });
    ctx.onCleanup(stop);

    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: '8D Converter', subtitle: 'Make the sound travel in a circle around your head. Put on headphones.',
      main: [h('section', { class: 'card stack' }, loader.el), result.el],
      side: [
      h('section', { class: 'card stack' },
        h('div', { class: 'card-head' }, h('h2', null, 'Shape the effect')),
        h('div', { class: 'sliders' }, period.el, radius.el, reverb.el),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Direction'), direction.el),
        h('div', { class: 'tool-actions' }, convertBtn, cancelBtn), prog.el, errorSlot)] }));
  },
};
