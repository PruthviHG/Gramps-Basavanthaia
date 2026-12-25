// Audio to sound-spectrum video: animated visualizer + your audio, saved as a .webm (VP9 + Opus).
import { h, icon, toast, fmtTime, isAbort, abortError, nextFrame } from '../dom.js';
import { workspace, segmented, selectBox, progress, notice, toggle, miniRange, colorField, tabs, imagePicker } from '../ui.js';
import { bufferChannels, mixToMono, baseName } from '../audio.js';
import { hasWebCodecs, NEEDS_CHROME, createVideoEncoder, encodeOpus, waitForQueue } from '../codecs.js';
import { WebMWriter } from '../webm.js';
import { SpectrumRenderer, PALETTES, STYLES, FONTS, DEFAULTS } from '../spectrum-render.js';
import { singleFileLoader } from './_common.js';
import { videoResult } from './_video.js';

const SIZES = [
  { id: '1280x720', label: 'Landscape 1280×720 (HD)', w: 1280, h: 720 },
  { id: '1920x1080', label: 'Landscape 1920×1080 (Full HD)', w: 1920, h: 1080 },
  { id: '720x1280', label: 'Vertical 720×1280 (Shorts / Reels)', w: 720, h: 1280 },
  { id: '1080x1920', label: 'Vertical 1080×1920', w: 1080, h: 1920 },
  { id: '1080x1080', label: 'Square 1080×1080', w: 1080, h: 1080 },
  { id: '2560x1440', label: 'Landscape 2560×1440 (2K)', w: 2560, h: 1440 },
  { id: '3840x2160', label: 'Landscape 3840×2160 (4K)', w: 3840, h: 2160 },
  { id: '2160x3840', label: 'Vertical 2160×3840 (4K)', w: 2160, h: 3840 },
];
const BPP = { standard: 0.16, high: 0.28, ultra: 0.45, max: 0.7, small: 0.07 };
const MAX_SECONDS = 30 * 60;

