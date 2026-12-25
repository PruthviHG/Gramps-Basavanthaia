// Background Music: music that suits the script and the voice, and a smart level that sits under the words
// and rises in the pauses. Voice + music are mixed in the browser; the music is made on this computer.
import { h, icon, toast, fmtTime, isAbort } from '../dom.js';
import { workspace, slider, segmented, selectBox, toggle, progress, notice, dropzone, fileChip, field, ResultCard } from '../ui.js';
import { bufferChannels, decodeFile, decodeArrayBuffer, baseName, mixToMono } from '../audio.js';
import { singleFileLoader } from './_common.js';
import { frameDb, detectSpeech, loudnessSpread, mixVoiceAndMusic } from '../musicmix.js';

const MOODS = [['', 'Automatic — read the script'], ['calm', 'Calm'], ['warm', 'Warm and personal'], ['hope', 'Hopeful'], ['bright', 'Bright and upbeat'], ['awe', 'Wonder and space'],
  ['sad', 'Sad and tender'], ['tense', 'Tense and suspenseful'], ['driven', 'Energetic and driving'], ['tech', 'Modern and focused'], ['epic', 'Grand and cinematic'], ['neutral', 'Neutral']];
const STYLES = [['', 'Automatic'], ['pad', 'Soft pads'], ['warm', 'Warm plucks'], ['uplift', 'Uplifting beat'], ['cinema', 'Cinematic'], ['suspense', 'Suspense drone'], ['tech', 'Light tech pulse'], ['lofi', 'Lo-fi'], ['tender', 'Tender and slow']];

