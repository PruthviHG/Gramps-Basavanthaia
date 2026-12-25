// Text to speech page.
//
// Long text is cut into sentence-aligned chunks (a small first chunk so speech starts
// almost immediately, bigger ones afterwards for natural flow). Chunks are synthesized
// in parallel by the server, decoded in the browser and played back-to-back, gapless,
// on a Web Audio timeline while later chunks are still being generated.
//
// Page state lives at module level, so going to a tool and coming back keeps your text,
// settings, generated audio and any generation that is still running.
import { h, icon, fmtTime, toast, sleep, isAbort, abortError } from './dom.js';
import { FX, applyFx } from './fx.js';
import { slider, notice, progress, selectBox, segmented, toggle, disclosure } from './ui.js';
import { setOpen } from './motion.js';
import { TimelineEngine, createPlayer } from './player.js';
import { encodeWav, encodeMp3, downloadBlob } from './audio.js';
import { polishVoice } from './polish.js';
import { parseScript, parseAnswer, buildPrompt, castChunks, pieces, niceName } from './cast.js';
import { decodeFile } from './audio.js';
import { listTakes, addTake, getTake, deleteTake, setStar, prune, MAX_SAVE_SECONDS } from './history.js';

export const MAX_CHARS = 35000;
const concurrency = () => 1;   // sequential cohesive synthesis for Fish Audio S3 Pro
const RETRIES = 3;

/* ------------------------------------------------------------------ text -> chunks */