export default {
  mount(ctx) {
    let renderer = null, rafId = 0, busy = false, ac = null;
    const cfg = { ...DEFAULTS, colors: [...DEFAULTS.colors], bg: [...DEFAULTS.bg] };
    const SKIP = new Set(['bgImage', 'logo', 'title', 'subtitle']);
    try { const saved = JSON.parse(localStorage.getItem('osr-spectrum') || 'null'); if (saved) for (const k of Object.keys(DEFAULTS)) if (!SKIP.has(k) && saved[k] != null) cfg[k] = saved[k]; } catch { /* ignore */ }
    let saveT = 0;
    const persist = () => { clearTimeout(saveT); saveT = setTimeout(() => { try { const o = {}; for (const k of Object.keys(DEFAULTS)) if (!SKIP.has(k)) o[k] = cfg[k]; localStorage.setItem('osr-spectrum', JSON.stringify(o)); } catch { /* storage unavailable */ } }, 500); };
    const errorSlot = h('div'), prog = progress();
    const result = videoResult(ctx, { title: 'Spectrum video' });
    const studio = h('div', { class: 'stack', hidden: true });
    const canvas = h('canvas', { class: 'spectrum-canvas', width: 640, height: 360, 'aria-label': 'Live preview of the visual' });
    const pctx = canvas.getContext('2d');
    const sizeObj = () => SIZES.find(s => s.id === sizeSel.value) || SIZES[0];

    function resizePreview() {
      const s = sizeObj(), pw = s.w >= s.h ? 960 : 540;
      canvas.width = pw; canvas.height = Math.round(pw * s.h / s.w);
      canvas.style.aspectRatio = `${s.w} / ${s.h}`;
    }
    function drawPreview() {
      rafId = 0;
      const st = loader.state;
      if (!renderer || !st.engine) return;
      renderer.draw(pctx, st.engine.time, canvas.width, canvas.height);
      if (st.engine.playing) rafId = requestAnimationFrame(drawPreview);
    }
    const sync = () => { persist(); renderer?.setOptions(cfg); if (!rafId) rafId = requestAnimationFrame(drawPreview); };
    const set = (k, v) => { cfg[k] = v; sync(); };
    const sliders = [];
    const rng = (label, key, min, max, step, fmt) => { const m = miniRange({ label, min, max, step, value: cfg[key], format: fmt, onInput: v => set(key, v) }); sliders.push([key, m]); return m.el; };
    const pct = v => `${Math.round(v * 100)}%`;

    /* ---- style tab */
    const styleBtns = STYLES.map(st => {
      const b = h('button', { type: 'button', class: 'chip', 'aria-pressed': String(st.id === cfg.style), title: st.label });
      b.innerHTML = `<svg viewBox="0 0 26 26" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round">${st.icon}</svg>`;
      b.append(h('span', null, st.label));
      b.addEventListener('click', () => { cfg.style = st.id; styleBtns.forEach((x, i) => x.setAttribute('aria-pressed', String(STYLES[i].id === st.id))); sync(); });
      return b;
    });
    const reflect = toggle({ label: 'Reflection under the bars', checked: cfg.reflect, onChange: v => set('reflect', v) });
    const symmetry = toggle({ label: 'Mirror left and right', checked: cfg.symmetry, onChange: v => set('symmetry', v) });
    const styleTab = h('div', { class: 'stack' },
      h('div', { class: 'chip-grid' }, styleBtns),
      h('div', { class: 'form-grid' },
        rng('Bars', 'bars', 16, 160, 1), rng('Bar thickness', 'thickness', 0.15, 1, 0.01, pct),
        rng('Roundness', 'roundness', 0, 1, 0.05, pct), rng('Height', 'height', 0.1, 0.8, 0.01, pct),
        rng('Width', 'width', 0.3, 1, 0.01, pct), rng('Vertical position', 'posY', 0.2, 0.85, 0.01, pct),
        rng('Circle size', 'radius', 0.08, 0.34, 0.005, pct), rng('Line thickness', 'lineWidth', 0.002, 0.03, 0.001, v => v.toFixed(3)),
        rng('Glow', 'glow', 0, 40, 1), rng('Sensitivity', 'sensitivity', 0.5, 2, 0.05, v => v.toFixed(2) + '×'),
        rng('Smoothing', 'smoothing', 0, 0.95, 0.01, pct), rng('Circle spin', 'spin', -2, 2, 0.1, v => v.toFixed(1)),
        rng('Circle pulse', 'ringPulse', 0, 1.5, 0.05, pct), rng('Block gap', 'blockGap', 0.05, 0.9, 0.01, pct)),
      reflect.el, symmetry.el);

    /* ---- colors tab */
    const cols = [0, 1, 2].map(i => colorField({ label: ['Color 1', 'Color 2', 'Color 3'][i], value: cfg.colors[i] || cfg.colors[cfg.colors.length - 1], onInput: v => { colorState[i] = v; applyColors(); } }));
    const colorState = [...cfg.colors];
    const countSeg = segmented({ label: 'Number of colors', options: [{ value: '1', label: 'Solid' }, { value: '2', label: '2 colors' }, { value: '3', label: '3 colors' }], value: String(cfg.colors.length), onChange: () => applyColors() });
    function applyColors() { const n = parseInt(countSeg.value, 10); cfg.colors = colorState.slice(0, n); cols.forEach((c, i) => { c.el.hidden = i >= n; }); sync(); }
    const palBtns = Object.entries(PALETTES).map(([id, p]) => {
      const b = h('button', { type: 'button', class: 'chip', 'aria-pressed': 'false', title: p.label },
        h('span', { class: 'swatch', style: { background: `linear-gradient(135deg, ${p.bg[0]}, ${p.bg[1]})`, position: 'relative' } },
          h('span', { style: { position: 'absolute', inset: '8px 6px', borderRadius: '4px', background: p.colors.length > 1 ? `linear-gradient(90deg, ${p.colors.join(',')})` : p.colors[0] } })),
        h('span', null, p.label));
      b.addEventListener('click', () => {
        palBtns.forEach(x => x.setAttribute('aria-pressed', 'false')); b.setAttribute('aria-pressed', 'true');
        p.colors.forEach((c, i) => { colorState[i] = c; cols[i].set(c); });
        for (let i = p.colors.length; i < 3; i++) { colorState[i] = p.colors[p.colors.length - 1]; cols[i].set(colorState[i]); }
        countSeg.set(String(p.colors.length));
        cfg.bg = [...p.bg]; bgCols[0].set(p.bg[0]); bgCols[1].set(p.bg[1]);
        cfg.textColor = p.text; textCol.set(p.text);
        applyColors();
      });
      return b;
    });
    palBtns[0].setAttribute('aria-pressed', 'true');
    const colorsTab = h('div', { class: 'stack' }, h('div', { class: 'field-label' }, 'Presets'), h('div', { class: 'chip-grid' }, palBtns),
      countSeg.el, h('div', { class: 'color-grid' }, cols.map(c => c.el)));

    /* ---- background tab */
    const bgCols = [colorField({ label: 'Top', value: cfg.bg[0], onInput: v => { cfg.bg[0] = v; sync(); } }), colorField({ label: 'Bottom', value: cfg.bg[1], onInput: v => { cfg.bg[1] = v; sync(); } })];
    const bgImgRow = h('div', { class: 'stack', hidden: true });
    const bgPick = imagePicker({ label: 'Choose image', onImage: b => { cfg.bgImage = b; sync(); } });
    const bgSeg = segmented({ label: 'Background', options: [{ value: 'gradient', label: 'Gradient' }, { value: 'solid', label: 'Solid' }, { value: 'image', label: 'Image' }], value: cfg.bgType, onChange: v => { cfg.bgType = v; bgImgRow.hidden = v !== 'image'; bgCols[1].el.hidden = v !== 'gradient'; sync(); } });
    bgImgRow.append(bgPick.el, rng('Darken', 'bgDim', 0, 0.9, 0.01, pct), rng('Blur', 'bgBlur', 0, 40, 1), rng('Zoom on the beat', 'beatZoom', 0, 1, 0.05, pct));
    const bgTab = h('div', { class: 'stack' }, bgSeg.el, h('div', { class: 'color-grid' }, bgCols.map(c => c.el)), bgImgRow);

    /* ---- text & logo tab */
    const titleIn = h('input', { type: 'text', class: 'text-input wide-input', maxlength: '120', placeholder: 'Title', 'aria-label': 'Title' });
    const subIn = h('input', { type: 'text', class: 'text-input wide-input', maxlength: '160', placeholder: 'Subtitle (artist, episode …)', 'aria-label': 'Subtitle' });
    titleIn.addEventListener('input', () => set('title', titleIn.value.trim())); subIn.addEventListener('input', () => set('subtitle', subIn.value.trim()));
    const fontSel = selectBox({ label: 'Font', options: Object.entries(FONTS).map(([value, f]) => ({ value, label: f.label })), value: cfg.font, onChange: v => set('font', v) });
    const posSel = selectBox({ label: 'Text position', options: [{ value: 'bottom', label: 'Bottom' }, { value: 'center', label: 'Middle' }, { value: 'top', label: 'Top' }], value: cfg.textPos, onChange: v => set('textPos', v) });
    const alignSel = selectBox({ label: 'Alignment', options: [{ value: 'center', label: 'Center' }, { value: 'left', label: 'Left' }, { value: 'right', label: 'Right' }], value: cfg.textAlign, onChange: v => set('textAlign', v) });
    const textCol = colorField({ label: 'Text color', value: cfg.textColor, onInput: v => set('textColor', v) });
    const logoPick = imagePicker({ label: 'Choose logo / photo', onImage: b => { cfg.logo = b; sync(); } });
    const shapeSel = selectBox({ label: 'Logo shape', options: [{ value: 'circle', label: 'Circle' }, { value: 'rounded', label: 'Rounded square' }, { value: 'none', label: 'Original (no crop)' }], value: cfg.logoShape, onChange: v => set('logoShape', v) });
    const logoPulse = toggle({ label: 'Pulse with the bass', checked: cfg.logoPulse, onChange: v => set('logoPulse', v) });
    const textTab = h('div', { class: 'stack' }, titleIn, subIn,
      h('div', { class: 'form-grid' }, fontSel.el, posSel.el, alignSel.el, textCol.el), rng('Text size', 'titleSize', 0.025, 0.12, 0.0025, pct),
      h('div', { class: 'field-label' }, 'Logo or photo'), logoPick.el, h('div', { class: 'form-grid' }, shapeSel.el), rng('Logo size', 'logoSize', 0.1, 0.6, 0.01, pct), logoPulse.el,
      h('div', { class: 'field-hint' }, 'In the circle styles the image sits inside the ring. In other styles it appears above the visual.'));

    /* ---- export tab */
    const sizeSel = selectBox({ label: 'Video size', options: SIZES.map(s => ({ value: s.id, label: s.label })), value: '1920x1080', onChange: () => { resizePreview(); sync(); } });
    const fpsSel = selectBox({ label: 'Frame rate', options: [{ value: '30', label: '30 fps (smooth)' }, { value: '24', label: '24 fps (faster to make)' }, { value: '60', label: '60 fps (silky, slower)' }], value: '30' });
    const qualSel = selectBox({ label: 'Quality', options: [{ value: 'standard', label: 'Standard' }, { value: 'high', label: 'High (bigger file)' }, { value: 'ultra', label: 'Ultra (sharp, large file)' }, { value: 'max', label: 'Maximum (near-lossless, biggest)' }, { value: 'small', label: 'Small file' }], value: 'ultra' });
    const progTg = toggle({ label: 'Show a progress bar', checked: false, onChange: v => set('progress', v) });
    const progCol = colorField({ label: 'Progress color', value: cfg.progressColor, onInput: v => set('progressColor', v) });
    const exportTab = h('div', { class: 'stack' }, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Video size'), sizeSel.el),
      h('div', { class: 'form-grid' }, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Frame rate'), fpsSel.el), h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Quality'), qualSel.el)),
      progTg.el, progCol.el);

    const goBtn = h('button', { type: 'button', class: 'btn primary' }, icon('layers', 16), 'Create video');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const resetBtn = h('button', { type: 'button', class: 'btn' }, icon('reset', 14), 'Reset design');
    resetBtn.addEventListener('click', () => {
      Object.assign(cfg, DEFAULTS, { colors: [...DEFAULTS.colors], bg: [...DEFAULTS.bg], bgImage: cfg.bgImage, logo: cfg.logo });
      for (const [k, m] of sliders) m.set(cfg[k]);
      styleBtns.forEach((x, i) => x.setAttribute('aria-pressed', String(STYLES[i].id === cfg.style)));
      palBtns[0].click(); reflect.set(cfg.reflect); symmetry.set(false); progTg.set(false);
      titleIn.value = subIn.value = ''; bgSeg.set('gradient'); bgImgRow.hidden = true; bgCols[1].el.hidden = false; sync();
    });
    const panel = tabs([{ id: 'style', label: 'Style', el: styleTab }, { id: 'colors', label: 'Colors', el: colorsTab }, { id: 'bg', label: 'Background', el: bgTab }, { id: 'text', label: 'Text & logo', el: textTab }, { id: 'export', label: 'Export', el: exportTab }]);
    const controlCard = h('section', { class: 'card stack', hidden: true },
      h('div', { class: 'card-head' }, h('h2', null, 'Design'), resetBtn), panel.el,
      h('div', { class: 'field-hint' }, 'Press play to watch the preview move with the music. The video is made faster than real time — keep this tab open while it works.'),
      h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot);
    const stageCard = h('section', { class: 'card stage-card', hidden: true }, h('div', { class: 'stage' }, canvas));

    const loader = singleFileLoader(ctx, {
      title: 'Drop an audio file here, or click to choose', hint: 'Music, a voiceover, a podcast … it becomes a video with a moving spectrum', previewLabel: 'Audio',
      onClear: () => { cancelWork(true); renderer = null; controlCard.hidden = stageCard.hidden = true; result.clear(); errorSlot.replaceChildren(); },
      onLoad: st => {
        if (st.buffer.duration > MAX_SECONDS) { errorSlot.replaceChildren(notice('error', `This audio is ${fmtTime(st.buffer.duration)} long. For now the limit is 30 minutes.`)); return; }
        renderer = new SpectrumRenderer(mixToMono(bufferChannels(st.buffer)), st.buffer.sampleRate, cfg);
        controlCard.hidden = stageCard.hidden = false; resizePreview(); applyColors(); sync();
        st.engine.on(() => { if (!rafId) rafId = requestAnimationFrame(drawPreview); });
      },
    });

    function setBusy(b) {
      busy = b; goBtn.hidden = b; cancelBtn.hidden = !b; resetBtn.disabled = b;
      for (const c of [sizeSel, fpsSel, qualSel]) c.setDisabled(b);
    }
    function cancelWork(silent) { ac?.abort(); ac = null; prog.hide(); if (busy) setBusy(false); if (!silent) toast('Cancelled.'); }

    async function render() {
      const st = loader.state;
      if (!st.buffer || busy) return;
      if (!hasWebCodecs()) { errorSlot.replaceChildren(notice('error', NEEDS_CHROME)); return; }
      errorSlot.replaceChildren(); result.clear();
      st.engine?.pause();
      const my = ac = new AbortController(); const signal = my.signal;
      setBusy(true); prog.set(0, 'Preparing the sound…');
      let encoder = null, encErr = null;
      try {
        try { await Promise.all([document.fonts.load('600 40px "Source Serif 4"'), document.fonts.load('600 40px Inter')]); } catch { /* fall back to system fonts */ }
        const { w, h: hh } = sizeObj();
        const fps = parseInt(fpsSel.value, 10);
        const dur = st.buffer.duration;
        const total = Math.max(1, Math.ceil(dur * fps));
        const chs = bufferChannels(st.buffer);
        const audio = await encodeOpus(chs, st.buffer.sampleRate, { bitrate: 256000, signal, onProgress: f => prog.set(f * 0.04, 'Preparing the sound…') });
        let mux = null;
        const made = await createVideoEncoder({ width: w, height: hh, bitrate: w * hh * fps * BPP[qualSel.value], fps, onChunk: c => mux?.addVideo(c), onError: e => { encErr = e; } });
        encoder = made.enc;
        mux = new WebMWriter({ video: { width: w, height: hh, codec: made.codecId }, audio: { channels: audio.channels, sampleRate: 48000 } });
        audio.packets.forEach(p => mux.addAudioPacket(p));

        const r = new SpectrumRenderer(mixToMono(chs), st.buffer.sampleRate, { ...cfg, colors: [...cfg.colors], bg: [...cfg.bg] });
        const cv = new OffscreenCanvas(w, hh);
        const x = cv.getContext('2d', { alpha: false });
        x.imageSmoothingQuality = 'high';
        const t0 = performance.now();
        for (let i = 0; i < total; i++) {
          if (signal.aborted) throw abortError();
          if (encErr) throw encErr;
          r.draw(x, i / fps, w, hh);
          const frame = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
          encoder.encode(frame, { keyFrame: i % (fps * 2) === 0 });
          frame.close();
          await waitForQueue(encoder, 6);
          if (i % 8 === 0) {
            const f = i / total, el = (performance.now() - t0) / 1000;
            prog.set(0.04 + f * 0.94, `Creating video… ${Math.round(f * 100)}%${f > 0.03 ? ` · about ${fmtTime(Math.max(0, el / f - el))} left` : ''}`);
            await nextFrame();
          }
        }
        prog.set(0.98, 'Finishing…');
        await encoder.flush(); encoder.close(); encoder = null;
        if (encErr) throw encErr;
        const blob = mux.finish();
        if (!ctx.alive || signal.aborted) return;
        prog.hide(); setBusy(false); ac = null;
        result.show({ blob, name: `${baseName(st.file.name)}-spectrum`, duration: dur, note: `Took ${fmtTime((performance.now() - t0) / 1000)}. Saved as WebM (VP9 + Opus) — accepted by YouTube and most editors.` });
      } catch (e) {
        try { encoder?.close(); } catch { /* already closed */ }
        if (isAbort(e) || signal.aborted) { if (busy) { prog.hide(); setBusy(false); } return; }
        prog.hide(); setBusy(false); ac = null;
        errorSlot.replaceChildren(notice('error', e.message || 'Could not create the video.'));
      }
    }

    goBtn.addEventListener('click', render);
    cancelBtn.addEventListener('click', () => cancelWork(false));
    ctx.onCleanup(() => { cancelWork(true); if (rafId) cancelAnimationFrame(rafId); renderer = null; });
    bgCols[1].el.hidden = false;

    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: 'Spectrum Video', subtitle: 'Turn audio into a video with a moving sound spectrum. Private — it all happens in your browser.',
      main: [h('section', { class: 'card stack' }, loader.el), stageCard, result.el], side: [controlCard] }));
  },
};
