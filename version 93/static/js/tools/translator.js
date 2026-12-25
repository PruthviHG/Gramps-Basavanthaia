// Audio translator: speech → text (Whisper) → translated text (M2M100) → speech in the new language (Fish Audio).
// Speech and translation run on this computer; the voice comes from Fish Audio. You can correct the translation before the voice is made.
import { h, icon, toast, fmtTime, fmtBytes, isAbort, abortError, nextFrame } from '../dom.js';
import { workspace, selectBox, toggle, progress, notice } from '../ui.js';
import { ResultCard } from '../ui.js';
import { decodeFile, mixToMono, downloadBlob, baseName } from '../audio.js';
import { singleFileLoader } from './_common.js';
import { hasWebCodecs, NEEDS_CHROME, createVideoEncoder, encodeOpus, waitForQueue } from '../codecs.js';
import { WebMWriter } from '../webm.js';
import { videoResult } from './_video.js';
import { saveWork, loadWork, workKey } from '../store.js';
import { polishVoice } from '../polish.js';
import { groupSentences, toSrt, MODELS } from './transcriber.js';

// code: M2M100 language code · whisper: Whisper language name · speak: browser speech code
export const LANGS = [
  { code: 'en', label: 'English', whisper: 'english', locale: 'en', speak: 'en-US' },
  { code: 'zh', label: 'Chinese (Mandarin)', whisper: 'chinese', locale: 'cmn', speak: 'zh-CN' },
  { code: 'hi', label: 'Hindi', whisper: 'hindi', locale: 'hi', speak: 'hi-IN' },
  { code: 'es', label: 'Spanish', whisper: 'spanish', locale: 'es', speak: 'es-ES' },
  { code: 'ar', label: 'Arabic (Standard)', whisper: 'arabic', locale: null, speak: 'ar-SA' },
  { code: 'fr', label: 'French', whisper: 'french', locale: 'fr-fr', speak: 'fr-FR' },
  { code: 'bn', label: 'Bengali', whisper: 'bengali', locale: null, speak: 'bn-IN' },
  { code: 'pt', label: 'Portuguese', whisper: 'portuguese', locale: 'pt-br', speak: 'pt-BR' },
  { code: 'id', label: 'Indonesian', whisper: 'indonesian', locale: null, speak: 'id-ID' },
  { code: 'ur', label: 'Urdu', whisper: 'urdu', locale: null, speak: 'ur-PK' },
];
const byCode = c => LANGS.find(l => l.code === c);
const TTS_SR = 44100;       // Fish Audio's own rate: nothing is squeezed down

/** Median fundamental frequency (Hz) of the voiced parts of a mono signal; 0 if none found. */
export function estimateF0(x, sr) {
  const frame = Math.round(sr * 0.05), lagMin = Math.round(sr / 400), lagMax = Math.round(sr / 70);
  const total = Math.floor((x.length - frame - lagMax) / frame);
  if (total < 3) return 0;
  const picks = Math.min(total, 500), f0s = [];
  for (let k = 0; k < picks; k++) {
    const start = Math.floor((k * total) / picks) * frame;
    let e = 0; for (let i = 0; i < frame; i++) e += x[start + i] * x[start + i];
    if (Math.sqrt(e / frame) < 0.01) continue;
    let best = 0, bestLag = 0;
    for (let lag = lagMin; lag <= lagMax; lag++) {
      let s = 0, e2 = 0;
      for (let i = 0; i < frame; i++) { s += x[start + i] * x[start + i + lag]; e2 += x[start + i + lag] * x[start + i + lag]; }
      const r = s / Math.sqrt(e * e2 + 1e-9);
      if (r > best) { best = r; bestLag = lag; }
    }
    if (best > 0.6 && bestLag) f0s.push(sr / bestLag);
  }
  if (f0s.length < 5) return 0;
  f0s.sort((a, b) => a - b);
  return f0s[f0s.length >> 1];
}

function wavToFloat(ab, ac) { return ac.decodeAudioData(ab.slice(0)).then(b => b.getChannelData(0).slice()); }

