// Audio cutter: zoomable waveform, draggable start/end handles, exact time fields,
// "keep selection" or "remove selection", optional fades.
import { h, icon, toast, fmtTime, parseTime, clamp } from '../dom.js';
import { workspace, slider, segmented, progress, notice, ResultCard } from '../ui.js';
import { bufferChannels, buildPeaks, baseName } from '../audio.js';
import { singleFileLoader } from './_common.js';

const MIN_SEL = 0.01;          // seconds
const RULER_H = 22;

function niceStep(raw) {
  const steps = [0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200, 1800, 3600];
  return steps.find(s => s >= raw) || 3600;
}
const fmtT = (t, ms = true) => fmtTime(t, ms);

export default {
  mount(ctx) {
    const result = new ResultCard(ctx, { title: 'Your cut' });
    const errorSlot = h('div');
    const prog = progress();

    // ---- state
    let buffer = null, channels = null, peaks = null, engine = null, dur = 0;
    const sel = { start: 0, end: 0 };
    const view = { start: 0, dur: 1 };
    let mode = 'keep';
    let raf = 0;

    // ---- DOM
    const canvas = h('canvas', { class: 'wave-canvas', 'aria-hidden': 'true' });
    const selEl = h('div', { class: 'wave-sel' });
    const mkHandle = (label) => h('div', { class: 'wave-handle', role: 'slider', tabindex: '0', 'aria-label': label });
    const hStart = mkHandle('Selection start');
    const hEnd = mkHandle('Selection end');
    const playhead = h('div', { class: 'wave-playhead' });
    const wrap = h('div', { class: 'wave-wrap', 'aria-label': 'Waveform. Drag to select a range, click to place the playhead.' }, canvas, selEl, playhead, hStart, hEnd);
    const scrollBar = h('input', { type: 'range', class: 'range wave-scroll', min: 0, max: 1000, step: 1, value: 0, 'aria-label': 'Scroll waveform' });

    const startInput = h('input', { class: 'text-input', type: 'text', inputmode: 'decimal', 'aria-label': 'Start time', autocomplete: 'off', spellcheck: 'false' });
    const endInput = h('input', { class: 'text-input', type: 'text', inputmode: 'decimal', 'aria-label': 'End time', autocomplete: 'off', spellcheck: 'false' });
    const lenOut = h('div', { class: 'text-input', style: { border: '0', background: 'transparent' } });
    const resultLen = h('div', { class: 'merge-total' });

    const playBtn = h('button', { type: 'button', class: 'btn primary' }, icon('play', 14), h('span', null, 'Play selection'));
    const setStartBtn = h('button', { type: 'button', class: 'btn small', title: 'Move the start handle to the playhead' }, 'Set start here');
    const setEndBtn = h('button', { type: 'button', class: 'btn small', title: 'Move the end handle to the playhead' }, 'Set end here');
    const zoomOut = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Zoom out', title: 'Zoom out' }, icon('zoomOut', 18));
    const zoomIn = h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Zoom in', title: 'Zoom in' }, icon('zoomIn', 18));
    const zoomFit = h('button', { type: 'button', class: 'btn ghost small' }, 'Fit all');
    const zoomLabel = h('span', { class: 'muted small' });
    const modeSeg = segmented({ label: 'Cut mode', options: [{ value: 'keep', label: 'Keep selection' }, { value: 'remove', label: 'Remove selection' }], value: 'keep', onChange: v => { mode = v; onModeChange(); } });
    const fadeIn = slider({ label: 'Fade in', min: 0, max: 10, step: 0.1, decimals: 1, suffix: 's', nudge: 0.5, defaultValue: 0, value: 0, labelStep: 1, majorStep: 5 });
    const fadeOut = slider({ label: 'Fade out', min: 0, max: 10, step: 0.1, decimals: 1, suffix: 's', nudge: 0.5, defaultValue: 0, value: 0, labelStep: 1, majorStep: 5 });
    const cutBtn = h('button', { type: 'button', class: 'btn primary' }, icon('scissors', 16), 'Cut audio');
    const editor = h('section', { class: 'card stack', hidden: true });

    const loader = singleFileLoader(ctx, {
      preview: false,
      onLoad: st => setup(st),
      onClear: () => teardown(),
    });

    // ---- helpers
    const cssVar = n => getComputedStyle(document.documentElement).getPropertyValue(n).trim() || '#888';
    const width = () => wrap.clientWidth || 1;
    const t2x = t => ((t - view.start) / view.dur) * width();
    const x2t = x => view.start + (x / width()) * view.dur;
    const evX = e => e.clientX - wrap.getBoundingClientRect().left;

    function clampView() {
      view.dur = clamp(view.dur, Math.min(0.05, dur), dur);
      view.start = clamp(view.start, 0, Math.max(0, dur - view.dur));
    }

    function draw() {
      if (!buffer) return;
      const W = width(), H = wrap.clientHeight || 176, dpr = window.devicePixelRatio || 1;
      if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) { canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr); }
      const g = canvas.getContext('2d');
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      g.clearRect(0, 0, W, H);
      const muted = cssVar('--muted'), accent = cssVar('--accent'), border = cssVar('--border');
      // ruler
      const step = niceStep(view.dur / Math.max(2, W / 90));
      g.font = '11px ui-monospace, Consolas, monospace';
      g.fillStyle = muted; g.textBaseline = 'top';
      for (let t = Math.ceil(view.start / step) * step; t < view.start + view.dur + 1e-9; t += step) {
        const x = Math.round(t2x(t)) + 0.5;
        g.fillStyle = border; g.fillRect(x, RULER_H - 6, 1, H);
        g.fillStyle = muted; g.fillText(fmtT(t, step < 1), x + 4, 4);
      }
      // waveform
      const mid = RULER_H + (H - RULER_H) / 2, amp = (H - RULER_H) / 2 - 6;
      const sr = buffer.sampleRate;
      g.fillStyle = accent;
      const nBuckets = peaks.min.length;
      for (let x = 0; x < W; x++) {
        const s0 = Math.floor((view.start + (x / W) * view.dur) * sr);
        const s1 = Math.max(s0 + 1, Math.floor((view.start + ((x + 1) / W) * view.dur) * sr));
        let lo = 1, hi = -1;
        if (s1 - s0 <= peaks.bucket * 2) {
          for (const c of channels) for (let i = s0; i < s1 && i < c.length; i++) { const v = c[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
        } else {
          const b0 = Math.floor(s0 / peaks.bucket), b1 = Math.min(nBuckets, Math.ceil(s1 / peaks.bucket));
          for (let b = b0; b < b1; b++) { if (peaks.min[b] < lo) lo = peaks.min[b]; if (peaks.max[b] > hi) hi = peaks.max[b]; }
        }
        if (hi < lo) continue;
        const y1 = mid - hi * amp, y2 = mid - lo * amp;
        g.fillRect(x, y1, 1, Math.max(1, y2 - y1));
      }
      g.fillStyle = border; g.fillRect(0, mid, W, 1);
    }

    function layout() {
      if (!buffer) return;
      const x0 = t2x(sel.start), x1 = t2x(sel.end);
      selEl.style.left = `${x0}px`;
      selEl.style.width = `${Math.max(0, x1 - x0)}px`;
      selEl.classList.toggle('remove', mode === 'remove');
      hStart.style.left = `${x0}px`; hEnd.style.left = `${x1}px`;
      hStart.style.display = x0 < -12 || x0 > width() + 12 ? 'none' : '';
      hEnd.style.display = x1 < -12 || x1 > width() + 12 ? 'none' : '';
      for (const [el, t] of [[hStart, sel.start], [hEnd, sel.end]]) {
        el.setAttribute('aria-valuemin', '0'); el.setAttribute('aria-valuemax', dur.toFixed(3));
        el.setAttribute('aria-valuenow', t.toFixed(3)); el.setAttribute('aria-valuetext', fmtT(t));
      }
      paintPlayhead();
      const zoomed = view.dur < dur - 1e-6;
      scrollBar.disabled = !zoomed;
      scrollBar.value = zoomed ? Math.round((view.start / (dur - view.dur)) * 1000) : 0;
      zoomLabel.textContent = `Showing ${fmtTime(view.dur, view.dur < 10)} of ${fmtTime(dur)}`;
      zoomIn.disabled = view.dur <= Math.min(0.05, dur) + 1e-9;
      zoomOut.disabled = !zoomed;
    }

    function paintPlayhead() {
      if (!engine) return;
      const x = t2x(engine.time);
      playhead.style.left = `${x}px`;
      playhead.style.display = x < -2 || x > width() + 2 ? 'none' : '';
    }

    function fields() {
      if (document.activeElement !== startInput) startInput.value = fmtT(sel.start);
      if (document.activeElement !== endInput) endInput.value = fmtT(sel.end);
      const len = sel.end - sel.start;
      lenOut.textContent = fmtT(len);
      resultLen.textContent = `Result will be ${fmtT(mode === 'keep' ? len : dur - len)} long`;
    }
    const refresh = () => { layout(); fields(); };

    function setSel(s, e, { from } = {}) {
      s = clamp(s, 0, dur); e = clamp(e, 0, dur);
      if (e - s < MIN_SEL) { if (from === 'start') s = Math.max(0, e - MIN_SEL); else e = Math.min(dur, s + MIN_SEL); if (e - s < MIN_SEL) { s = 0; e = Math.min(dur, MIN_SEL); } }
      sel.start = s; sel.end = e;
      applyRules();
      refresh();
    }

    // ---- playback
    function rules() {
      return mode === 'keep'
        ? { end: sel.end, returnTo: sel.start }
        : { skipFrom: sel.start, skipTo: sel.end };
    }
    function applyRules() { if (engine) engine.setRules(engine.playing ? rules() : null); }
    function onModeChange() {
      playLabel();
      applyRules();
      refresh();
    }
    function playLabel() {
      const playing = engine?.playing;
      playBtn.replaceChildren(icon(playing ? 'pause' : 'play', 14), h('span', null, playing ? 'Pause' : (mode === 'keep' ? 'Play selection' : 'Preview result')));
    }
    function togglePlay() {
      if (!engine) return;
      if (engine.playing) { engine.pause(); return; }
      let t = engine.time;
      if (mode === 'keep') { if (t < sel.start || t >= sel.end - 0.02) t = sel.start; }
      else { if (t >= dur - 0.02) t = 0; if (t >= sel.start && t < sel.end) t = sel.end >= dur ? 0 : sel.end; }
      engine.seek(t);
      engine.setRules(rules());
      engine.play();
    }
    function loop() {
      raf = 0;
      if (!engine) return;
      const t = engine.time;
      if (engine.playing && (t > view.start + view.dur || t < view.start)) { view.start = clamp(t - view.dur * 0.1, 0, dur - view.dur); draw(); layout(); }
      else paintPlayhead();
      if (engine.playing) raf = requestAnimationFrame(loop);
    }
    function onEngine() {
      playLabel();
      if (engine?.playing && !raf) raf = requestAnimationFrame(loop);
      else paintPlayhead();
    }

    // ---- view
    function zoomBy(factor, anchor) {
      const a = anchor ?? view.start + view.dur / 2;
      const nd = clamp(view.dur / factor, Math.min(0.05, dur), dur);
      view.start = a - (a - view.start) * (nd / view.dur);
      view.dur = nd;
      clampView(); draw(); layout();
    }
    zoomIn.addEventListener('click', () => zoomBy(2, engine?.playing ? engine.time : undefined));
    zoomOut.addEventListener('click', () => zoomBy(0.5));
    zoomFit.addEventListener('click', () => { view.start = 0; view.dur = dur; clampView(); draw(); layout(); });
    scrollBar.addEventListener('input', () => { view.start = (scrollBar.value / 1000) * (dur - view.dur); clampView(); draw(); layout(); });
    wrap.addEventListener('wheel', e => {
      if (!buffer) return;
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); zoomBy(e.deltaY < 0 ? 1.25 : 0.8, x2t(evX(e))); }
      else if (view.dur < dur && (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey)) {
        e.preventDefault();
        view.start += ((e.deltaX || e.deltaY) / width()) * view.dur; clampView(); draw(); layout();
      }
    }, { passive: false });

    // ---- pointer: handles + selecting
    function dragHandle(el, which) {
      el.addEventListener('pointerdown', e => {
        e.preventDefault(); e.stopPropagation();
        el.setPointerCapture(e.pointerId);
        const move = ev => {
          const t = clamp(x2t(evX(ev)), 0, dur);
          if (which === 'start') setSel(Math.min(t, sel.end - MIN_SEL), sel.end, { from: 'start' });
          else setSel(sel.start, Math.max(t, sel.start + MIN_SEL), { from: 'end' });
        };
        const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
        el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
      });
      el.addEventListener('keydown', e => {
        const big = e.shiftKey ? 1 : e.ctrlKey || e.metaKey ? 0.001 : 0.01;
        const d = e.key === 'ArrowLeft' ? -big : e.key === 'ArrowRight' ? big : 0;
        if (!d) return;
        e.preventDefault();
        if (which === 'start') setSel(Math.min(sel.start + d, sel.end - MIN_SEL), sel.end, { from: 'start' });
        else setSel(sel.start, Math.max(sel.end + d, sel.start + MIN_SEL), { from: 'end' });
      });
    }
    dragHandle(hStart, 'start'); dragHandle(hEnd, 'end');

    wrap.addEventListener('pointerdown', e => {
      if (!buffer || e.target === hStart || e.target === hEnd || e.button > 0) return;
      const x0 = evX(e), t0 = clamp(x2t(x0), 0, dur);
      let dragging = false;
      wrap.setPointerCapture(e.pointerId);
      const move = ev => {
        const x = evX(ev);
        if (!dragging && Math.abs(x - x0) > 4) dragging = true;
        if (dragging) { const t = clamp(x2t(x), 0, dur); setSel(Math.min(t0, t), Math.max(t0, t), { from: t < t0 ? 'start' : 'end' }); }
      };
      const up = () => {
        wrap.removeEventListener('pointermove', move); wrap.removeEventListener('pointerup', up); wrap.removeEventListener('pointercancel', up);
        if (!dragging && engine) { engine.seek(t0); paintPlayhead(); }
      };
      wrap.addEventListener('pointermove', move); wrap.addEventListener('pointerup', up); wrap.addEventListener('pointercancel', up);
    });

    // ---- numeric fields
    function commit(input, which) {
      const t = parseTime(input.value);
      if (Number.isNaN(t) || t < 0 || t > dur + 1e-9) { toast(`Enter a time between 0 and ${fmtT(dur)} (like 1:23.5).`, 'error'); fields(); return; }
      if (which === 'start') { if (t > sel.end - MIN_SEL) { toast('Start must be before the end.', 'error'); fields(); return; } setSel(t, sel.end, { from: 'start' }); }
      else { if (t < sel.start + MIN_SEL) { toast('End must be after the start.', 'error'); fields(); return; } setSel(sel.start, Math.min(t, dur), { from: 'end' }); }
      fields();
    }
    for (const [input, which] of [[startInput, 'start'], [endInput, 'end']]) {
      input.addEventListener('change', () => commit(input, which));
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); input.blur(); } });
      input.addEventListener('focus', () => input.select());
      input.addEventListener('blur', fields);
    }
    setStartBtn.addEventListener('click', () => engine && setSel(Math.min(engine.time, sel.end - MIN_SEL), sel.end, { from: 'start' }));
    setEndBtn.addEventListener('click', () => engine && setSel(sel.start, Math.max(engine.time, sel.start + MIN_SEL), { from: 'end' }));
    playBtn.addEventListener('click', togglePlay);
    ctx.on(document, 'keydown', e => {
      if (!buffer || e.code !== 'Space') return;
      const tag = document.activeElement?.tagName;
      if (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(tag) || document.activeElement?.isContentEditable) return;
      e.preventDefault(); togglePlay();
    });

    // ---- load / unload
    let offEngine = null, ro = null;
    function setup(st) {
      buffer = st.buffer; channels = bufferChannels(buffer); dur = buffer.duration;
      peaks = buildPeaks(channels, 256);
      engine = st.engine;
      offEngine = engine.on(onEngine);
      sel.start = 0; sel.end = dur; view.start = 0; view.dur = dur;
      errorSlot.replaceChildren(); result.clear();
      editor.hidden = false;
      playLabel();
      requestAnimationFrame(() => { draw(); refresh(); });
    }
    function teardown() {
      cancelAnimationFrame(raf); raf = 0;
      offEngine?.(); offEngine = null;
      buffer = channels = peaks = engine = null;
      editor.hidden = true;
      result.clear(); errorSlot.replaceChildren();
    }
    ro = new ResizeObserver(() => { if (buffer) { draw(); layout(); } });
    ro.observe(wrap);
    ctx.on(document, 'themechange', () => draw());
    ctx.onCleanup(() => { ro.disconnect(); teardown(); });

    // ---- cut
    function fade(arr, from, to, n, up) {
      n = Math.min(n, to - from);
      for (let i = 0; i < n; i++) { const g = up ? i / n : 1 - i / n; arr[up ? from + i : to - 1 - i] *= g; }
    }
    async function cut() {
      if (!buffer) return;
      errorSlot.replaceChildren(); result.clear();
      const sr = buffer.sampleRate, len = buffer.length;
      const s = Math.round(sel.start * sr), e = Math.min(len, Math.round(sel.end * sr));
      let out;
      if (mode === 'keep') out = channels.map(c => c.slice(s, e));
      else {
        if (s <= 0 && e >= len) { errorSlot.replaceChildren(notice('error', 'Removing the whole file would leave nothing. Select a smaller part.')); return; }
        const j = Math.min(Math.round(sr * 0.006), s, len - e);          // 6 ms de-click at the join
        out = channels.map(c => {
          const r = new Float32Array(s + (len - e));
          r.set(c.subarray(0, s)); r.set(c.subarray(e), s);
          if (j > 0 && s > 0 && e < len) { fade(r, s - j, s, j, false); fade(r, s, s + j, j, true); }
          return r;
        });
      }
      if (!out[0].length) { errorSlot.replaceChildren(notice('error', 'The selection is empty.')); return; }
      const n = out[0].length;
      const fi = Math.round(fadeIn.value * sr), fo = Math.round(fadeOut.value * sr);
      for (const c of out) { if (fi) fade(c, 0, n, fi, true); if (fo) fade(c, 0, n, fo, false); }
      cutBtn.disabled = true;
      try {
        await result.show({ channels: out, sampleRate: sr, name: `${baseName(loader.state.file.name)} (${mode === 'keep' ? 'cut' : 'trimmed'})` });
      } catch (err) { errorSlot.replaceChildren(notice('error', err.message || 'Could not prepare the result.')); }
      finally { cutBtn.disabled = false; }
    }
    cutBtn.addEventListener('click', cut);

    // ---- assemble
    editor.append(
      h('div', { class: 'card-head' }, h('h2', null, 'Select the part to cut'), zoomLabel),
      wrap, scrollBar,
      h('div', { class: 'cut-toolbar' },
        h('div', { class: 'grp' }, playBtn, setStartBtn, setEndBtn),
        h('div', { class: 'grp' }, zoomOut, zoomIn, zoomFit)),
      h('div', { class: 'cut-times' },
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Start'), startInput),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'End'), endInput),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Length'), lenOut)),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'What to do with the selection'), modeSeg.el, resultLen),
      h('div', { class: 'sliders' }, fadeIn.el, fadeOut.el),
      h('div', { class: 'tool-actions' }, cutBtn), errorSlot);

    ctx.root.append(workspace({ title: 'Audio Cutter', subtitle: 'Trim a clip or remove a section. Drag on the waveform to select, then preview before you cut.',
      main: [h('section', { class: 'card stack' }, loader.el), editor, result.el] }));
  },
};