export default {
  mount(ctx) {
    let busy = false, ac = null, timer = 0, mixId = 0, seed = null;
    const st = { music: null, plan: null, own: null, voiceInfo: null, last: null, source: 'made' };

    const result = new ResultCard(ctx, { title: 'Voiceover with music' });
    const errorSlot = h('div'), prog = progress(), planSlot = h('div');
    const graph = h('canvas', { class: 'bm-graph', 'aria-label': 'Voice and music level over time', role: 'img' });
    const graphCard = h('section', { class: 'card', hidden: true }, h('div', { class: 'card-head' }, h('h2', null, 'Music level over time')),
      graph, h('div', { class: 'muted small bm-legend' }, h('span', { class: 'bm-key voice' }), 'Voice', h('span', { class: 'bm-key lvl' }), 'Music level (high in breaks, low under words)'));

    const loader = singleFileLoader(ctx, { title: 'Drop the voiceover here, or click to choose', hint: 'The finished narration, with no music yet',
      onLoad: () => { analyseVoice(); updateButtons(); refreshPlan(); }, onClear: () => { result.clear(); graphCard.hidden = true; st.voiceInfo = null; st.music = null; updateButtons(); } });

    const script = h('textarea', { class: 'text-input', rows: 6, placeholder: 'Paste the script (optional). The music is chosen from its words, punctuation, pace and the way the story builds.', 'aria-label': 'Script' });
    const writeBtn = h('button', { type: 'button', class: 'btn small' }, icon('mic', 14), 'Write the script from the voiceover');
    const mood = selectBox({ label: 'Mood', options: MOODS.map(([value, label]) => ({ value, label })), value: '', onChange: () => { refreshPlan(); markStale(); } });
    const style = selectBox({ label: 'Arrangement', options: STYLES.map(([value, label]) => ({ value, label })), value: '', onChange: () => { refreshPlan(); markStale(); } });
    const createBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('play', 16), 'Create music');
    const againBtn = h('button', { type: 'button', class: 'btn', disabled: true }, icon('sliders', 14), 'Another version');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    const ownHolder = h('div', { hidden: true });
    const drop = dropzone({ title: 'Drop your own music here', hint: 'It is repeated or trimmed to fit, then lowered under the voice', compact: true, onFiles: f => loadOwn(f[0]) });
    ownHolder.append(drop);
    const srcSeg = segmented({ label: 'Music', options: [{ value: 'made', label: 'Made for this voiceover' }, { value: 'own', label: 'My own music' }], value: 'made', onChange: v => {
      st.source = v; ownHolder.hidden = v !== 'own'; madeBox.hidden = v !== 'made'; st.music = v === 'own' ? st.own : null; updateButtons(); if (v === 'own' && st.own) scheduleMix(0); else if (v === 'made') { result.clear(); graphCard.hidden = true; } } });
    const madeBox = h('div', { class: 'stack' }, h('div', { class: 'grid-2' }, field('Mood', mood.el), field('Arrangement', style.el)), h('div', { class: 'actions' }, createBtn, againBtn, stopBtn));

    // ---- mix settings
    const under = slider({ label: 'Music under the voice', min: -40, max: -6, step: 1, decimals: 0, suffix: ' dB', nudge: 1, defaultValue: -20, value: -20, labelStep: 10, majorStep: 10, hint: 'How far below the voice the music sits while someone is talking.', onInput: () => scheduleMix() });
    const brk = slider({ label: 'Music in the breaks', min: -24, max: 0, step: 1, decimals: 0, suffix: ' dB', nudge: 1, defaultValue: -8, value: -8, labelStep: 6, majorStep: 6, hint: 'How loud the music rises when the voice pauses. Set it equal to the one above for a steady level.', onInput: () => scheduleMix() });
    const minBreak = slider({ label: 'Count a pause as a break after', min: 0.25, max: 2.25, step: 0.05, decimals: 2, suffix: ' s', nudge: 0.05, defaultValue: 0.45, value: 0.45, labelStep: 0.5, majorStep: 1, hint: 'Shorter gaps (between words and phrases) are ignored so the music does not pump.', onInput: () => { st.voiceInfo = null; scheduleMix(); } });
    const speed = segmented({ label: 'How quickly the music moves', options: [{ value: 'fast', label: 'Quick' }, { value: 'normal', label: 'Natural' }, { value: 'slow', label: 'Slow' }], value: 'normal', onChange: () => scheduleMix(0) });
    const intro = slider({ label: 'Music before the voice starts', min: 0, max: 10, step: 0.5, decimals: 1, suffix: ' s', nudge: 0.5, defaultValue: 2, value: 2, labelStep: 2, majorStep: 5, onInput: () => scheduleMix() });
    const outro = slider({ label: 'Music after the voice ends', min: 0, max: 15, step: 0.5, decimals: 1, suffix: ' s', nudge: 0.5, defaultValue: 3, value: 3, labelStep: 3, majorStep: 5, onInput: () => scheduleMix() });
    const vgain = slider({ label: 'Voice volume', min: -12, max: 6, step: 0.5, decimals: 1, suffix: ' dB', nudge: 0.5, defaultValue: 0, value: 0, labelStep: 6, majorStep: 6, formatTick: v => (v > 0 ? `+${v}` : String(v)), onInput: () => scheduleMix() });
    const clear = toggle({ label: 'Keep speech clear (dip the music where consonants live)', checked: true, onChange: () => scheduleMix(0) });

    function markStale() { if (st.music && st.source === 'made') toast('Press “Create music” to apply this choice.'); }
    function updateButtons() {
      const v = !!loader.state.buffer;
      createBtn.disabled = busy || !v; againBtn.disabled = busy || !v || !st.music || st.source !== 'made';
      writeBtn.disabled = busy || !v;
    }

    // ---- voice analysis (speech vs break map) and script analysis
    function analyseVoice() {
      const { buffer } = loader.state; if (!buffer) return null;
      const mono = mixToMono(bufferChannels(buffer)), mb = minBreak.value;
      if (!st.voiceInfo || st.voiceInfo.minBreak !== mb) {
        const db = frameDb(mono, buffer.sampleRate), d = detectSpeech(db, { minBreak: mb });
        st.voiceInfo = { db, ...d, minBreak: mb, spread: loudnessSpread(db, d.mask) };
      }
      return st.voiceInfo;
    }
    let planTimer = 0, planId = 0;
    function refreshPlan() {
      clearTimeout(planTimer);
      planTimer = setTimeout(async () => {
        const my = ++planId, { buffer } = loader.state;
        const vi = buffer ? analyseVoice() : null;
        try {
          const r = await fetch('/music/analyse', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ctx.signal,
            body: JSON.stringify({ text: script.value, duration: buffer?.duration, voiced_ratio: vi?.voicedRatio, loud_var: vi?.spread, mood: mood.value, style: style.value }) });
          const plan = await r.json();
          if (my !== planId || !ctx.alive) return;
          if (!r.ok) return planSlot.replaceChildren(notice('error', plan.error || 'Could not read the script.'));
          paintPlan(plan, false);
        } catch (e) { if (!isAbort(e) && ctx.alive) planSlot.replaceChildren(); }
      }, 450);
    }
    script.addEventListener('input', () => { refreshPlan(); });
    function paintPlan(plan, made) {
      st.plan = plan;
      const chip = t => h('span', { class: 'yt-chip ok' }, t);
      planSlot.replaceChildren(h('section', { class: 'card stack' },
        h('div', { class: 'card-head' }, h('h2', null, made ? 'Why this music' : 'What the script suggests')),
        h('div', { class: 'yt-chips', style: { justifyContent: 'flex-start' } }, chip(plan.mood_name), chip(`${plan.mode} · ${plan.bpm} BPM`), chip(plan.style === 'pad' ? 'Soft pads' : (STYLES.find(s => s[0] === plan.style) || [0, plan.style])[1])),
        h('ul', { class: 'bm-why' }, ...plan.reasons.map(r => h('li', null, r)))));
    }

    // ---- creating / loading music
    async function loadOwn(file) {
      try {
        const buf = await decodeFile(file);
        if (!ctx.alive) return;
        st.own = { channels: bufferChannels(buf).map(c => c.slice()), sr: buf.sampleRate, name: file.name };
        st.music = st.own;
        ownHolder.replaceChildren(fileChip({ name: file.name, meta: fmtTime(buf.duration), onRemove: () => { st.own = st.music = null; ownHolder.replaceChildren(drop); result.clear(); graphCard.hidden = true; updateButtons(); }, removeLabel: 'Remove this music' }));
        updateButtons(); scheduleMix(0);
      } catch (e) { toast(e.message || 'Could not read that music file.', 'error'); }
    }

    async function create(newSeed) {
      const { buffer } = loader.state; if (!buffer || busy) return;
      busy = true; ac = new AbortController(); createBtn.hidden = againBtn.hidden = true; stopBtn.hidden = false; updateButtons();
      errorSlot.replaceChildren(); prog.set(null, 'Reading the script and composing…');
      if (newSeed || seed === null) seed = Math.floor(Math.random() * 1e9);
      const vi = analyseVoice();
      try {
        const r = await fetch('/music/generate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
          body: JSON.stringify({ text: script.value, duration: buffer.duration, length: buffer.duration + intro.value + outro.value + 4, voiced_ratio: vi?.voicedRatio, loud_var: vi?.spread, mood: mood.value, style: style.value, seed }) });
        if (!r.ok) { let m = 'Could not make the music.'; try { m = (await r.json()).error || m; } catch { /* keep */ } throw new Error(m); }
        const plan = JSON.parse(atob(r.headers.get('X-Music-Info') || 'e30='));
        prog.set(null, 'Preparing the mix…');
        const buf = await decodeArrayBuffer(await r.arrayBuffer());
        if (!ctx.alive) return;
        st.music = { channels: bufferChannels(buf).map(c => c.slice()), sr: buf.sampleRate, name: 'Made for this voiceover' };
        if (plan.reasons) paintPlan(plan, true);
        scheduleMix(0);
      } catch (e) {
        if (isAbort(e) || ac?.signal.aborted) errorSlot.replaceChildren(notice('info', 'Stopped.'));
        else errorSlot.replaceChildren(notice('error', e.message || 'Could not make the music.'));
      } finally { busy = false; prog.hide(); createBtn.hidden = againBtn.hidden = false; stopBtn.hidden = true; updateButtons(); }
    }

    // ---- mixing
    function scheduleMix(delay = 350) { clearTimeout(timer); timer = setTimeout(doMix, delay); }
    async function doMix() {
      const { buffer, file } = loader.state;
      if (!buffer || !st.music) return;
      const my = ++mixId, vi = analyseVoice();
      await new Promise(r => setTimeout(r, 0));
      if (my !== mixId || !ctx.alive) return;
      const sr = buffer.sampleRate;
      let music = st.music.channels;
      if (st.music.sr !== sr) { toast('That music has a different sample rate; it was resampled.'); }
      try {
        const out = mixVoiceAndMusic({ voice: bufferChannels(buffer), music, sr, intro: intro.value, outro: outro.value, underDb: under.value, breakDb: Math.max(brk.value, under.value),
          speed: speed.value, minBreak: minBreak.value, voiceGainDb: vgain.value, pocket: st.source === 'own' && clear.checked, analysis: vi });
        st.last = out;
        paintGraph(out);
        await result.show({ channels: out.channels, sampleRate: out.sr, name: `${baseName(file.name)} (with music)`, scroll: false });
      } catch (e) { errorSlot.replaceChildren(notice('error', e.message || 'Could not mix.')); }
    }

    function paintGraph(o) {
      graphCard.hidden = false;
      const cv = graph, dpr = window.devicePixelRatio || 1, w = Math.max(300, cv.clientWidth || 600), hgt = 120;
      cv.width = w * dpr; cv.height = hgt * dpr;
      const g = cv.getContext('2d'); g.scale(dpr, dpr); g.clearRect(0, 0, w, hgt);
      const css = getComputedStyle(document.documentElement), accent = css.getPropertyValue('--accent').trim() || '#c96442', muted = css.getPropertyValue('--muted').trim() || '#888';
      const nf = o.mask.length, per = nf / w;
      // breaks shaded
      g.fillStyle = 'rgba(120,120,120,0.10)';
      for (let x = 0; x < w; x++) { const i = Math.floor(x * per); if (!o.mask[i] || !o.mask[Math.min(nf - 1, i + (per | 0))]) g.fillRect(x, 0, 1, hgt); }
      // voice waveform from the mix's own voice section (peaks)
      const ch = o.channels[0], step = o.total / w;
      g.fillStyle = muted; g.globalAlpha = 0.55;
      for (let x = 0; x < w; x++) {
        const a = Math.floor(x * step), b = Math.min(o.total, Math.floor((x + 1) * step));
        if (a < o.voiceStart || a >= o.voiceStart + o.voiceLen) continue;
        let mx = 0; for (let i = a; i < b; i += 8) { const v = Math.abs(ch[i]); if (v > mx) mx = v; }
        const hh = Math.min(hgt / 2, mx * hgt * 0.5); g.fillRect(x, hgt / 2 - hh, 1, hh * 2 || 1);
      }
      g.globalAlpha = 1;
      // music level line (dB offset -> height)
      const hi = Math.max(1, o.breakDb - o.underDb);
      g.strokeStyle = accent; g.lineWidth = 2; g.beginPath();
      for (let x = 0; x < w; x++) { const v = o.curveDb[Math.min(nf - 1, Math.floor(x * per))]; const y = hgt - 8 - (v / hi) * (hgt - 20); x ? g.lineTo(x, y) : g.moveTo(x, y); }
      g.stroke();
    }
    ctx.onCleanup(() => { clearTimeout(timer); clearTimeout(planTimer); mixId++; ac?.abort(); });

    // ---- script from voice (uses the accurate local engine when it is installed)
    writeBtn.addEventListener('click', async () => {
      const { buffer } = loader.state; if (!buffer || busy) return;
      busy = true; ac = new AbortController(); updateButtons(); errorSlot.replaceChildren(); prog.set(null, 'Listening to the voiceover…');
      try {
        const info = await fetch('/asr/info', { signal: ac.signal }).then(r => (r.ok ? r.json() : null)).catch(() => null);
        if (!info?.available) throw new Error('The accurate speech engine is not installed. Paste the script instead, or use the Audio Transcriber tool.');
        const mono = mixToMono(bufferChannels(buffer)), ratio = buffer.sampleRate / 16000, n = Math.floor(mono.length / ratio), pcm = new Int16Array(n);
        for (let i = 0; i < n; i++) { const v = mono[Math.floor(i * ratio)]; pcm[i] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767; }
        const model = (info.models.find(m => m.id === 'accurate') || info.models[0]).id;
        const resp = await fetch(`/asr?model=${encodeURIComponent(model)}&language=auto`, { method: 'POST', body: pcm.buffer, signal: ac.signal, headers: { 'Content-Type': 'application/octet-stream' } });
        if (!resp.ok) throw new Error('The speech engine could not start.');
        const reader = resp.body.getReader(), dec = new TextDecoder(), words = [];
        let buf = '', failed = '';
        for (;;) {
          const { value, done } = await reader.read(); if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl; while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (!line) continue;
            let m; try { m = JSON.parse(line); } catch { continue; }
            if (m.type === 'words') { words.push(...m.words); prog.set(m.frac, `Writing down the speech… ${Math.round(m.frac * 100)}%`); } else if (m.type === 'error') failed = m.message;
          }
        }
        if (failed) throw new Error(failed);
        if (!words.length) throw new Error('No speech was found in this recording.');
        words.sort((a, b) => a.s - b.s);
        let text = '';
        words.forEach((w, i) => { text += (i && words[i].s - words[i - 1].e > 0.7 && /[a-z0-9,]$/i.test(text) ? '. ' : i ? ' ' : '') + String(w.t).trim(); });
        script.value = text.replace(/\s+/g, ' ').trim(); refreshPlan();
      } catch (e) { if (!isAbort(e)) errorSlot.replaceChildren(notice('error', e.message || 'Could not write the script.')); }
      finally { busy = false; prog.hide(); updateButtons(); }
    });
    createBtn.addEventListener('click', () => create(false));
    againBtn.addEventListener('click', () => create(true));
    stopBtn.addEventListener('click', () => ac?.abort());
    ctx.keepAlive(() => busy);

    ctx.root.append(workspace({
      title: 'Background Music',
      subtitle: 'Music that fits what is being said, and a smart level: low under the words, rising in the breaks.',
      main: [
        h('section', { class: 'card stack' }, h('div', { class: 'field-label' }, '1 · Voiceover'), loader.el),
        h('section', { class: 'card stack' }, h('div', { class: 'field-label' }, '2 · Script (optional, makes the music fit better)'), script, h('div', { class: 'actions' }, writeBtn)),
        planSlot,
        h('section', { class: 'card stack' }, h('div', { class: 'field-label' }, '3 · Music'), srcSeg.el, madeBox, ownHolder, prog.el, errorSlot),
        graphCard, result.el,
      ],
      side: [h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Smart volume')), under.el, brk.el, minBreak.el, speed.el),
        h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Timing and levels')), intro.el, outro.el, vgain.el, clear.el)],
    }));
  },
};