export default {
  mount(ctx) {
    let rows = [];                       // { s, e, src, text }
    let worker = null, runId = 0, busy = false, srcF0 = 0, ac = null;
    let voices = null;
    const errorSlot = h('div'), prog = progress();
    const result = new ResultCard(ctx, { title: 'Translated audio' });

    const srcSel = selectBox({ label: 'Spoken language', options: LANGS.map(l => ({ value: l.code, label: l.label })), value: 'en' });
    const tgtSel = selectBox({ label: 'Translate to', options: LANGS.map(l => ({ value: l.code, label: l.label })), value: 'hi', onChange: () => { syncVoices(); loadVoices().then(fillVoiceList).catch(() => {}); } });
    const modelSel = selectBox({ label: 'Speech model', options: MODELS.map(m => ({ value: m.value, label: m.label })), value: MODELS[2].value });
    const voiceSel = selectBox({ label: 'Voice', options: [{ value: 'auto', label: 'Match the original speaker' }], value: 'auto' });
    const matchTiming = toggle({ label: 'Keep the original timing (speeds up long sentences)', checked: true });
    const polish = toggle({ label: 'Studio polish (even loudness, clean low end, 48 kHz)', checked: true });
    const matchPitch = toggle({ label: 'Match the original speaker\'s pitch', checked: true });
    const voiceNote = h('div', { class: 'field-hint keep' });
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('mic', 16), 'Translate');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const speakBtn = h('button', { type: 'button', class: 'btn primary' }, icon('volume', 16), 'Create translated audio');
    const listenBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('play', 14), 'Listen with this device\'s voice');
    const srtBtn = h('button', { type: 'button', class: 'btn' }, icon('download', 14), 'Subtitles (SRT)');
    const txtBtn = h('button', { type: 'button', class: 'btn' }, icon('copy', 14), 'Copy translation');
    const table = h('div', { class: 'tl-table', role: 'list' });
    const editCard = h('section', { class: 'card stack', hidden: true });
    let dub = null;                                   // { mix, sr } — the finished translated voice
    const vresult = videoResult(ctx, { title: 'Dubbed video' });
    const burn = toggle({ label: 'Burn the translated subtitles into the picture', checked: true });
    const vsize = selectBox({ label: 'Video size', options: [{ value: '480', label: '480p (fastest)' }, { value: '720', label: '720p' }, { value: '1080', label: '1080p' }, { value: '0', label: 'Same size as the original (best)' }], value: '1080' });
    const vgo = h('button', { type: 'button', class: 'btn primary' }, icon('layers', 16), 'Make the dubbed video');
    const vcancel = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const vprog = progress();
    const dubCard = h('section', { class: 'card stack', hidden: true },
      h('div', { class: 'card-head' }, h('h2', null, 'Dubbed video')),
      h('div', { class: 'field-hint' }, 'Puts the translated voice on your original video (the original sound is replaced). Saved as WebM, which YouTube and most editors accept. Needs Chrome or Edge.'),
      h('div', { class: 'form-row' }, burn.el, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Size'), vsize.el)),
      h('div', { class: 'tool-actions' }, vgo, vcancel), vprog.el);

    const loader = singleFileLoader(ctx, {
      title: 'Drop a voiceover or video here, or click to choose', hint: 'Speech in any of the 10 languages', previewLabel: 'Original',
      onClear: () => { stop(true); rows = []; dub = null; editCard.hidden = dubCard.hidden = true; result.clear(); vresult.clear(); errorSlot.replaceChildren(); goBtn.disabled = true; },
      onLoad: async st => {
        goBtn.disabled = false;
        const saved = await loadWork(workKey('translation', st.file));
        if (!saved || loader.state.file !== st.file || busy || rows.length) return;
        const btn = h('button', { type: 'button', class: 'btn small' }, 'Restore it');
        const row = h('div', { class: 'notice info', role: 'status' }, icon('check', 18), h('div', null, `You translated this file before (${byCode(saved.src)?.label} → ${byCode(saved.tgt)?.label}, ${new Date(saved.savedAt).toLocaleString()}), including your corrections.`), btn);
        btn.addEventListener('click', () => { srcSel.set(saved.src); tgtSel.set(saved.tgt); syncVoices(); rows = saved.rows; row.remove(); showEditor(); });
        errorSlot.replaceChildren(row);
      },
    });

    function syncVoices() {
      voiceNote.textContent = 'A voice of the same gender as the speaker is chosen automatically. This is a similar voice, not a clone of the original.';
    }
    async function loadVoices() {
      if (voices) return voices;
      const r = await fetch('/voices', { signal: ctx.signal });
      if (!r.ok) throw new Error('The voice engine is not ready yet. Wait a moment and try again.');
      const j = await r.json();
      voices = Array.isArray(j) ? j : (j.voices || []);
      return voices;
    }
    function fillVoiceList() {
      const el = voiceSel.el;
      el.replaceChildren(h('option', { value: 'auto' }, 'Match the original speaker'), ...(voices || []).map(v => h('option', { value: v.id }, `${v.name} (${v.gender})`)));
    }
    function pickVoice(female) {
      if (voiceSel.value !== 'auto') return voiceSel.value;
      const g = female ? 'Female' : 'Male', list = voices || [];
      return (list.find(v => v.gender === g) || list[0])?.id;
    }

    function setBusy(b) {
      busy = b; goBtn.hidden = b; cancelBtn.hidden = !b;
      for (const c of [srcSel, tgtSel, modelSel, voiceSel]) c.setDisabled(b);
    }
    function stop(silent) {
      runId++; ac?.abort(); ac = null;
      if (worker) { worker.terminate(); worker = null; }
      prog.hide(); if (busy) setBusy(false);
      if (!silent) toast('Cancelled.');
    }

    function runWorker(url, msg, onMsg, my) {
      return new Promise((resolve, reject) => {
        let w;
        try { w = new Worker(new URL(url, import.meta.url), { type: 'module' }); } catch { reject(new Error('Your browser could not start a background worker.')); return; }
        worker = w;
        w.onmessage = ev => {
          if (my !== runId) return;
          const m = ev.data;
          if (m.type === 'error') { w.terminate(); if (worker === w) worker = null; reject(new Error(m.message)); return; }
          if (m.type === 'done') { w.terminate(); if (worker === w) worker = null; resolve(); return; }
          onMsg(m);
        };
        w.onerror = ev => { if (my !== runId) return; w.terminate(); if (worker === w) worker = null; reject(new Error(ev.message || 'The engine stopped unexpectedly.')); };
        w.postMessage(msg, msg.audio ? [msg.audio.buffer] : []);
      });
    }
    function dl() {
      const files = new Map();
      return (m, label) => {
        if (m.type === 'status') prog.set(null, m.text);
        else if (m.type === 'download') {
          files.set(m.file, { l: m.loaded || 0, t: m.total || 0, d: m.status === 'done' });
          let l = 0, t = 0; for (const f of files.values()) { l += f.d && !f.t ? 0 : f.l; t += f.t; }
          prog.set(t ? Math.min(1, l / t) : null, t ? `Downloading the ${label} model (first time only)… ${fmtBytes(l)} of ${fmtBytes(t)}` : `Loading the ${label} model…`);
        }
      };
    }

    async function translate() {
      const st = loader.state;
      if (!st.file || busy) return;
      const src = byCode(srcSel.value), tgt = byCode(tgtSel.value);
      if (src.code === tgt.code) { errorSlot.replaceChildren(notice('error', 'Pick two different languages.')); return; }
      errorSlot.replaceChildren(); result.clear(); vresult.clear(); dubCard.hidden = true; dub = null; editCard.hidden = true; rows = [];
      const my = ++runId; setBusy(true);
      try {
        prog.set(null, 'Preparing audio…');
        const buf = await decodeFile(st.file, 16000);
        if (my !== runId) return;
        const chs = [buf.getChannelData(0)]; if (buf.numberOfChannels > 1) chs.push(buf.getChannelData(1));
        const mono = new Float32Array(mixToMono(chs));
        if (!mono.length) throw new Error('This file contains no audio.');
        srcF0 = estimateF0(mono, 16000);
        // 1) speech → words
        const words = [];
        let onDl = dl();
        const en = /\.en(_|$)/.test(modelSel.value) && src.code === 'en';
        await runWorker('../workers/asr.worker.js', { type: 'run', model: modelSel.value, language: src.whisper, device: 'wasm', audio: mono.slice() }, m => {
          if (m.type === 'words') { words.push(...m.words); prog.set(m.done / m.total, `Listening… part ${m.done} of ${m.total}`); }
          else if (m.type === 'loaded') prog.set(0, 'Listening…');
          else onDl(m, 'speech');
        }, my);
        if (my !== runId) return;
        words.sort((a, b) => a.s - b.s);
        for (let i = 0; i < words.length - 1; i++) if (words[i].e > words[i + 1].s) words[i].e = words[i + 1].s;
        if (!words.length) throw new Error('No speech was found in this recording.');
        const join = src.code === 'zh' ? '' : ' ';
        const segs = groupSentences(words, { pause: 1.2, maxChars: src.code === 'zh' ? 90 : 220 });
        rows = segs.map(r => ({ s: r.s, e: r.e, src: words.slice(r.from, r.to).map(w => w.t).join(join), text: '' }));
        // 2) text → translated text
        onDl = dl();
        await runWorker('../workers/mt.worker.js', { type: 'run', src: src.code, tgt: tgt.code, texts: rows.map(r => r.src) }, m => {
          if (m.type === 'item') { rows[m.i].text = m.text; prog.set(m.done / m.total, `Translating… ${m.done} of ${m.total}`); }
          else if (m.type === 'loaded') prog.set(0, 'Translating…');
          else onDl(m, 'translation');
        }, my);
        if (my !== runId) return;
        prog.hide(); setBusy(false);
        showEditor();
      } catch (e) {
        if (isAbort(e) || my !== runId) return;
        prog.hide(); setBusy(false);
        errorSlot.replaceChildren(notice('error', e.message || 'Something went wrong.'));
      }
    }

    function showEditor() {
      const tgt = byCode(tgtSel.value);
      table.replaceChildren(...rows.map((r, i) => {
        const ta = h('textarea', { class: 'text-input tl-ta', rows: '2', 'aria-label': `Translation ${i + 1}`, dir: ['ar', 'ur'].includes(tgt.code) ? 'rtl' : 'auto' });
        ta.value = r.text;
        ta.addEventListener('input', () => { r.text = ta.value; ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`; });
        return h('div', { class: 'tl-row', role: 'listitem' }, h('div', { class: 'tl-time' }, fmtTime(r.s)), h('div', { class: 'tl-src' }, r.src), ta);
      }));
      editCard.hidden = false;
      const saveNow = () => { const f = loader.state.file; if (f) saveWork(workKey('translation', f), { src: srcSel.value, tgt: tgtSel.value, rows: rows.map(r => ({ s: r.s, e: r.e, src: r.src, text: r.text })) }); };
      saveNow(); table.oninput = () => { clearTimeout(table._t); table._t = setTimeout(saveNow, 800); };
      requestAnimationFrame(() => table.querySelectorAll('textarea').forEach(t => { t.style.height = `${t.scrollHeight}px`; }));
      const hasVoice = true;
      speakBtn.hidden = !hasVoice; listenBtn.hidden = hasVoice || !('speechSynthesis' in window);
      editCard.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }

    async function synth(text, voice, speed, signal) {
      const res = await fetch('/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify({ text, voice, speed, pitch: 0, emotion: 'natural', quality: 'fast' }) });
      if (!res.ok) { let msg = `Voice error ${res.status}`; try { msg = (await res.json()).error || msg; } catch { /* not json */ } throw new Error(msg); }
      return res.arrayBuffer();
    }

    async function makeAudio() {
      if (busy || !rows.length) return;
      errorSlot.replaceChildren(); result.clear();
      const my = ++runId; setBusy(true);
      const a = ac = new AbortController();
      const audioCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: TTS_SR });
      try {
        prog.set(null, 'Preparing the voice…');
        await loadVoices(); fillVoiceList();
        const voice = pickVoice(srcF0 > 0 ? srcF0 > 165 : true);
        if (!voice) throw new Error('No voice is available for this language.');
        const parts = [];      // { start, data }
        let done = 0, ttsF0 = 0;
        const fit = matchTiming.checked;
        const made = new Array(rows.length);
        let next = 0;
        const worker1 = async () => {                       // three lines are spoken at the same time
          while (my === runId) {
            const i = next++; if (i >= rows.length) return;
            const r = rows[i], text = r.text.trim();
            if (!text) { done++; continue; }
            const slot = (rows[i + 1] ? rows[i + 1].s : r.e + 1.5) - r.s;
            let data = await wavToFloat(await synth(text.slice(0, 2400), voice, 1, a.signal), audioCtx);
            let dur = data.length / TTS_SR;
            if (fit && dur > slot * 1.02 && slot > 0.3) {
              const sp = Math.min(1.4, (dur / slot) * 1.03);
              data = await wavToFloat(await synth(text.slice(0, 2400), voice, sp, a.signal), audioCtx);
            }
            made[i] = data; done++;
            prog.set(done / rows.length, `Speaking… ${done} of ${rows.length}`);
          }
        };
        await Promise.all([worker1(), worker1(), worker1()]);
        if (my !== runId) return;
        let cursor = 0;
        for (let i = 0; i < rows.length; i++) {            // place the lines in order, as before
          const data = made[i]; if (!data) continue;
          const r = rows[i], dur = data.length / TTS_SR;
          if (!ttsF0 && data.length > TTS_SR * 1.5) ttsF0 = estimateF0(data, TTS_SR);
          const start = Math.max(fit ? r.s : cursor, cursor);
          parts.push({ start, data, i, end: start + dur });
          cursor = start + dur + 0.08;
          r.ps = start; r.pe = start + dur;
        }
        const total = Math.ceil((parts.at(-1)?.end || 1) * TTS_SR) + TTS_SR / 4;
        let mix = new Float32Array(total);
        for (const p of parts) mix.set(p.data, Math.round(p.start * TTS_SR));
        // pitch toward the original speaker (gentle, at most ±3 semitones)
        if (matchPitch.checked && srcF0 > 0 && ttsF0 > 0) {
          const st = Math.max(-3, Math.min(3, 12 * Math.log2(srcF0 / ttsF0) * 0.8));
          if (Math.abs(st) >= 0.4) {
            prog.set(null, 'Matching the pitch…');
            mix = await new Promise((resolve, reject) => {
              const w = new Worker(new URL('../workers/dsp.worker.js', import.meta.url)); worker = w;
              w.onmessage = e => { if (e.data.type === 'done') { w.terminate(); worker = null; resolve(e.data.channels[0]); } else if (e.data.type === 'error') { w.terminate(); reject(new Error(e.data.message)); } };
              w.onerror = e => { w.terminate(); reject(new Error(e.message || 'Pitch matching failed.')); };
              w.postMessage({ channels: [mix], sampleRate: TTS_SR, speed: 1, pitch: st }, [mix.buffer]);
            });
          }
        }
        if (my !== runId) return;
        let outSr = TTS_SR;
        if (polish.checked) { prog.set(null, 'Polishing the sound…'); const pr = await polishVoice([mix], TTS_SR); mix = pr.channels[0]; outSr = pr.sampleRate; }
        prog.hide(); setBusy(false); ac = null;
        await result.show({ channels: [mix], sampleRate: outSr, name: `${baseName(loader.state.file.name)}-${tgtSel.value}` });
        dub = { mix, sr: outSr };
        dubCard.hidden = !(loader.state.file?.type || '').startsWith('video/');
      } catch (e) {
        if (isAbort(e) || my !== runId) return;
        prog.hide(); setBusy(false);
        errorSlot.replaceChildren(notice('error', e.message || 'Could not create the audio.'));
      } finally { audioCtx.close?.(); }
    }

    function drawSubtitle(x, text, w, hh, rtl) {
      const size = Math.round(hh * 0.05);
      x.save(); x.font = `700 ${size}px Inter, "Segoe UI", Arial, "Noto Sans", sans-serif`; x.textAlign = 'center'; x.textBaseline = 'alphabetic'; x.direction = rtl ? 'rtl' : 'ltr';
      const limit = w * 0.86, lines = []; let line = '';
      const units = /\s/.test(text) ? text.split(/\s+/) : [...text], sep = /\s/.test(text) ? ' ' : '';
      for (const u of units) { const t = line ? line + sep + u : u; if (x.measureText(t).width > limit && line) { lines.push(line); line = u; } else line = t; }
      if (line) lines.push(line);
      const shown = lines.slice(-3), lh = size * 1.25;
      shown.forEach((l, i) => { const y = hh * 0.93 - (shown.length - 1 - i) * lh; x.lineWidth = size * 0.22; x.lineJoin = 'round'; x.strokeStyle = 'rgba(0,0,0,.85)'; x.strokeText(l, w / 2, y); x.fillStyle = '#fff'; x.fillText(l, w / 2, y); });
      x.restore();
    }
    async function makeVideo() {
      const st = loader.state;
      if (busy || !dub || !st.file) return;
      if (!hasWebCodecs()) { errorSlot.replaceChildren(notice('error', NEEDS_CHROME)); return; }
      errorSlot.replaceChildren(); vresult.clear();
      const my = ++runId; setBusy(true); vgo.hidden = true; vcancel.hidden = false;
      const a = ac = new AbortController(), signal = a.signal;
      const v = h('video', { muted: true, preload: 'auto', playsinline: true, src: st.url });
      let encoder = null, encErr = null;
      try {
        await new Promise((res, rej) => { if (v.readyState >= 2) res(); else { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error('The video could not be opened.')), { once: true }); } });
        if (!v.videoWidth) throw new Error('This file has no picture.');
        const maxH = parseInt(vsize.value, 10), sc = maxH ? Math.min(1, maxH / v.videoHeight) : 1;
        const w = Math.max(2, Math.round(v.videoWidth * sc / 2) * 2), hh = Math.max(2, Math.round(v.videoHeight * sc / 2) * 2);
        const fps = 30, vdur = v.duration, dur = Math.max(vdur, dub.mix.length / dub.sr), total = Math.ceil(dur * fps);
        vprog.set(0, 'Preparing the sound…');
        const audio = await encodeOpus([dub.mix], dub.sr, { bitrate: 192000, signal });
        let mux = null;
        const made = await createVideoEncoder({ width: w, height: hh, bitrate: w * hh * fps * 0.14, fps, onChunk: c => mux?.addVideo(c), onError: e => { encErr = e; } });
        encoder = made.enc;
        mux = new WebMWriter({ video: { width: w, height: hh, codec: made.codecId }, audio: { channels: audio.channels, sampleRate: 48000 } });
        audio.packets.forEach(p => mux.addAudioPacket(p));
        const cv = new OffscreenCanvas(w, hh), x = cv.getContext('2d', { alpha: false });
        const rtl = ['ar', 'ur'].includes(tgtSel.value), t0 = performance.now();
        const seek = t => new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('The video stopped responding.')), 15000); v.addEventListener('seeked', () => { clearTimeout(to); res(); }, { once: true }); v.currentTime = t; });
        for (let i = 0; i < total; i++) {
          if (signal.aborted) throw abortError();
          if (encErr) throw encErr;
          const t = i / fps;
          if (t < vdur - 0.02) { await seek(t); }
          x.drawImage(v, 0, 0, w, hh);
          if (burn.checked) { const r = rows.find(r => r.ps != null && t >= r.ps && t <= r.pe + 0.25); if (r && r.text.trim()) drawSubtitle(x, r.text.trim(), w, hh, rtl); }
          const frame = new VideoFrame(cv, { timestamp: Math.round((i * 1e6) / fps), duration: Math.round(1e6 / fps) });
          encoder.encode(frame, { keyFrame: i % (fps * 3) === 0 }); frame.close();
          await waitForQueue(encoder, 6);
          if (i % 8 === 0) { const f = i / total, el = (performance.now() - t0) / 1000; vprog.set(0.05 + f * 0.93, `Making the video… ${Math.round(f * 100)}%${f > 0.03 ? ` · about ${fmtTime(Math.max(0, el / f - el))} left` : ''}`); await nextFrame(); }
        }
        vprog.set(0.99, 'Finishing…');
        await encoder.flush(); encoder.close(); encoder = null;
        if (encErr) throw encErr;
        const blob = mux.finish();
        if (!ctx.alive || signal.aborted) return;
        vprog.hide(); setBusy(false); ac = null; vgo.hidden = false; vcancel.hidden = true;
        vresult.show({ blob, name: `${baseName(st.file.name)}-${tgtSel.value}-dubbed`, duration: dur, note: `Took ${fmtTime((performance.now() - t0) / 1000)}. WebM (VP9 + Opus).` });
      } catch (e) {
        try { encoder?.close(); } catch { /* closed */ }
        vprog.hide(); setBusy(false); ac = null; vgo.hidden = false; vcancel.hidden = true;
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', e.message || 'Could not make the video.'));
      } finally { v.removeAttribute('src'); v.load?.(); }
    }
    vgo.addEventListener('click', makeVideo);
    vcancel.addEventListener('click', () => { stop(false); vgo.hidden = false; vcancel.hidden = true; });

    function listen() {
      const t = byCode(tgtSel.value);
      speechSynthesis.cancel();
      for (const r of rows) { const u = new SpeechSynthesisUtterance(r.text); u.lang = t.speak; speechSynthesis.speak(u); }
      if (!speechSynthesis.getVoices().some(v => v.lang.toLowerCase().startsWith(t.code))) toast(`This device has no ${t.label} voice installed, so it may stay silent.`, 'error', 6000);
    }
    const srtRows = () => rows.map(r => ({ s: r.ps ?? r.s, e: r.pe ?? r.e, text: r.text }));
    srtBtn.addEventListener('click', () => downloadBlob(new Blob([toSrt(srtRows())], { type: 'text/plain;charset=utf-8' }), `${baseName(loader.state.file?.name || 'translation')}-${tgtSel.value}.srt`));
    txtBtn.addEventListener('click', async () => { try { await navigator.clipboard.writeText(rows.map(r => r.text).join('\n')); toast('Copied.'); } catch { toast('Could not copy.', 'error'); } });
    listenBtn.addEventListener('click', listen);
    speakBtn.addEventListener('click', makeAudio);
    goBtn.addEventListener('click', translate);
    cancelBtn.addEventListener('click', () => stop(false));
    ctx.onCleanup(() => { stop(true); try { speechSynthesis.cancel(); } catch { /* none */ } });
    syncVoices();
    loadVoices().then(fillVoiceList).catch(() => {});

    editCard.append(
      h('div', { class: 'card-head' }, h('h2', null, 'Check the translation')),
      h('div', { class: 'field-hint' }, 'Machine translation can slip, especially with names and idioms. Fix any line here before the voice is made — this is how you get it right.'),
      table,
      h('div', { class: 'tool-actions' }, speakBtn, listenBtn, srtBtn, txtBtn));

    ctx.keepAlive(() => busy);
    ctx.root.append(workspace({ title: 'Audio Translator', subtitle: 'Turn a voiceover into another language and hear it spoken. Private — everything runs on this computer.',
      main: [h('section', { class: 'card stack' }, loader.el), editCard, result.el, dubCard, vresult.el],
      side: [h('section', { class: 'card stack' },
        h('div', { class: 'card-head' }, h('h2', null, 'Languages')),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Spoken language'), srcSel.el),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Translate to'), tgtSel.el),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Voice'), voiceSel.el), voiceNote,
        matchTiming.el, matchPitch.el, polish.el,
        h('div', { class: 'field-hint' }, 'First use downloads two models once (speech ≈ 250 MB, translation ≈ 450 MB). After that it works offline.'),
        h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot)] }));
  },
};