export function cleanText(raw) {
  return String(raw)
    .replace(/\r/g, '')
    .replace(/https?:\/\/\S+/gi, ' link ')
    .replace(/[\p{Extended_Pictographic}️‍]/gu, '')
    .replace(/[*_#`~|^<>]+/g, ' ')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

/**
 * Fish voices get the text exactly as typed. It is only cut where a person would pause anyway: at line breaks, or after
 * . ! ? … followed by a space (so 4.4 or 3.5 kg are never split), and never inside a [tag] or (tag).
 */
// "Mr. Vance" / "Mr.Vance" -> "Mister Vance": no stray full stop, so nothing cuts or pauses after the title.
const TITLES = { Mr: 'Mister', Mrs: 'Missus', Ms: 'Miz', Dr: 'Doctor' };
export const expandTitles = s => String(s).replace(/\b(Mr|Mrs|Ms|Dr)\.[ \t]*(?=\p{Lu})/gu, (_, t) => `${TITLES[t]} `);
export const isFish = id => String(id || '').startsWith('fish_');
export function fishChunks(raw, { first = 1600, max = 2100, second = max } = {}) {
  const text = expandTitles(raw).replace(/\r/g, '').trim();
  const pieces = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let depth = 0, start = 0;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === '[' || c === '(') depth++;
      else if ((c === ']' || c === ')') && depth > 0) depth--;
      else if (depth === 0 && /[.!?…।。！？]/.test(c) && (i + 1 === line.length || /\s/.test(line[i + 1]) || /["'”’)\]]/.test(line[i + 1]))) {
        let j = i + 1; while (j < line.length && /["'”’)\]]/.test(line[j])) j++;
        if (j === line.length || /\s/.test(line[j])) { pieces.push({ t: line.slice(start, j).trim(), end: j === line.length }); start = j; i = j - 1; }
      }
    }
    if (start < line.length && line.slice(start).trim()) pieces.push({ t: line.slice(start).trim(), end: true });
  }
  const chunks = []; let acc = '', accEnd = false;
  const flush = () => { if (acc.trim()) chunks.push(acc.trim()); acc = ''; };
  for (const p of pieces) {
    const lim = chunks.length === 0 ? first : chunks.length === 1 ? second : max;
    if (acc && acc.length + 1 + p.t.length > lim) flush();
    acc = acc ? `${acc}${accEnd ? '\n' : ' '}${p.t}` : p.t; accEnd = p.end;
    if (acc.length >= (chunks.length === 0 ? Math.min(first, 1400) : lim * 0.85)) flush();
  }
  flush();
  return chunks.filter(c => /[\p{L}\p{N}]/u.test(c));
}

/**
 * Sentence-aligned chunks. Chunk 0 is short (fast start), chunk 1 medium, the rest long
 * (better prosody, fewer requests). Paragraph ends are preferred cut points.
 */
export function planChunks(raw, { firstMax = 170, firstMin = 14, limit = Infinity, mid = 420, long = 900 } = {}) {
  const text = cleanText(expandTitles(raw));
  const units = [];
  for (const para of text.split('\n')) {
    const p = para.trim();
    if (!p) continue;
    const sentences = (p.match(/[^.!?…।。！？]+(?:[.!?…।。！？]+["'”’)\]]*|$)/g) || [p]).map(s => s.trim()).filter(Boolean);
    sentences.forEach((s, i) => units.push({ s, end: i === sentences.length - 1 }));
  }
  const chunks = [];
  let acc = '', accEnd = false;
  const maxLen = () => (chunks.length === 0 ? firstMax : chunks.length === 1 ? mid : long);
  const flush = () => { if (acc.trim()) chunks.push(acc.trim()); acc = ''; accEnd = false; };
  const enough = end => {
    const n = chunks.length, len = acc.length;
    if (n === 0) return len >= firstMin;
    if (n === 1) return len >= 200 || (end && len >= 120);
    return len >= 520 || (end && len >= 320);
  };
  for (const u of units) {
    if (chunks.length >= limit) break;
    let s = u.s;
    while (s.length > maxLen()) {              // very long sentence without punctuation
      flush();
      const max = maxLen();
      let cut = s.lastIndexOf(' ', max);
      if (cut < max * 0.5) cut = max;
      chunks.push(s.slice(0, cut).trim());
      s = s.slice(cut).trim();
      if (chunks.length >= limit) break;
    }
    if (!s || chunks.length >= limit) continue;
    if (acc && acc.length + 1 + s.length > maxLen()) flush();
    acc = acc ? `${acc}${accEnd ? '\n' : ' '}${s}` : s;
    accEnd = u.end;
    if (enough(u.end)) flush();
  }
  flush();
  return chunks.filter(c => /[\p{L}\p{N}]/u.test(c)).slice(0, limit);
}

/* ------------------------------------------------------------------ page state */

const load = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } };

const S = {
  text: load('osr-text', ''),
  voices: null,
  voiceId: load('osr-voice', ''),
  speed: 1,
  pitch: 0,
  emotion: load('osr-emotion', 'natural'),
  autotag: load('osr-autotag2', '0') === '1',
  quality: 'fast',
  intensity: Number(load('osr-intensity2', '65')) / 100,
  xopts: (() => {
    const base = { custom: false, sentence: 0.45, paragraph: 1.0, clean: true, verify: true, fast: false };
    try {
      const o = { ...base, ...JSON.parse(load('osr-xopts', '{}')) };
      if (load('osr-xv', '') !== '3') { o.fast = false; o.verify = true; save('osr-xv', '3'); save('osr-xopts', JSON.stringify(o)); }   // once: lower-precision mode off (it adds odd sounds), checking on
      return o;
    } catch { return base; }
  })(),
  fx: 'none',
  polish: false,
  mode: load('osr-mode', 'one'),                           // 'one' voice or 'cast' (several characters)
  cast: { src: null, edited: false, view: 'check', job: null, lines: [], voices: (() => { try { return JSON.parse(load('osr-cast-voices', '{}')); } catch { return {}; } })(), extra: [] },
  info: null,         // { engine, status, emotions, pitchNative, ... }
  run: null,
  runCounter: 0,
  ui: null,           // set while the page is on screen
};

function voiceLabel(v) { return `${v.name} · ${v.accent} · ${v.gender}`; }
function xOptsForRun() {
  const o = S.xopts;
  return { clean: true, verify: true, fast: false, ...(o.custom ? { sentence: o.sentence, paragraph: o.paragraph } : {}) };
}
function selectedVoice() { return S.voices?.find(v => v.id === S.voiceId) || S.voices?.[0] || null; }

/** Tell the server to stop working on a run the browser has given up on (otherwise the next run waits behind it). */
function cancelServer(run) {
  if (!run?.rid || run.state !== 'running') return;
  try { fetch('/tts/cancel', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ run: run.rid }), keepalive: true }).catch(() => {}); } catch { /* best effort */ }
}

/** Load a picked reference voice into the model in the background, so the first part is not delayed by it. */
const warmed = new Set();
function warmVoice(id) {
  if (!id || !String(id).startsWith('cbr_') || warmed.has(id)) return;
  warmed.add(id);
  try { fetch('/voice/warm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) }).catch(() => warmed.delete(id)); } catch { /* best effort */ }
}

function killRun(run) {
  if (!run) return;
  cancelServer(run);
  run.ac.abort();
  run.pitchWorker?.terminate();
  run.engine.destroy();
}

/* ------------------------------------------------------------------ generation */

/** The local voices have no pitch control, so pitch is applied in the browser (time-stretch + resample). */
function pitchShift(run, buffer) {
  if (!run.pitchWorker) { run.pitchWorker = new Worker(new URL('./workers/dsp.worker.js', import.meta.url)); run.pitchQueue = Promise.resolve(); }
  const w = run.pitchWorker;
  const job = () => new Promise((resolve, reject) => {
    const chans = [buffer.getChannelData(0).slice()];
    const stop = () => { w.removeEventListener('message', onmsg); reject(abortError()); };
    const onmsg = e => {
      const m = e.data;
      if (m.type === 'done') {
        w.removeEventListener('message', onmsg); run.ac.signal.removeEventListener('abort', stop);
        const out = run.engine.ctx.createBuffer(m.channels.length, m.channels[0].length, m.sampleRate);
        m.channels.forEach((c, i) => out.copyToChannel(c, i));
        resolve(out);
      } else if (m.type === 'error') { w.removeEventListener('message', onmsg); reject(new Error(m.message)); }
    };
    w.addEventListener('message', onmsg);
    run.ac.signal.addEventListener('abort', stop, { once: true });
    w.postMessage({ channels: chans, sampleRate: buffer.sampleRate, speed: 1, pitch: run.pitch }, chans.map(c => c.buffer));
  });
  run.pitchQueue = run.pitchQueue.then(job, job);
  return run.pitchQueue;
}

async function fetchChunk(run, chunk) {
  const text = chunk.text ?? chunk, voice = chunk.voice || run.voice;
  let last;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    if (run.ac.signal.aborted) throw abortError();
    try {
      const res = await fetch('/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: run.ac.signal,
        body: JSON.stringify({ text, voice, speed: run.speed, pitch: run.pitch, emotion: run.emotion, autotag: run.autotag, run: run.rid }),
      });
      if (!res.ok) {
        let msg = `Server error ${res.status}`;
        try { msg = (await res.json()).error || msg; } catch { /* not json */ }
        throw new Error(msg);
      }
      const blob = await res.blob();
      if (blob.size < 200) throw new Error('The server returned empty audio.');
      run.mime = res.headers.get('content-type') || run.mime;
      let buffer = await run.engine.decode(blob);
      if (run.pitch !== 0 && !S.info?.pitchNative) buffer = await pitchShift(run, buffer);
      if (run.fx && run.fx !== 'none') buffer = await applyFx(buffer, run.fx);
      return { blob, buffer };
    } catch (e) {
      if (isAbort(e) || run.ac.signal.aborted) throw abortError();
      last = e;
      await sleep(500 * (attempt + 1), run.ac.signal);
    }
  }
  throw last;
}

async function startRun(kind) {
  const text = S.text.trim();
  if (!text) { toast('Type or paste some text first.'); S.ui?.focusText(); return; }
  const voice = selectedVoice();
  if (!voice) { toast('Voices are still loading — one moment.'); return; }

  let chunks;
  if (S.mode === 'cast') {
    if (S.ui?.castSync && !S.ui.castSync()) return;
    if (S.cast.job) return;
    const cast = S.cast;
    if (!cast.lines.length) { toast('No characters found yet. Press “Find characters”.'); return; }
    const vo = who => cast.voices[who] || voice.id;
    chunks = castChunks(cast.lines, vo).flatMap(c => (c.text.length > 1500 ? fishChunks(c.text, { first: 1500, second: 1500 }).map(t => ({ ...c, text: t })) : [c]));
  } else chunks = fishChunks(text, { first: 220, second: 1000 });   // small first parts, so sound starts early
  if (!chunks.length) { toast('There is nothing readable in that text.', 'error'); return; }

  killRun(S.run);
  const engine = new TimelineEngine();          // created inside the click: browsers allow audio
  engine.resume();
  const run = {
    id: ++S.runCounter, rid: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`, kind, engine, ac: new AbortController(),
    voice: voice.id, voiceName: S.mode === 'cast' ? 'characters' : voice.name, speed: S.speed, pitch: S.pitch, emotion: S.emotion, autotag: S.autotag, opts: {}, fx: S.fx, quality: 'best', mime: 'audio/wav', pitchWorker: null, pitchQueue: null,
    chunks, total: chunks.length, done: 0, blobs: [], state: 'running', error: null,
    startedAt: performance.now(), tookMs: 0,
  };
  S.run = run;
  S.ui?.renderRun();

  const results = new Array(chunks.length);
  let next = 0, flushed = 0;
  const flush = () => {
    while (results[flushed]) {
      const r = results[flushed];
      run.blobs.push(r.blob);
      run.engine.addClip(r.buffer);
      run.done = ++flushed;
      if (flushed === 1 && S.ui) run.engine.play();      // autoplay only while this page is visible
    }
    S.ui?.renderRun();
  };
  const lane = async () => {
    while (!run.ac.signal.aborted) {
      const i = next++;
      if (i >= chunks.length) return;
      results[i] = await fetchChunk(run, chunks[i]);
      flush();
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency(), chunks.length) }, lane));
    if (S.run !== run) return;
    run.state = 'done';
    saveTake(run);
  } catch (e) {
    if (S.run !== run) return;
    run.ac.abort();                                     // stop the other lanes
    if (isAbort(e)) run.state = 'cancelled';
    else { run.state = 'error'; run.error = e.message || String(e); }
  }
  if (S.run !== run) return;
  run.tookMs = performance.now() - run.startedAt;
  run.pitchWorker?.terminate(); run.pitchWorker = null;
  run.engine.finish();
  S.ui?.renderRun();
}

function cancelRun() {
  const run = S.run;
  if (!run || run.state !== 'running') return;
  cancelServer(run);
  run.state = 'cancelled';
  run.ac.abort();
  run.pitchWorker?.terminate(); run.pitchWorker = null;
  run.tookMs = performance.now() - run.startedAt;
  run.engine.finish();
  S.ui?.renderRun();
}

function joinWithCrossfade(parts, sr, fadeSec = 0.02) {
  if (!parts.length) return new Float32Array(0);
  if (parts.length === 1) return parts[0];
  const fade = Math.max(0, Math.floor(fadeSec * sr));
  let total = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const ov = Math.min(fade, Math.floor(parts[i - 1].length / 4), Math.floor(parts[i].length / 4));
    total += parts[i].length - ov;
  }
  const out = new Float32Array(total);
  out.set(parts[0], 0);
  let pos = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    const cur = parts[i];
    const ov = Math.min(fade, Math.floor(pos / 4), Math.floor(cur.length / 4));
    if (ov > 1) {
      const start = pos - ov;
      for (let k = 0; k < ov; k++) {
        const t = k / ov;
        out[start + k] = out[start + k] * (1 - t) + cur[k] * t;
      }
      out.set(cur.subarray(ov), pos);
      pos += cur.length - ov;
    } else {
      out.set(cur, pos);
      pos += cur.length;
    }
  }
  return out;
}

async function saveTake(run) {
  try {
    const clips = run.engine.clips.map(c => c.buffer.getChannelData(0));
    const sr = run.engine.sampleRate;
    const all = joinWithCrossfade(clips, sr);
    const n = all.length;
    if (!n || n / sr > MAX_SAVE_SECONDS) return;
    const blob = await encodeWav([all], sr);
    await addTake({ text: S.text.slice(0, 3000), voiceName: run.voiceName, emotion: run.emotion, seconds: Math.round(n / sr), blob });
    await prune(Number(load('osr-keep', '40')));
    S.ui?.renderHistory?.();
  } catch { /* history is a convenience */ }
}

/* ------------------------------------------------------------------ page */

function stamp() {
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function estimate(chars, speed) {
  if (!chars) return '';
  const secs = chars / (15 * speed);
  if (secs < 60) return `≈ ${Math.max(1, Math.round(secs))} s of audio`;
  const m = Math.floor(secs / 60), s = Math.round(secs % 60);
  return m >= 60 ? `≈ ${Math.floor(m / 60)} h ${m % 60} min of audio` : `≈ ${m} min ${String(s).padStart(2, '0')} s of audio`;
}

export default {
  mount(ctx) {
    const ui = {};
    S.ui = ui;

    /* -------- composer -------- */
    const textarea = h('textarea', {
      class: 'composer-text', id: 'text', maxlength: String(MAX_CHARS), spellcheck: 'true',
      placeholder: 'Paste or type up to 35,000 characters…', 'aria-label': 'Text to read aloud',
    });
    textarea.value = S.text;
    const counter = h('span', { class: 'counter' });
    const est = h('span', { class: 'est' });
    const clearBtn = h('button', { type: 'button', class: 'btn ghost small', title: 'Clear text' }, icon('x', 14), 'Clear');
    const fileInput = h('input', { type: 'file', accept: '.txt,.md,text/plain', hidden: true, tabindex: '-1' });
    const importBtn = h('button', { type: 'button', class: 'btn ghost small', title: 'Load a .txt file' }, icon('file', 14), 'Open .txt');
    const generateBtn = h('button', { type: 'button', class: 'btn primary' }, icon('volume', 16), 'Generate');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    function fit() {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 200), Math.round(window.innerHeight * 0.55))}px`;
    }
    function paintCounter() {
      const n = textarea.value.length;
      counter.textContent = `${n.toLocaleString()} / ${MAX_CHARS.toLocaleString()}`;
      counter.classList.toggle('limit', n >= MAX_CHARS);
      est.textContent = estimate(n, S.speed);
    }
    let saveTimer = 0;
    textarea.addEventListener('input', () => {
      S.text = textarea.value;
      paintCounter(); fit();
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => save('osr-text', S.text), 400);
    });
    textarea.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); if (!generateBtn.disabled) startRun('full'); }
    });
    clearBtn.addEventListener('click', () => {
      textarea.value = ''; S.text = ''; save('osr-text', ''); paintCounter(); fit(); textarea.focus();
    });
    importBtn.addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', async () => {
      const f = fileInput.files[0];
      fileInput.value = '';
      if (!f) return;
      try {
        let t = await f.text();
        if (t.length > MAX_CHARS) { t = t.slice(0, MAX_CHARS); toast(`The file is longer than ${MAX_CHARS.toLocaleString()} characters; the rest was left out.`); }
        textarea.value = t; S.text = t; save('osr-text', t); paintCounter(); fit();
      } catch { toast('Could not read that file.', 'error'); }
    });
    generateBtn.addEventListener('click', () => startRun('full'));
    cancelBtn.addEventListener('click', cancelRun);
    ctx.on(window, 'resize', fit);

    const composer = h('section', { class: 'card composer' },
      textarea,
      h('div', { class: 'composer-foot' },
        h('div', { class: 'composer-meta' }, counter, est),
        h('div', { class: 'composer-actions' }, importBtn, clearBtn, generateBtn, cancelBtn)),
      fileInput);
    // drag and drop: a text file replaces the text, loose text is added where it lands
    function setText(t) {
      if (t.length > MAX_CHARS) { t = t.slice(0, MAX_CHARS); toast(`That is longer than ${MAX_CHARS.toLocaleString()} characters; the rest was left out.`); }
      textarea.value = t; S.text = t; save('osr-text', t); paintCounter(); fit();
    }
    // Anywhere on this page works as the drop target (not just the box): text lands in the composer, a text file replaces it.
    const TEXTY = /\.(txt|md|markdown|srt|vtt|csv|json|text|log|rtf)$/i;
    const hasPayload = e => { const t = e.dataTransfer?.types; return !!t && (t.includes('Files') || t.includes('text/plain') || t.includes('text/html') || t.includes('text/uri-list')); };
    const inOtherZone = e => !!e.target?.closest?.('.dropzone, [data-no-text-drop]');
    const nativeText = e => e.target === textarea && !e.dataTransfer?.types?.includes('Files');      // text on the box: the browser places it at the pointer (and moves it when dragged from inside)
    let dragDepth = 0;
    const dragOn = on => composer.classList.toggle('drop-over', on);
    ctx.on(window, 'dragenter', e => { if (hasPayload(e) && !inOtherZone(e)) { e.preventDefault(); dragDepth++; dragOn(true); } });
    ctx.on(window, 'dragover', e => { if (nativeText(e)) return; if (hasPayload(e) && !inOtherZone(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } else if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); });
    ctx.on(window, 'dragleave', e => { if (!e.relatedTarget) { dragDepth = 0; dragOn(false); } else { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dragOn(false); } });
    ctx.on(window, 'drop', async e => {
      dragDepth = 0; dragOn(false);
      if (inOtherZone(e)) { if (e.dataTransfer?.types?.includes('Files')) e.preventDefault(); return; }
      if (!hasPayload(e) || nativeText(e)) return;
      e.preventDefault();
      const f = e.dataTransfer?.files?.[0];
      if (f) {
        if (!(TEXTY.test(f.name) || /^text\//.test(f.type))) { toast('Drop a plain text file (.txt, .md, .srt …) or paste the text. Word and PDF files: copy the text from them.', 'error'); return; }
        try { setText(await f.text()); toast(`Loaded ${f.name}.`); } catch { toast('Could not read that file.', 'error'); }
        return;
      }
      let t = e.dataTransfer?.getData('text/plain') || e.dataTransfer?.getData('text/uri-list') || '';
      if (!t) { const html = e.dataTransfer?.getData('text/html'); if (html) t = new DOMParser().parseFromString(html, 'text/html').body.textContent || ''; }
      t = t.trim();
      if (!t) { toast('Nothing readable was dropped.', 'error'); return; }
      setText((textarea.value ? textarea.value + '\n\n' : '') + t);
      toast('Text added.');
    });

    /* -------- voices -------- */
    const voiceGrid = h('div', { class: 'voice-grid', role: 'radiogroup', 'aria-label': 'Voice' });
    const voiceNote = h('div', { class: 'field-hint' });
    const addIn = h('input', { type: 'text', class: 'field-input', placeholder: 'Paste a fish.audio voice link', 'aria-label': 'Add a Fish Audio voice' });
    const addBtn = h('button', { type: 'button', class: 'btn' }, 'Add voice');
    const addRow = h('div', { class: 'row-gap' }, addIn, addBtn);
    const doAdd = async () => {
      if (!addIn.value.trim()) return;
      addBtn.disabled = true;
      try {
        const r = await fetch('/fish/add', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ link: addIn.value.trim() }), signal: ctx.signal });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'Could not add that voice.');
        S.voices = await (await fetch('/voices', { signal: ctx.signal })).json(); S.voiceId = j.id; save('osr-voice', j.id); renderVoices(); addIn.value = '';
        toast('Voice added.');
      } catch (e) { if (e.name !== 'AbortError') toast(e.message, 'error'); }
      addBtn.disabled = false;
    };
    addBtn.addEventListener('click', doAdd);
    addIn.addEventListener('keydown', e => { if (e.key === 'Enter') doAdd(); });
    const studioNote = h('div', { class: 'field-hint' });
    let sample = null; // { id, audio, url, btn }

    function stopSample() {
      if (!sample) return;
      sample.audio?.pause();
      if (sample.url) URL.revokeObjectURL(sample.url);
      sample.btn.classList.remove('busy', 'on');
      sample.btn.setAttribute('aria-label', `Play sample of ${sample.name}`);
      sample = null;
    }
    ctx.onCleanup(stopSample);

    async function toggleSample(v, btn) {
      if (sample?.id === v.id) { stopSample(); return; }
      stopSample();
      S.run?.engine.pause();
      const mine = sample = { id: v.id, name: v.name, btn, audio: null, url: null };
      btn.classList.add('busy');
      try {
        const res = await fetch(`/sample/${encodeURIComponent(v.id)}`, { signal: ctx.signal });
        if (!res.ok) throw new Error((await res.text()) || `Server error ${res.status}`);
        const blob = await res.blob();
        if (sample !== mine) return;
        mine.url = URL.createObjectURL(blob);
        mine.audio = new Audio(mine.url);
        mine.audio.addEventListener('ended', () => { if (sample === mine) stopSample(); });
        btn.classList.remove('busy'); btn.classList.add('on');
        btn.setAttribute('aria-label', `Stop sample of ${v.name}`);
        await mine.audio.play();
      } catch (e) {
        if (sample === mine) stopSample();
        if (!isAbort(e)) toast(`Couldn’t play that sample: ${String(e.message).slice(0, 140)}`, 'error', 6000);
      }
    }

    function renderVoices() {
      syncFish();
      if (S.mode === 'cast' && S.cast.lines.length) { assignVoices(castNames(), selectedVoice()?.id); saveCastVoices(); renderCast(); }
      voiceGrid.replaceChildren();
      const cur = selectedVoice();
      for (const v of S.voices) {
        const on = cur && v.id === cur.id;
        const play = h('button', { type: 'button', class: 'voice-play', 'aria-label': `Play sample of ${v.name}`, title: 'Hear a sample', tabindex: '-1' }, icon('volume', 16));
        play.addEventListener('click', e => { e.stopPropagation(); toggleSample(v, play); });
        const card = h('div', {
          class: `voice${on ? ' on' : ''}`, role: 'radio', 'aria-checked': String(!!on), tabindex: on ? '0' : '-1', dataset: { id: v.id },
        }, h('div', { class: 'voice-main' },
          h('div', { class: 'voice-name' }, v.name, v.expressive ? h('span', { class: 'badge' }, 'Expressive') : v.natural ? h('span', { class: 'badge' }, 'Natural') : null),
          h('div', { class: 'voice-meta' }, `${v.accent} · ${v.gender}`)), play);
        card.addEventListener('click', () => pick(v.id));
        if (String(v.id).startsWith('cbr_')) {                       // your own voices can be removed: button, right click, or Delete key
          const del = h('button', { type: 'button', class: 'voice-del', 'aria-label': `Delete the voice ${v.name}`, title: 'Delete this voice' }, icon('trash', 15));
          del.addEventListener('click', e => { e.stopPropagation(); removeVoice(v); });
          card.append(del);
          card.addEventListener('contextmenu', e => { e.preventDefault(); removeVoice(v); });
          card.addEventListener('keydown', e => { if (e.key === 'Delete') { e.preventDefault(); removeVoice(v); } });
        }
        voiceGrid.append(card);
      }
      voiceNote.textContent = `Powered by Fish Audio (${S.info?.model || 's3-pro-free'}). Paste any fish.audio voice link below to add it.`;
    }
    async function removeVoice(v) {
      if (!window.confirm(`Delete the voice "${v.name}"? This cannot be undone.`)) return;
      try {
        const r = await fetch('/voice/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: v.id }) });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || 'Could not delete the voice.');
        S.voices = S.voices.filter(x => x.id !== v.id);
        if (S.voiceId === v.id) { S.voiceId = S.voices[0]?.id || ''; save('osr-voice', S.voiceId); }
        renderVoices(); setTimeout(renderExpressive, 0);
        toast(`Deleted "${v.name}".`);
      } catch (e) { toast(e.message || 'Could not delete the voice.', 'error'); }
    }
    function pick(id) {
      S.voiceId = id; save('osr-voice', id); setTimeout(renderExpressive, 0); warmVoice(id); syncFish();
      for (const c of voiceGrid.children) {
        const on = c.dataset.id === id;
        c.classList.toggle('on', on); c.setAttribute('aria-checked', String(on)); c.tabIndex = on ? 0 : -1;
      }
    }
    voiceGrid.addEventListener('keydown', e => {
      const keys = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };
      const cards = [...voiceGrid.querySelectorAll('.voice')];
      const i = cards.indexOf(document.activeElement.closest?.('.voice'));
      if (e.key in keys && i >= 0) {
        e.preventDefault();
        const nxt = cards[(i + keys[e.key] + cards.length) % cards.length];
        pick(nxt.dataset.id); nxt.focus();
      } else if ((e.key === ' ' || e.key === 'Enter') && i >= 0 && document.activeElement === cards[i]) {
        e.preventDefault(); pick(cards[i].dataset.id);
      }
    });

    async function loadInfoQuiet() {
      try { const r = await fetch('/info', { signal: ctx.signal }); if (r.ok) { S.info = await r.json(); renderStyle(); renderQuality(); } } catch { /* keep what we have */ }
    }

    async function loadVoices() {
      voiceGrid.replaceChildren(h('div', { class: 'skeleton-row' }, h('span', { class: 'spinner' }), 'Loading voices…'));
      try {
        // the local engine downloads its model on the very first start: wait for it, with progress
        for (;;) {
          const ir = await fetch('/info', { signal: ctx.signal });
          S.info = ir.ok ? await ir.json() : S.info;
          renderStyle(); renderQuality();
          if (!S.info || S.info.status === 'ready') break;
          if (S.info.status === 'error') throw new Error(S.info.detail || 'The voice engine could not start.');
          const pct = S.info.status === 'downloading' && S.info.progress ? ` ${Math.round(S.info.progress * 100)}%` : '';
          voiceGrid.replaceChildren(h('div', { class: 'skeleton-row' }, h('span', { class: 'spinner' }), `${S.info.detail || 'Preparing the voice engine…'}${pct}`));
          await sleep(1500, ctx.signal);
        }
        const res = await fetch('/voices', { signal: ctx.signal });
        if (!res.ok) throw new Error(`Server error ${res.status}`);
        S.voices = await res.json();
        if (!S.voices.some(v => v.id === S.voiceId)) { S.voiceId = S.voices[0]?.id || ''; }
        renderVoices();
      } catch (e) {
        if (isAbort(e)) return;
        const retry = h('button', { type: 'button', class: 'btn small' }, 'Try again');
        retry.addEventListener('click', loadVoices);
        voiceGrid.replaceChildren(h('div', { class: 'skeleton-row' }, `Could not load the voices${e.message ? ` (${String(e.message).slice(0, 200)})` : ''}. `, retry));
      }
    }

    const voiceCard = h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Voice')),
      voiceGrid, voiceNote, addRow, studioNote);

    /* -------- several characters -------- */
    const hue = name => { let x = 0; for (const c of name) x = (x * 31 + c.charCodeAt(0)) % 360; return x; };
    const castSummary = h('span', { class: 'field-hint' });
    const castChars = h('div', { class: 'cast-chars' });
    const castLines = h('div', { class: 'cast-lines' });
    const castStale = h('div', { class: 'field-hint cast-stale', hidden: true }, 'The script changed. Press “Find characters” to read it again.');
    const findBtn = h('button', { type: 'button', class: 'btn small' }, 'Find characters');
    const newIn = h('input', { type: 'text', class: 'field-input', placeholder: 'Add a character', 'aria-label': 'Add a character' });
    const newBtn = h('button', { type: 'button', class: 'btn small' }, 'Add');
    const voiceOpts = () => (S.voices || []).map(v => h('option', { value: v.id }, `${v.name}${v.gender ? ` · ${v.gender}` : ''}`));
    const saveCastVoices = () => save('osr-cast-voices', JSON.stringify(S.cast.voices));
    const castNames = () => {
      const names = [];
      for (const l of S.cast.lines) if (!names.includes(l.who)) names.push(l.who);
      for (const n of S.cast.extra) if (!names.includes(n)) names.push(n);
      return names;
    };
    function assignVoices(names, first) {
      const vs = S.voices || []; if (!vs.length) return;
      const used = new Set(names.map(n => S.cast.voices[n]).filter(Boolean));
      const start = Math.max(0, vs.findIndex(v => v.id === first));
      names.forEach((n, i) => {
        if (S.cast.voices[n] && vs.some(v => v.id === S.cast.voices[n])) return;
        let pick = i === 0 ? first : null;
        if (!pick) for (let k = 0; k < vs.length; k++) { const c = vs[(start + 1 + i + k) % vs.length]; if (!used.has(c.id)) { pick = c.id; break; } }
        S.cast.voices[n] = pick || vs[0].id; used.add(S.cast.voices[n]);
      });
    }
    function parseNow(silent) {
      const r = parseScript(textarea.value);
      S.cast.src = textarea.value; S.cast.lines = r.lines; S.cast.extra = []; S.cast.edited = false;
      S.cast.view = r.lines.some(l => l.conf !== 'high') ? 'check' : 'all';
      const names = r.chars.map(c => c.name);
      const base = selectedVoice()?.id;
      if (names.length) assignVoices(names, S.cast.voices[names[0]] || base);
      saveCastVoices(); renderCast();
      if (silent) return;
      if (!r.lines.length) toast('Type or paste a script first.');
      else if (names.length < 2) toast('Only one speaker found. Add characters below, or change who says each line.');
    }
    function renameChar(from, to) {
      to = to.trim().replace(/\s+/g, ' ').slice(0, 30);
      if (!to || to === from) { renderCast(); return; }
      S.cast.edited = true;
      S.cast.lines.forEach(l => { if (l.who === from) l.who = to; });
      S.cast.extra = S.cast.extra.map(n => (n === from ? to : n));
      if (S.cast.voices[from] && !S.cast.voices[to]) S.cast.voices[to] = S.cast.voices[from];
      delete S.cast.voices[from]; saveCastVoices(); renderCast();
    }
    function renderCast() {
      const names = castNames();
      const count = n => S.cast.lines.filter(l => l.who === n).length;
      castSummary.textContent = S.cast.lines.length ? `${names.length} character${names.length === 1 ? '' : 's'} · ${S.cast.lines.length} lines` : '';
      castChars.replaceChildren(...names.map(n => {
        const name = h('input', { type: 'text', class: 'field-input cast-name', value: n, 'aria-label': `Name of ${n}` });
        name.style.borderLeft = `4px solid hsl(${hue(n)} 60% 55%)`;
        name.addEventListener('change', () => renameChar(n, name.value));
        const sel = h('select', { class: 'select', 'aria-label': `Voice for ${n}` }, voiceOpts());
        sel.value = S.cast.voices[n] || ''; sel.addEventListener('change', () => { S.cast.voices[n] = sel.value; saveCastVoices(); });
        const hear = h('button', { type: 'button', class: 'voice-play', 'aria-label': `Hear the voice of ${n}`, title: 'Hear a sample' }, icon('volume', 16));
        hear.addEventListener('click', () => { const v = S.voices?.find(x => x.id === sel.value); if (v) toggleSample(v, hear); });
        return h('div', { class: 'cast-char' }, name, sel, hear, h('span', { class: 'cast-n' }, `${count(n)}`));
      }));
      const check = S.cast.lines.filter(l => l.conf !== 'high');
      if (!check.length) S.cast.view = 'all';
      viewSeg.check.textContent = `To check (${check.length})`; viewSeg.all.textContent = `All lines (${S.cast.lines.length})`;
      viewSeg.check.classList.toggle('on', S.cast.view === 'check'); viewSeg.all.classList.toggle('on', S.cast.view === 'all');
      viewSeg.check.disabled = !check.length;
      castLines.replaceChildren(...S.cast.lines.map((l, i) => ({ l, i })).filter(({ l }) => S.cast.view === 'all' || l.conf !== 'high').map(({ l, i }) => {
        const sel = h('select', { class: 'select cast-who', 'aria-label': `Who says line ${i + 1}` }, names.map(n => h('option', { value: n }, n)));
        sel.value = l.who; sel.style.borderLeft = `4px solid hsl(${hue(l.who)} 60% 55%)`;
        sel.addEventListener('change', () => { l.who = sel.value; l.conf = 'high'; S.cast.edited = true; renderCast(); });
        const ok = l.conf === 'high' ? null : h('button', { type: 'button', class: 'btn small cast-ok', title: 'This one is right' }, `${l.conf === 'low' ? 'Check' : 'Likely'} · OK`);
        ok?.addEventListener('click', () => { l.conf = 'high'; S.cast.edited = true; renderCast(); });
        const other = ok && l.alt && l.alt !== l.who && names.includes(l.alt) ? h('button', { type: 'button', class: 'btn small' }, `${l.alt}?`) : null;
        other?.addEventListener('click', () => { l.who = l.alt; l.conf = 'high'; S.cast.edited = true; renderCast(); });
        return h('div', { class: `cast-line${l.conf === 'low' ? ' low' : ''}` }, sel, h('div', { class: 'cast-text' }, l.text), ok && h('div', { class: 'cast-act' }, ok, other));
      }));
      castStale.hidden = !(S.cast.src != null && S.cast.src !== textarea.value && S.cast.lines.length && S.cast.edited);
      castBody.hidden = !S.cast.lines.length && !S.cast.extra.length;
      linesCard.hidden = S.mode !== 'cast' || !S.cast.lines.length;
    }

    /* -------- who says what, from the free AI service -------- */
    const findStatus = h('span', { class: 'field-hint', 'aria-live': 'polite' });
    const findStop = h('button', { type: 'button', class: 'btn small' }, 'Cancel');
    const findRow = h('div', { class: 'row-gap cast-find', hidden: true }, h('span', { class: 'spinner' }), findStatus, findStop);
    function showJob() {
      findRow.hidden = !S.cast.job; findBtn.disabled = !!S.cast.job;
      findStatus.textContent = S.cast.job?.status || '';
    }
    findStop.addEventListener('click', () => { S.cast.job?.ac.abort(); S.cast.job = null; showJob(); });
    async function findCharacters() {
      if (S.cast.job) return;
      const src = textarea.value;
      if (!src.trim()) { toast('Type or paste a script first.'); return; }
      if (parseScript(src).labelled) { parseNow(false); return; }        // "Name: text" scripts are read exactly
      clearTimeout(castTimer);
      const list = pieces(src);
      const job = S.cast.job = { ac: new AbortController(), status: 'Reading the script…' };
      showJob();
      try {
        const res = await fetch('/cast/label', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: job.ac.signal, body: JSON.stringify({ pieces: list.map(({ t, p }) => ({ t, p })) }) });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Server error ${res.status}`);
        const reader = res.body.getReader(), dec = new TextDecoder();
        let buf = '', answer = null;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const msg = JSON.parse(buf.slice(0, nl)); buf = buf.slice(nl + 1);
            if (msg.error) throw new Error(msg.error);
            if (msg.status) { job.status = msg.status; S.ui?.castJob(); }
            if (msg.result) answer = msg.result;
          }
        }
        if (!answer) throw new Error('The connection was lost. Try again.');
        if (S.cast.job !== job) return;
        S.cast.job = null;
        S.ui?.castApply(src, list, answer);
      } catch (e) {
        if (S.cast.job !== job) return;          // cancelled
        S.cast.job = null;
        S.ui?.castFailed(e.message || 'Could not find the characters.');
      }
    }
    function applyAnswer(src, list, answer) {
      S.cast.lines = list.map((x, i) => ({ who: niceName(answer.who[i]), text: x.text, conf: answer.conf[i], alt: answer.alt[i] ? niceName(answer.alt[i]) : null }));
      S.cast.src = src; S.cast.extra = []; S.cast.edited = true;
      S.cast.view = S.cast.lines.some(l => l.conf !== 'high') ? 'check' : 'all';
      const names = castNames();
      assignVoices(names, S.cast.voices[names[0]] || selectedVoice()?.id);
      saveCastVoices(); aiBtn.hidden = true; aiPanel.hidden = true; showJob(); renderCast();
      toast(answer.checked ? 'Characters found.' : 'Characters found. The second check was skipped: the free service was busy.');
    }
    findBtn.addEventListener('click', findCharacters);
    const addChar = () => {
      const n = newIn.value.trim().replace(/\s+/g, ' ').slice(0, 30); if (!n) return;
      S.cast.edited = true;
      if (!castNames().includes(n)) { S.cast.extra.push(n); assignVoices([n], null); saveCastVoices(); }
      newIn.value = ''; renderCast();
    };
    newBtn.addEventListener('click', addChar);
    newIn.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); addChar(); } });
    let castTimer = 0;
    textarea.addEventListener('input', () => {
      if (S.mode !== 'cast') return;
      castStale.hidden = !(S.cast.src != null && S.cast.src !== textarea.value && S.cast.lines.length && S.cast.edited);
      clearTimeout(castTimer);
      if (!S.cast.edited && !S.cast.job) castTimer = setTimeout(() => parseNow(true), 900);      // nothing was changed by hand yet: keep up with the text
    });
    ui.castJob = showJob;
    ui.castApply = applyAnswer;
    ui.castFailed = message => { showJob(); aiBtn.hidden = false; toast(message, 'error'); };
    ui.castSync = () => {
      if (S.cast.job) { toast('Still finding the characters.'); return true; }
      // an unlabelled script is read by the AI before the first voiceover, so credits are not spent on guessed voices
      if (!S.cast.edited && aiBtn.hidden && textarea.value.trim() && !parseScript(textarea.value).labelled) { findCharacters(); toast('Finding the characters first. Press Generate when they are ready.'); return false; }
      if (S.cast.src === textarea.value) return true;
      if (!S.cast.edited) { parseNow(true); return true; }
      castStale.hidden = false; toast('The script changed after you set the characters. Press “Find characters” first.'); return false;
    };
    ctx.onCleanup(() => clearTimeout(castTimer));
    const viewSeg = { check: h('button', { type: 'button', class: 'chip' }, 'To check'), all: h('button', { type: 'button', class: 'chip' }, 'All lines') };
    viewSeg.check.addEventListener('click', () => { S.cast.view = 'check'; renderCast(); });
    viewSeg.all.addEventListener('click', () => { S.cast.view = 'all'; renderCast(); });
    /* -------- labels from an AI (the accurate way) -------- */
    const aiBtn = h('button', { type: 'button', class: 'btn small', hidden: true }, 'Label by hand with an AI');   // only if the free service fails
    const aiCopy = h('button', { type: 'button', class: 'btn small primary' }, 'Copy request');
    const aiUse = h('button', { type: 'button', class: 'btn small' }, 'Use answer');
    const aiBox = h('textarea', { class: 'field-input cast-ai-box', rows: 4, placeholder: 'Paste the AI’s answer here', 'aria-label': 'The AI’s answer' });
    const aiNote = h('div', { class: 'field-hint', hidden: true });
    const aiPanel = h('div', { class: 'stack cast-ai', hidden: true },
      h('div', { class: 'field-hint' }, '1. Copy the request and paste it into ChatGPT, Claude or Gemini.  2. Paste its answer below.'),
      h('div', { class: 'row-gap', style: 'margin:0' }, aiCopy, aiUse), aiBox, aiNote);
    aiBtn.addEventListener('click', () => { aiPanel.hidden = !aiPanel.hidden; });
    aiCopy.addEventListener('click', async () => {
      if (!textarea.value.trim()) { toast('Type or paste a script first.'); return; }
      const text = buildPrompt(textarea.value);
      try { await navigator.clipboard.writeText(text); toast('Copied. Paste it into your AI chat.'); }
      catch { aiBox.value = text; aiBox.select(); toast('Press Ctrl+C to copy the request, then paste the answer here.'); }
    });
    aiUse.addEventListener('click', () => {
      const r = parseAnswer(aiBox.value, textarea.value);
      if (!r) { toast('No “Name: text” lines found in that answer.'); return; }
      S.cast.src = textarea.value; S.cast.lines = r.lines; S.cast.extra = []; S.cast.edited = true; S.cast.view = 'all';
      assignVoices(r.chars.map(c => c.name), S.cast.voices[r.chars[0].name] || selectedVoice()?.id);
      saveCastVoices(); renderCast();
      aiNote.hidden = false;
      aiNote.textContent = r.same ? 'Used. The words match your script exactly.' : 'Used. The AI changed some wording, so the voiceover follows its text, not yours.';
      aiPanel.hidden = r.same;
    });
    const castBody = h('div', { class: 'stack', hidden: true }, castChars, h('div', { class: 'row-gap' }, newIn, newBtn));
    const castCard = h('section', { class: 'card stack cast-card', hidden: S.mode !== 'cast' },
      h('div', { class: 'card-head' }, h('h2', null, 'Characters'), castSummary, findBtn, aiBtn),
      findRow, aiPanel, castStale,
      castBody);
    const linesCard = h('section', { class: 'card stack cast-card', hidden: S.mode !== 'cast' },
      h('div', { class: 'card-head' }, h('h2', null, 'Who says what'), h('div', { class: 'row-gap', style: 'margin:0' }, viewSeg.check, viewSeg.all)),
      castLines);
    const modeSeg = segmented({
      label: 'Voices', options: [{ value: 'one', label: 'One voice' }, { value: 'cast', label: 'Several characters' }], value: S.mode,
      onChange: v => { S.mode = v; save('osr-mode', v); applyMode(); },
    });
    const modeCard = h('section', { class: 'card' }, modeSeg.el);
    function applyMode() {
      const cast = S.mode === 'cast';
      voiceCard.hidden = cast; castCard.hidden = !cast; linesCard.hidden = !cast || !S.cast.lines.length;
      if (cast) showJob();
      if (cast && !S.cast.job && (S.cast.src == null || (!S.cast.lines.length && textarea.value.trim()) || (!S.cast.edited && S.cast.src !== textarea.value))) parseNow(true); else if (cast) renderCast();
    }

    /* -------- delivery sliders -------- */
    const speedSlider = slider({
      label: 'Speed', min: 0.5, max: 2, step: 0.01, decimals: 2, suffix: '×', nudge: 0.1, defaultValue: 1, value: S.speed,
      labelStep: 0.1, majorStep: 0.5, onInput: v => { S.speed = v; paintCounter(); },
    });
    const pitchSlider = slider({
      label: 'Pitch', min: -6, max: 6, step: 0.1, decimals: 1, suffix: 'st', nudge: 0.5, defaultValue: 0, value: S.pitch,
      labelStep: 1, majorStep: 3, formatTick: v => (v > 0 ? `+${v}` : String(v)), onInput: v => { S.pitch = v; },
      hint: 'Semitones. Small moves (±1) sound most natural.',
    });
    const saveX = () => save('osr-xopts', JSON.stringify(S.xopts));
    const customTg = toggle({ label: 'Set the pauses myself', checked: S.xopts.custom, onChange: v => { S.xopts.custom = v; saveX(); pauseBox.hidden = !v; } });
    const sentSl = slider({ label: 'Pause after a sentence', min: 0, max: 2, step: 0.05, decimals: 2, suffix: 's', nudge: 0.05, defaultValue: 0.45, value: S.xopts.sentence, labelStep: 0.5, majorStep: 0.5, onInput: v => { S.xopts.sentence = v; saveX(); } });
    const paraSl = slider({ label: 'Pause after a paragraph', min: 0, max: 4, step: 0.1, decimals: 1, suffix: 's', nudge: 0.1, defaultValue: 1, value: S.xopts.paragraph, labelStep: 1, majorStep: 1, onInput: v => { S.xopts.paragraph = v; saveX(); } });
    const insertRow = h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Insert a pause at the cursor'),
      h('div', { style: 'display:flex;flex-wrap:wrap;gap:8px' }, [0.3, 0.6, 1, 2].map(sec => {
        const b = h('button', { type: 'button', class: 'chip' }, `${sec} s`);
        b.addEventListener('click', () => {
          const ta = document.getElementById('text'); if (!ta) return;
          const tag = ` [pause ${sec}s] `, a = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? a;
          ta.value = ta.value.slice(0, a) + tag + ta.value.slice(e); ta.selectionStart = ta.selectionEnd = a + tag.length;
          ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus();
        });
        return b;
      })));
    const autotagTg = toggle({
      label: 'Auto-tag emotions & delivery (ElevenLabs-style)',
      checked: S.autotag,
      onChange: v => { S.autotag = v; save('osr-autotag2', v ? '1' : '0'); },
    });
    const tagNowBtn = h('button', { type: 'button', class: 'btn small' }, 'Auto-tag script in box');
    tagNowBtn.addEventListener('click', async () => {
      const raw = textarea.value.trim();
      if (!raw) { toast('Paste or type a script first.'); textarea.focus(); return; }
      tagNowBtn.disabled = true;
      const prevLabel = tagNowBtn.textContent;
      tagNowBtn.textContent = 'Tagging…';
      try {
        const r = await fetch('/autotag', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: raw, emotion: S.emotion }),
          signal: ctx.signal,
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'Auto-tagging failed.');
        setText(j.text);
        toast('Added natural [emotion] cues to your script.');
      } catch (e) { if (!isAbort(e)) toast(e.message || 'Could not auto-tag.', 'error'); }
      finally { tagNowBtn.disabled = false; tagNowBtn.textContent = prevLabel; }
    });
    const fishTagChips = h('div', { class: 'field' },
      h('div', { class: 'field-label' }, 'Insert emotion / cue at cursor'),
      h('div', { style: 'display:flex;flex-wrap:wrap;gap:6px' },
        ['[warmly]', '[excited]', '[whispers softly]', '[curious]', '[dramatic]', '[sighs]', '[chuckles]', '[pause]'].map(tag => {
          const b = h('button', { type: 'button', class: 'chip' }, tag);
          b.addEventListener('click', () => {
            const ta = document.getElementById('text'); if (!ta) return;
            const ins = `${tag} `, a = ta.selectionStart ?? ta.value.length, e = ta.selectionEnd ?? a;
            ta.value = ta.value.slice(0, a) + ins + ta.value.slice(e);
            ta.selectionStart = ta.selectionEnd = a + ins.length;
            ta.dispatchEvent(new Event('input', { bubbles: true })); ta.focus();
          });
          return b;
        })));
    const xOptsField = h('div', { class: 'stack' },
      h('div', { class: 'field-label' }, 'Auto-Tagging'),
      autotagTg.el,
      h('div', { class: 'field-hint' }, 'Automatically adds Fish S3 [emotion] cues for questions, suspense, warmth, and emphasis during generation.'),
      h('div', { class: 'row-gap' }, tagNowBtn),
      fishTagChips);
    const styleSlot = h('div', { class: 'field' });
    function syncFish() { /* Fish Audio S3 Pro is the active engine; style & auto-tag stay visible */ }
    function renderStyle() {
      const list = S.info?.emotions || [];
      styleSlot.replaceChildren();
      if (!list.length) return;
      if (!list.some(e => e.id === S.emotion)) S.emotion = list[0].id;
      const sel = selectBox({ label: 'Speaking style', options: list.map(e => ({ value: e.id, label: e.label })), value: S.emotion, onChange: v => { S.emotion = v; save('osr-emotion', v); } });
      styleSlot.append(h('div', { class: 'field-label' }, 'Speaking style'), sel.el,
        h('div', { class: 'field-hint' }, 'Sets the overall Fish Audio S3 delivery mood. Works with Auto-Tagging and inline [bracket] cues.'));
    }
    const qualSlot = h('div', { class: 'field' });
    const xSlot = h('section', { class: 'card stack', hidden: true });
    const isX = () => !!selectedVoice()?.expressive;
    /* -------- saved takes -------- */
    const historyCard = h('section', { class: 'card stack' });
    let hAudio = null;
    async function renderHistory() {
      const takes = await listTakes();
      historyCard.hidden = !takes.length;
      if (!takes.length) return;
      const fmt = t => new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      const rows = takes.map(t => {
        const play = h('button', { type: 'button', class: 'icon-btn', title: 'Play', 'aria-label': 'Play this take' }, icon('play', 14));
        play.addEventListener('click', async () => {
          hAudio?.pause(); const rec = await getTake(t.id); if (!rec) return;
          const url = URL.createObjectURL(rec.blob); hAudio = new Audio(url); hAudio.play(); hAudio.onended = () => URL.revokeObjectURL(url);
        });
        const dl = h('button', { type: 'button', class: 'icon-btn', title: 'Download', 'aria-label': 'Download this take' }, icon('download', 14));
        dl.addEventListener('click', async () => { const rec = await getTake(t.id); if (rec) downloadBlob(rec.blob, `voiceover-${stamp()}.wav`); });
        const use = h('button', { type: 'button', class: 'icon-btn', title: 'Put this text back in the box', 'aria-label': 'Reuse this text' }, icon('file', 14));
        use.addEventListener('click', () => { textarea.value = t.text; S.text = t.text; save('osr-text', t.text); paintCounter(); fit(); toast('Text restored.'); });
        const star = h('button', { type: 'button', class: 'icon-btn', title: t.starred ? 'Starred: never removed' : 'Star to keep forever', 'aria-pressed': String(!!t.starred), 'aria-label': 'Star' }, t.starred ? '★' : '☆');
        star.addEventListener('click', async () => { await setStar(t.id, !t.starred); renderHistory(); });
        const del = h('button', { type: 'button', class: 'icon-btn', title: 'Delete', 'aria-label': 'Delete this take' }, icon('trash', 14));
        del.addEventListener('click', async () => { await deleteTake(t.id); renderHistory(); });
        return h('div', { class: 'take' },
          h('div', { class: 'take-main' }, h('div', { class: 'take-text' }, t.text.replace(/\s+/g, ' ').slice(0, 70) || '(empty)'),
            h('div', { class: 'field-hint keep' }, `${fmt(t.ts)} · ${fmtTime(t.seconds)} · ${t.voiceName}`)),
          h('div', { class: 'take-actions' }, play, dl, use, star, del));
      });
      const keepSel = selectBox({ label: 'Takes to keep', options: [['10', '10'], ['40', '40'], ['100', '100'], ['0', 'Everything']].map(([value, label]) => ({ value, label })), value: load('osr-keep', '40'), onChange: v => { save('osr-keep', v); prune(Number(v)).then(renderHistory); } });
      historyCard.replaceChildren(h('div', { class: 'card-head' }, h('h2', null, 'Your takes')), ...rows,
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Takes to keep (starred ones always stay)'), keepSel.el));
    }
    ui.renderHistory = renderHistory;
    renderHistory();

    /* -------- voice designer: make a new voice on the spot -------- */
    const D = { a: 'am_michael', b: 'bm_george', mix: 0.3, pitch: -1.5, warm: 3, bright: 0, speed: 0.97, name: '' };
    const designer = h('section', { class: 'card stack', hidden: true });
    let dAudio = null, dBusy = false, dOpen = false;
    const pitchWord = p => (p <= -3 ? 'Low' : p <= -1 ? 'Mid to moderately low' : p < 1 ? 'Mid' : p < 3 ? 'Mid to moderately high' : 'High');
    const toneWord = (w, b) => (w - b >= 4 ? 'Warm, dark, full' : w >= 2 && b < 3 ? 'Warm, clear, grounded' : b >= 3 ? 'Bright, crisp, airy' : 'Balanced, neutral');
    const paceWord = sp => (sp <= 0.92 ? 'Slow, deliberate' : sp >= 1.08 ? 'Brisk, energetic' : 'Conversational, controlled');
    function applyDescription(txt) {
      const t = ` ${txt.toLowerCase()} `, has = (...ws) => ws.some(w => t.includes(w));
      const male = has(' male', ' man', ' boy', ' guy', ' he ', 'masculine'), female = has('female', 'woman', ' girl', ' lady', ' she ', 'feminine');
      const brit = has('british', ' uk ', 'london');
      const av = (id, fb) => (S.voices?.some(v => v.id === id) ? id : fb);
      if (female && !male) { D.a = av(brit ? 'bf_emma' : 'af_heart', D.a); D.b = av(brit ? 'bf_isabella' : 'af_bella', D.a); }
      else if (male || has('narrator', 'documentary', 'deep')) { D.a = av(brit ? 'bm_george' : 'am_michael', D.a); D.b = av(brit ? 'bm_lewis' : 'am_fenrir', D.a); }
      D.mix = 0.3; D.pitch = 0; D.warm = 0; D.bright = 0; D.speed = 1;
      if (has('deep', 'low', 'bass', 'baritone', 'gravel')) D.pitch -= 2.5;
      if (has('high', 'squeaky', 'light voice', 'bright voice')) D.pitch += 2;
      if (has('young', 'teen', 'kid', 'child')) { D.pitch += 2; D.speed *= 1.05; }
      if (has('old', 'elderly', 'grand', 'wise', 'aged')) { D.pitch -= 1.5; D.warm += 2; D.speed *= 0.92; }
      if (has('warm', 'friendly', 'cozy', 'documentary', 'narrator', 'soothing')) D.warm += 3.5;
      if (has('bright', 'crisp', 'clear', 'sharp', 'airy')) D.bright += 3;
      if (has('dark', 'dull', 'muffled', 'moody')) D.bright -= 3;
      if (has('fast', 'energetic', 'excited', 'lively', 'brisk')) D.speed *= 1.1;
      if (has('slow', 'calm', 'relaxed', 'deliberate', 'sleepy')) D.speed *= 0.92;
      if (has('narrator', 'documentary')) D.pitch -= 1;
      D.pitch = Math.max(-6, Math.min(6, D.pitch)); D.speed = Math.max(0.7, Math.min(1.4, D.speed));
    }
    const rnd = (a, b) => a + Math.random() * (b - a);
    function surprise() {
      const en = (S.voices || []).filter(v => !v.expressive && /^(af|am|bf|bm)_/.test(v.id));
      const male = D.a.startsWith('am') || D.a.startsWith('bm');
      const pool = en.filter(v => (v.id[1] === 'm') === male);
      const pick = () => (pool[Math.floor(Math.random() * pool.length)] || en[0] || { id: D.a }).id;
      D.a = pick(); D.b = pick(); D.mix = rnd(0.15, 0.7); D.pitch = +(rnd(-3, 2)).toFixed(1); D.warm = +(rnd(-1, 5)).toFixed(1); D.bright = +(rnd(-2, 4)).toFixed(1); D.speed = +(rnd(0.92, 1.1)).toFixed(2);
    }
    async function hear() {
      if (dBusy) return; dBusy = true; renderDesigner();
      try {
        const r = await fetch('/design/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(D) });
        if (!r.ok) throw new Error((await r.json()).error || 'Preview failed.');
        const url = URL.createObjectURL(await r.blob());
        dAudio?.pause(); dAudio = new Audio(url); dAudio.play(); dAudio.onended = () => URL.revokeObjectURL(url);
      } catch (e) { toast(e.message, 'error'); }
      dBusy = false; renderDesigner();
    }
    async function createVoice() {
      if (dBusy) return; dBusy = true; renderDesigner();
      try {
        const name = (D.name || '').trim() || `Voice ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        const r = await fetch('/design/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...D, name }) });
        const j = await r.json(); if (!r.ok) throw new Error(j.error || 'Could not create the voice.');
        const vr = await fetch('/voices'); S.voices = await vr.json(); S.voiceId = j.id; save('osr-voice', j.id); renderVoices();
        toast(`“${name}” is ready and selected. Press Generate.`);
      } catch (e) { toast(e.message, 'error'); }
      dBusy = false; renderDesigner(); renderExpressive();
    }
    function renderDesigner() {
      const x = S.info?.expressive;
      designer.hidden = !(x?.installed && x.status === 'ready');
      if (designer.hidden) return;
      const en = (S.voices || []).filter(v => !v.expressive && /^(af|am|bf|bm)_/.test(v.id));
      const opt = (cur, cb, label) => { const sel = selectBox({ label, options: en.map(v => ({ value: v.id, label: `${v.name} · ${v.accent} · ${v.gender}` })), value: cur, onChange: cb }); return h('div', { class: 'field' }, h('div', { class: 'field-label' }, label), sel.el); };
      const sl = (label, key, min, max, step, dec, suf, def) => slider({ label, min, max, step, decimals: dec, suffix: suf, nudge: step, defaultValue: def, value: D[key], labelStep: (max - min) / 4, majorStep: (max - min) / 4, onInput: v => { D[key] = v; refreshSummary(); } }).el;
      const desc = h('input', { type: 'text', class: 'field-input', placeholder: 'e.g. warm deep male documentary narrator, calm', 'aria-label': 'Describe the voice' });
      const apply = h('button', { type: 'button', class: 'btn' }, 'Set from description');
      apply.addEventListener('click', () => { applyDescription(desc.value); renderDesigner(); });
      const sum = h('div', { class: 'voice-summary' });
      function refreshSummary() {
        const male = D.a.startsWith('am') || D.a.startsWith('bm'), brit = D.a.startsWith('b');
        sum.replaceChildren(
          h('div', { class: 'field-label' }, `${male ? 'Male' : 'Female'}-presenting voice · ${brit ? 'British' : 'American'} English`),
          h('div', { class: 'field-hint keep' }, `Pitch: ${pitchWord(D.pitch)} · Tone: ${toneWord(D.warm, D.bright)} · Delivery: ${paceWord(D.speed)}`));
      }
      refreshSummary();
      const nameIn = h('input', { type: 'text', class: 'field-input', placeholder: 'Name this voice (optional)', value: D.name, 'aria-label': 'Voice name', maxlength: '40' });
      nameIn.addEventListener('input', () => { D.name = nameIn.value; });
      const hearB = h('button', { type: 'button', class: 'btn', disabled: dBusy }, icon('play', 14), 'Hear it');
      const surpB = h('button', { type: 'button', class: 'btn', disabled: dBusy }, 'Surprise me');
      const makeB = h('button', { type: 'button', class: 'btn primary', disabled: dBusy }, dBusy ? 'Working…' : 'Create & use this voice');
      hearB.addEventListener('click', hear); surpB.addEventListener('click', () => { surprise(); renderDesigner(); hear(); }); makeB.addEventListener('click', createVoice);
      const body = h('div', { class: 'stack' },
        h('div', { class: 'field-hint' }, 'Describe it or set it by hand. Hear a quick preview, then create it: the expressive voice will speak in it, with all its feeling. Make as many as you like.'),
        h('div', { class: 'field' }, desc, apply), sum,
        opt(D.a, v => { D.a = v; refreshSummary(); }, 'Base voice'), opt(D.b, v => { D.b = v; }, 'Blend with'),
        sl('Blend amount', 'mix', 0, 1, 0.05, 2, '', 0.3), sl('Pitch', 'pitch', -6, 6, 0.1, 1, 'st', 0), sl('Warmth', 'warm', -6, 6, 0.5, 1, 'dB', 0),
        sl('Brightness', 'bright', -6, 6, 0.5, 1, 'dB', 0), sl('Speaking pace', 'speed', 0.7, 1.4, 0.01, 2, '×', 1),
        nameIn, h('div', { class: 'tool-actions' }, hearB, surpB, makeB));
      body.hidden = !dOpen;
      const head = h('button', { type: 'button', class: 'disc-btn big', 'aria-expanded': String(dOpen) }, h('h2', null, 'Create a new voice'), icon('chevronDown', 16));
      head.addEventListener('click', () => { dOpen = body.hidden; head.setAttribute('aria-expanded', String(dOpen)); designer.classList.toggle('open', dOpen); setOpen(body, dOpen); });
      designer.classList.toggle('open', dOpen);
      designer.replaceChildren(head, body);
    }
    function renderExpressive() { designer.hidden = true; xSlot.hidden = true; }
    function renderQuality() { renderExpressive(); if (studioNote) studioNote.textContent = ''; }
    const tuneCard = h('section', { class: 'card' },
      h('div', { class: 'card-head' }, h('h2', null, 'Delivery')),
      h('div', { class: 'sliders' }, styleSlot, speedSlider.el, pitchSlider.el, xOptsField));

    /* -------- player dock -------- */
    const dock = h('section', { class: 'dock card', hidden: true, 'aria-label': 'Playback' });
    const playerSlot = h('div', { class: 'player-slot' });
    const statusLine = h('div', { class: 'dock-status', role: 'status' });
    const bar = progress();
    const dlBar = h('div', { class: 'dock-actions' });
    const alertSlot = h('div', { class: 'alert-slot' });
    dock.append(playerSlot, statusLine, bar.el, alertSlot, dlBar);
    let playerRun = null, dlBusy = false;

    /** All finished pieces joined into one signal, with the optional studio polish. */
    async function finalAudio(run) {
      const parts = run.engine.clips.map(c => c.buffer.getChannelData(0));
      const all = joinWithCrossfade(parts, run.engine.sampleRate);
      if (!S.polish) return { channels: [all], sampleRate: run.engine.sampleRate };
      return polishVoice([all], run.engine.sampleRate);
    }
    async function downloadWav(btn) {
      const run = S.run;
      if (!run || dlBusy) return;
      dlBusy = true; btn.disabled = true;
      const old = btn.lastChild.textContent;
      btn.lastChild.textContent = 'Preparing…';
      try {
        const { channels, sampleRate } = await finalAudio(run);
        const wav = await encodeWav(channels, sampleRate, { signal: ctx.signal });
        downloadBlob(wav, `om-sai-raam-${run.voiceName.toLowerCase()}-${stamp()}.wav`);
      } catch (e) { if (!isAbort(e)) toast(e.message || 'Could not build the WAV file.', 'error'); }
      finally { dlBusy = false; btn.disabled = false; btn.lastChild.textContent = old; }
    }

    async function downloadMp3(btn) {
      const run = S.run;
      if (!run || dlBusy) return;
      const name = `om-sai-raam-${run.voiceName.toLowerCase()}-${stamp()}.mp3`;
      if (run.mime.includes('mpeg')) { downloadBlob(new Blob(run.blobs, { type: 'audio/mpeg' }), name); return; }
      dlBusy = true; btn.disabled = true;
      const old = btn.lastChild.textContent;
      try {
        const { channels, sampleRate } = await finalAudio(run);
        btn.lastChild.textContent = 'Encoding… 0%';
        const blob = await encodeMp3(channels, sampleRate, 256, { signal: ctx.signal, onProgress: f => { btn.lastChild.textContent = `Encoding… ${Math.round(f * 100)}%`; } });
        downloadBlob(blob, name);
      } catch (e) { if (!isAbort(e)) toast(`${e.message || 'Could not build the MP3.'} The WAV download always works.`, 'error', 6000); }
      finally { dlBusy = false; btn.disabled = false; btn.lastChild.textContent = old; }
    }

    ui.renderRun = function renderRun() {
      const run = S.run;
      const running = !!run && run.state === 'running';
      generateBtn.hidden = running; cancelBtn.hidden = !running;
      generateBtn.disabled = false;
      dock.hidden = !run;
      if (!run) return;

      if (playerRun !== run) {
        ui.player?.destroy();
        ui.player = createPlayer(run.engine, { label: 'Audio player' });
        playerSlot.replaceChildren(ui.player.el);
        playerRun = run;
        alertSlot.replaceChildren(); dlBar.replaceChildren();
      }
      const label = 'Full audio';
      let text = '';
      if (run.state === 'running') {
        text = `Generating part ${Math.min(run.done + 1, run.total)} of ${run.total} · ${fmtTime(run.engine.duration)} ready`;
        bar.set(run.done / run.total, '');
      } else {
        bar.hide();
        const took = (run.tookMs / 1000).toFixed(1);
        if (run.state === 'done') text = `${label} ready · ${fmtTime(run.engine.duration)} · ${run.total} part${run.total > 1 ? 's' : ''} · ${run.voiceName === 'characters' ? 'Several characters' : voiceLabel(S.voices?.find(v => v.id === run.voice) || { name: run.voiceName, accent: '', gender: '' }).replace(/ · +·/g, ' ·')} · ${took}s`;
        else if (run.state === 'cancelled') text = `Cancelled · ${run.done} of ${run.total} part${run.total > 1 ? 's' : ''} generated`;
        else text = `Stopped · ${run.done} of ${run.total} part${run.total > 1 ? 's' : ''} generated`;
      }
      statusLine.textContent = text;

      alertSlot.replaceChildren();
      if (run.state === 'error') {
        const again = h('button', { type: 'button', class: 'btn small' }, 'Try again');
        again.addEventListener('click', () => startRun(run.kind));
        alertSlot.append(h('div', { class: 'notice error', role: 'alert' }, icon('alert', 18), h('div', null, `Generation failed: ${run.error}`), again));
      }

      // downloads: whenever there is audio and no generation in flight (preview is not offered)
      const canDownload = run.kind === 'full' && run.state !== 'running' && run.done > 0;
      const dlKey = `${run.id}:${run.state}:${run.done}`;
      if (dlBar.dataset.key !== dlKey) {
        dlBar.dataset.key = dlKey;
        dlBar.replaceChildren();
        if (canDownload) {
          const partial = run.done < run.total;
          const mp3 = h('button', { type: 'button', class: 'btn primary' }, icon('download', 16), h('span', null, `Download MP3${partial ? ' (partial)' : ''}`));
          mp3.addEventListener('click', () => downloadMp3(mp3));
          const wav = h('button', { type: 'button', class: 'btn' }, icon('download', 16), h('span', null, 'Download WAV'));
          wav.addEventListener('click', () => downloadWav(wav));
          dlBar.append(mp3, wav);
        }
      }
    };
    ui.focusText = () => textarea.focus();

    ctx.keepAlive(() => S.run?.state === 'running' || !!S.cast.job);
    ctx.onPark(() => S.run?.engine.pause());
    /* -------- assemble page -------- */
    ctx.root.append(h('section', { class: 'page ws' },
      h('header', { class: 'hero' },
        h('h1', null, 'Give your words a voice.'),
        h('p', { class: 'lede' }, 'Paste up to 35,000 characters, choose a voice, and listen while your audio is being created.')),
      h('div', { class: 'workspace' },
        h('div', { class: 'ws-main' }, composer, linesCard, dock),
        h('aside', { class: 'ws-side' }, modeCard, castCard, voiceCard, tuneCard, historyCard))));

    paintCounter();
    requestAnimationFrame(fit);
    ui.renderRun();
    renderStyle(); renderQuality();
    if (S.voices) { renderVoices(); loadInfoQuiet(); } else loadVoices();
    applyMode();

    ctx.onCleanup(() => {
      clearTimeout(saveTimer);
      save('osr-text', S.text);
      ui.player?.destroy();
      if (S.run) S.run.engine.pause();     // never keep talking on another page
      if (S.ui === ui) S.ui = null;
    });
  },
};
