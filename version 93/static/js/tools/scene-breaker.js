// Scene Breaker: transcribe speech, then group it into meaningful scenes with timestamps.
import { h, icon, toast, fmtTime, fmtBytes } from '../dom.js';
import { workspace, segmented, selectBox, progress, notice, dropzone, fileChip } from '../ui.js';
import { decodeFile, mixToMono, downloadBlob, baseName, MAX_DECODE_BYTES } from '../audio.js';
import { MediaEngine, createPlayer } from '../player.js';
import { MODELS } from './transcriber.js';
import { buildUnits, segment, estimateWords } from '../scenes.js';

const pad = (n, l = 2) => String(n).padStart(l, '0');
const clock = t => { t = Math.max(0, Math.floor(t + 0.001)); const h_ = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, sec = t % 60; return h_ ? `${h_}:${pad(m)}:${pad(sec)}` : `${m}:${pad(sec)}`; };
const stamp = (t, sep) => { const ms = Math.round(Math.max(0, t) * 1000); return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`; };

export default {
  mount(ctx) {
    let file = null, url = null, engine = null, player = null, offEngine = null;
    let worker = null, runId = 0, busy = false, words = [], estimated = false, scenes = [];
    let raf = 0, lastActive = -1;
    let planToken = 0;
    const meta = { model: MODELS[2].value, pace: 'balanced', engine: 'builtin' };

    const errorSlot = h('div'), prog = progress();
    const playerSlot = h('div', { class: 'preview-row' }), loaderSlot = h('div', { class: 'loader' });
    const modelSel = selectBox({ label: 'Model', options: MODELS.map(m => ({ value: m.value, label: m.label })), value: meta.model, onChange: v => { meta.model = v; } });
    const paceSeg = segmented({ label: 'Scene length', options: [{ value: 'fast', label: 'Short scenes' }, { value: 'balanced', label: 'Balanced' }, { value: 'calm', label: 'Long scenes' }], value: 'balanced', onChange: v => { meta.pace = v; if (words.length) build(); } });
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('mic', 16), 'Break into scenes');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const scriptBox = h('textarea', { class: 'text-input', rows: '6', placeholder: 'Or paste a script here — timestamps will be estimated from reading speed.', 'aria-label': 'Script text' });
    const scriptBtn = h('button', { type: 'button', class: 'btn' }, 'Use this script');
    const stats = h('div', { class: 'tr-stats', role: 'status' });
    const timeline = h('div', { class: 'scene-timeline', role: 'group', 'aria-label': 'Scene timeline' });
    const list = h('div', { class: 'scene-list', role: 'list' });
    const estNote = h('div', { class: 'field-hint keep', hidden: true }, 'Timestamps are estimated from reading speed. Add the audio for exact times.');
    const resultsCard = h('section', { class: 'card stack', hidden: true });

    /* ---------- file handling */
    const zone = dropzone({ title: 'Drop a voiceover or video here, or click to choose', hint: 'It never leaves your computer.', onFiles: fs => loadFile(fs[0]) });
    function releaseFile() {
      cancelAnimationFrame(raf); raf = 0; offEngine?.(); offEngine = null;
      player?.destroy(); engine?.destroy();
      if (url) URL.revokeObjectURL(url);
      file = url = engine = player = null;
    }
    function resetResults() { words = []; scenes = []; estimated = false; resultsCard.hidden = true; errorSlot.replaceChildren(); list.replaceChildren(); timeline.replaceChildren(); playerSlot.replaceChildren(); }
    function loadFile(f) {
      stopWork(true); releaseFile(); resetResults();
      if (f.size > MAX_DECODE_BYTES) { loaderSlot.replaceChildren(zone, notice('error', `That file is ${fmtBytes(f.size)} — too large for the browser. Try a shorter recording.`)); goBtn.disabled = true; return; }
      file = f; url = URL.createObjectURL(f);
      engine = new MediaEngine(url); player = createPlayer(engine, { label: 'Audio player' });
      const metaEl = h('div', { class: 'file-meta' }, fmtBytes(f.size));
      const chip = fileChip({ name: f.name, meta: '', onRemove: clearFile, removeLabel: 'Remove this file' });
      chip.querySelector('.file-info').append(metaEl);
      loaderSlot.replaceChildren(chip); playerSlot.replaceChildren(player.el);
      offEngine = engine.on(() => { if (engine) metaEl.textContent = `${engine.duration ? fmtTime(engine.duration) + ' · ' : ''}${fmtBytes(f.size)}`; startLoop(); });
      goBtn.disabled = false;
    }
    function clearFile() { stopWork(true); releaseFile(); resetResults(); loaderSlot.replaceChildren(zone); goBtn.disabled = true; }

    /* ---------- transcription */
    function setBusy(b) { busy = b; goBtn.hidden = b; cancelBtn.hidden = !b; goBtn.disabled = b || !file; modelSel.setDisabled(b); scriptBtn.disabled = b; }
    function stopWork(silent) { runId++; if (worker) { worker.terminate(); worker = null; } prog.hide(); if (busy) setBusy(false); if (!silent) toast('Cancelled.'); }

    async function transcribe() {
      if (!file || busy) return;
      errorSlot.replaceChildren(); words = []; scenes = []; estimated = false; resultsCard.hidden = true;
      const my = ++runId; setBusy(true); prog.set(null, 'Preparing audio…');
      let audio;
      try {
        const buf = await decodeFile(file, 16000);
        if (my !== runId || !ctx.alive) return;
        const chs = [buf.getChannelData(0)]; if (buf.numberOfChannels > 1) chs.push(buf.getChannelData(1));
        audio = new Float32Array(mixToMono(chs));
        if (!audio.length) throw new Error('This file contains no audio.');
      } catch (e) { if (my !== runId) return; prog.hide(); setBusy(false); errorSlot.replaceChildren(notice('error', e.message || 'Could not read this file.')); return; }
      let w;
      try { w = new Worker(new URL('../workers/asr.worker.js', import.meta.url), { type: 'module' }); }
      catch { prog.hide(); setBusy(false); errorSlot.replaceChildren(notice('error', 'Your browser could not start a background worker.')); return; }
      worker = w;
      const files = new Map(); let phase = 'model';
      const end = () => { w.terminate(); if (worker === w) worker = null; prog.hide(); setBusy(false); };
      w.onmessage = ev => {
        if (my !== runId) return;
        const m = ev.data;
        if (m.type === 'status') prog.set(null, m.text);
        else if (m.type === 'download' && phase === 'model') {
          files.set(m.file, { loaded: m.loaded || 0, total: m.total || 0 });
          let l = 0, t = 0; for (const f of files.values()) { l += f.loaded; t += f.total; }
          prog.set(t > 0 ? Math.min(1, l / t) : null, t > 0 ? `Downloading the speech model (first time only)… ${fmtBytes(l)} of ${fmtBytes(t)}` : 'Loading the speech model…');
        } else if (m.type === 'loaded') { phase = 'run'; prog.set(0, 'Listening…'); }
        else if (m.type === 'words') { words.push(...m.words); prog.set(m.done / m.total, `Listening… part ${m.done} of ${m.total}`); }
        else if (m.type === 'done') {
          end();
          words.sort((a, b) => a.s - b.s);
          for (let i = 0; i < words.length - 1; i++) if (words[i].e > words[i + 1].s) words[i].e = words[i + 1].s;
          if (!words.length) { errorSlot.replaceChildren(notice('error', 'No speech was found in this recording.')); return; }
          build(); toast('Scenes ready.');
        } else if (m.type === 'error') { end(); errorSlot.replaceChildren(notice('error', m.message)); }
      };
      w.onerror = ev => { if (my !== runId) return; end(); errorSlot.replaceChildren(notice('error', `The speech engine stopped unexpectedly${ev.message ? `: ${ev.message}` : '.'}`)); };
      w.postMessage({ type: 'run', model: meta.model, language: 'auto', device: navigator.gpu ? 'webgpu' : 'wasm', audio }, [audio.buffer]);
    }

    function useScript() {
      const text = scriptBox.value.trim();
      if (!text) { toast('Paste some text first.', 'error'); return; }
      stopWork(true); errorSlot.replaceChildren();
      words = estimateWords(text); estimated = true; build();
    }

    /* ---------- scenes */
    function build() {
      const units = buildUnits(words);
      planToken++;
      scenes = segment(units, meta.pace);
      render(units);
    }
    function render(units) {
      resultsCard.hidden = false; estNote.hidden = !estimated;
      scenes.forEach((sc, i) => { sc.ds = Math.floor(sc.s + 0.001); sc.de = i < scenes.length - 1 ? Math.floor(scenes[i + 1].s + 0.001) : Math.ceil(sc.e); });
      const total = scenes.length ? scenes[scenes.length - 1].e : 0;
      stats.textContent = `${scenes.length} scenes · ${clock(Math.ceil(total))}`;
      timeline.replaceChildren(...scenes.map((sc, i) => {
        const b = h('button', { type: 'button', class: 'st-seg', style: { flexGrow: String(Math.max(0.2, sc.e - sc.s)) }, title: clock(sc.ds), 'aria-label': `Go to ${clock(sc.ds)}` });
        b.addEventListener('click', () => go(i)); return b;
      }));
      const frag = document.createDocumentFragment();
      scenes.forEach((sc, i) => {
        const ts = h('button', { type: 'button', class: 'scene-ts', title: 'Play from here', 'aria-label': `Play from ${clock(sc.ds)}` }, `${clock(sc.ds)} – ${clock(sc.de)}`);
        ts.addEventListener('click', () => go(i, true));
        frag.append(h('article', { class: 'scene-card', role: 'listitem', dataset: { i: String(i) } }, ts, h('p', { class: 'scene-text' }, sc.text)));
      });
      list.replaceChildren(frag); lastActive = -1; highlight(true);
    }
    function go(i, play) { if (!engine) return; engine.seek(scenes[i].s); if (play) engine.play(); }
    function activeIndex(t) { let a = -1; for (let i = 0; i < scenes.length; i++) if (scenes[i].s <= t + 0.03) a = i; else break; return a; }
    function highlight(force) {
      if (!engine || !scenes.length) return;
      const idx = activeIndex(engine.time);
      if (idx === lastActive && !force) return;
      list.querySelector('.scene-card.active')?.classList.remove('active');
      timeline.querySelector('.st-seg.active')?.classList.remove('active');
      lastActive = idx; if (idx < 0) return;
      list.children[idx]?.classList.add('active'); timeline.children[idx]?.classList.add('active');
    }
    function startLoop() { if (raf || !engine) return; const tick = () => { raf = 0; highlight(false); if (engine?.playing) raf = requestAnimationFrame(tick); }; raf = requestAnimationFrame(tick); }

    /* ---------- export */
    const plain = () => scenes.map(sc => `${clock(sc.ds)}\n${sc.text}`).join('\n\n');
    async function copy() {
      try { await navigator.clipboard.writeText(plain()); toast('Copied to the clipboard.'); }
      catch { const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } }); ta.value = plain(); document.body.append(ta); ta.select(); try { document.execCommand('copy'); toast('Copied to the clipboard.'); } catch { toast('Could not copy.', 'error'); } ta.remove(); }
    }
    function save(kind) {
      if (!scenes.length) return;
      const base = baseName(file?.name || 'scenes'); let body, type = 'text/plain';
      if (kind === 'txt') body = plain() + '\n';
      else if (kind === 'srt') body = scenes.map((sc, i) => `${i + 1}\n${stamp(sc.ds, ',')} --> ${stamp(sc.de, ',')}\n${sc.text}\n`).join('\n');
      else if (kind === 'csv') { body = `start,end,text\n${scenes.map(sc => `${clock(sc.ds)},${clock(sc.de)},"${sc.text.replace(/"/g, '""')}"`).join('\n')}\n`; type = 'text/csv'; }
      else { body = JSON.stringify({ file: file?.name || null, estimatedTimings: estimated, scenes: scenes.map(sc => ({ start: clock(sc.ds), end: clock(sc.de), startSeconds: sc.ds, endSeconds: sc.de, text: sc.text, words: words.slice(sc.from, sc.to).map(w => ({ start: +w.s.toFixed(3), end: +w.e.toFixed(3), text: w.t })) })) }, null, 2); type = 'application/json'; }
      downloadBlob(new Blob([body], { type: `${type};charset=utf-8` }), `${base}-scenes.${kind}`);
    }
    const exportBtns = [['Copy', copy, 'copy'], ['TXT', () => save('txt')], ['SRT', () => save('srt')], ['CSV', () => save('csv')], ['JSON', () => save('json')]].map(([label, fn, ic]) => {
      const b = h('button', { type: 'button', class: 'btn small' }, icon(ic || 'download', 14), label); b.addEventListener('click', fn); return b;
    });

    /* ---------- assemble */
    goBtn.addEventListener('click', transcribe);
    cancelBtn.addEventListener('click', () => stopWork(false));
    scriptBtn.addEventListener('click', useScript);
    ctx.onCleanup(() => { stopWork(true); releaseFile(); });
    loaderSlot.append(zone);

    resultsCard.append(
      h('div', { class: 'card-head' }, h('h2', null, 'Scenes'), stats),
      h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Scene length'), paceSeg.el),
      timeline, estNote, list,
      h('div', { class: 'export-row' }, exportBtns));

    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: 'Scene Breaker', subtitle: 'Turn a voiceover into meaningful scenes, each with its own start and end time. Private — runs in your browser.',
      main: [
      h('section', { class: 'card stack' }, loaderSlot, playerSlot,
        h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot),
      resultsCard],
      side: [h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'No audio yet?')), scriptBox, h('div', { class: 'tool-actions' }, scriptBtn))] }));
  },
};
