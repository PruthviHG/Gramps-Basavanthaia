import { createEngine, loadFont } from './engine.js';
import { exportVideo, PRESETS, dims, supportsWebCodecs } from './exporter.js';
import { buildSong, groupsFromTimeline, defaultCount, defaultPart, fromMarbleFile, COLOURS } from './song.js';
import { SHAPES } from './scene.js';

const $ = (s, r = document) => r.querySelector(s);
function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) { if (v == null || v === false) continue; if (k === 'class') e.className = v; else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else e.setAttribute(k, v === true ? '' : v); }
  for (const k of kids.flat()) if (k != null && k !== false) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
}
const store = { get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private window */ } } };
const KEY = 'mvm-1';
const st = Object.assign({ title: '', versus: { on: false, A: 'TEAM A', B: 'TEAM B' }, parts: [], out: { aspect: '9:16', res: '1080p30', codec: 'compat', mbps: 0 } }, store.get(KEY, {}));
let base = null, seconds = 0, nParts = 1, timeline = null, audioBlob = null, audioUrl = null, engine = null, dirty = true, tab = 'look', timer = 0;
const audio = new Audio(); audio.preload = 'auto';
const PREVIEW_SHORT = 540, previewDims = () => dims(PREVIEW_SHORT, st.out.aspect);
const save = () => store.set(KEY, st);
const stat = (t) => { statusEl.textContent = t; };

// ------------------------------------------------------------- engine
const song = () => buildSong(base, st.parts, seconds);
function makeEngine() {
  if (!base) return; const [w, hh] = previewDims();
  if (engine) { engine.dispose(); engine.out.remove(); }
  engine = createEngine({ song: song(), title: st.title, versus: st.versus, width: w, height: hh, msaa: 2 }); engine.out.className = 'mv-view'; engine.out.addEventListener('click', () => playBtn.click());
  frame.insertBefore(engine.out, emptyEl); emptyEl.hidden = true; scrub.max = engine.duration; dirty = true;
}
function rebuildSoon() { clearTimeout(timer); timer = setTimeout(makeEngine, 250); }
function metaChanged() { save(); if (engine) { engine.setMeta({ title: st.title, versus: st.versus }); dirty = true; } }
let actx = null; const outLat = () => { try { actx ||= new AudioContext(); return (actx.outputLatency || 0) + (actx.baseLatency || 0); } catch { return 0; } };
function loop() {
  requestAnimationFrame(loop); if (!engine) return;
  const playing = !audio.paused && !audio.ended;
  if (playing) { scrub.value = audio.currentTime; if (audio.currentTime >= engine.duration) { audio.pause(); playBtn.textContent = 'Play'; } }
  if (playing || dirty) { dirty = false; const t = playing ? Math.max(0, audio.currentTime - outLat()) : +scrub.value; try { engine.frame(t); } catch (e) { console.error(e); } clock.textContent = `${(+scrub.value).toFixed(1)} / ${engine.duration.toFixed(1)} s`; }
}

// ------------------------------------------------------------- song
const statusEl = h('div', { class: 'mv-note' });
const fileName = h('span', { class: 'mv-fn' }, 'No song chosen');
const fileIn = h('input', { type: 'file', accept: 'audio/*,video/*', hidden: true, onchange: () => { fileName.textContent = fileIn.files[0]?.name || 'No song chosen'; } });
const startIn = h('input', { type: 'number', value: 0, min: 0, step: 1, class: 'mv-num' }), lenIn = h('input', { type: 'number', value: 30, min: 5, max: 120, step: 1, class: 'mv-num' });
function setAudio(blob) { audioBlob = blob; if (audioUrl) URL.revokeObjectURL(audioUrl); audioUrl = URL.createObjectURL(blob); audio.src = audioUrl; audio.currentTime = 0; scrub.value = 0; playBtn.textContent = 'Play'; }
function fitParts() { while (st.parts.length < base.length) st.parts.push(defaultPart(st.parts.length, st.versus.on)); st.parts.length = base.length; }
async function useDemo() {
  stat('Loading the demo…'); await loadFont();
  const [j, blob] = await Promise.all([fetch('/static/mv/demo.json').then((r) => r.json()), fetch('/static/mv/demo.mp3').then((r) => r.blob())]);
  const d = fromMarbleFile(j); base = d.base; seconds = d.seconds; timeline = null; nParts = base.length; st.parts = d.parts; st.title = d.title; st.versus = d.versus;
  setAudio(blob); stat(`Demo: ${base.reduce((n, g) => n + g.notes.length, 0)} notes in ${base.length} parts, ${seconds.toFixed(1)} s`); save(); renderAll(); makeEngine();
}
function useTimeline(tl, blob, name) {
  timeline = tl; seconds = tl.duration; nParts = defaultCount(tl); base = groupsFromTimeline(tl, nParts); st.parts = st.parts.slice(0, base.length); fitParts();
  if (!st.title || st.title === 'Classics or Nursery?') st.title = name.replace(/\.[^.]+$/, '').replace(/^[0-9a-f]{8}-/, '').replace(/[_]+/g, ' ').trim().slice(0, 40);
  setAudio(blob); stat(`${name}: ${base.reduce((n, g) => n + g.notes.length, 0)} notes in ${base.length} parts, ${tl.duration.toFixed(1)} s`); save(); renderAll(); makeEngine();
}
function repart(n) { nParts = n; if (timeline) { base = groupsFromTimeline(timeline, n); fitParts(); save(); renderAll(); rebuildSoon(); } }
async function analyze() {
  const f = fileIn.files[0]; if (!f) { stat('Choose a song first.'); return; }
  const ok = await (await fetch('/mv/status')).json().catch(() => ({}));
  if (!ok.librosa) { stat('The analysis needs the librosa package. Close run.bat and start it again, it installs it.'); return; }
  const fd = new FormData(); fd.append('file', f); fd.append('start', startIn.value); fd.append('length', lenIn.value);
  analyzeBtn.disabled = true; stat('Uploading…');
  const r = await fetch('/mv/analyze', { method: 'POST', body: fd }).then((x) => x.json()).catch(() => ({ error: 'The server did not answer.' })); if (r.error) { stat(r.error); analyzeBtn.disabled = false; return; }
  for (;;) {
    await new Promise((res) => setTimeout(res, 700)); const j = await fetch('/mv/job/' + r.id).then((x) => x.json());
    if (j.state === 'error') { stat(j.error); break; }
    if (j.state === 'done') { await loadFont(); useTimeline(j.timeline, await fetch('/mv/clip/' + r.id).then((x) => x.blob()), f.name); break; }
    stat((j.stage || 'Working') + '…');
  }
  analyzeBtn.disabled = false;
}
const analyzeBtn = h('button', { class: 'btn primary', onclick: analyze }, 'Analyse song');

// ------------------------------------------------------------- panel
const lookEl = h('div', { class: 'mv-rows mv-look-panel' }), exportEl = h('div');
const sel = (opts, cur, cb, cls = '') => h('select', { class: cls, onchange: (e) => cb(e.target.value) }, opts.map(([v, l]) => h('option', { value: v, selected: v === cur }, l)));
function renderLook() {
  const parts = base ? st.parts.map((p, i) => h('div', { class: 'mv-part' },
    h('span', { class: 'mv-pn' }, String(i + 1)),
    h('input', { type: 'text', class: 'text-input', maxlength: 28, placeholder: 'Name (optional)', value: p.name, oninput: (e) => { p.name = e.target.value; save(); rebuildSoon(); } }),
    sel(Object.entries(SHAPES), p.shape, (v) => { p.shape = v; save(); rebuildSoon(); }),
    sel(Object.entries(COLOURS).map(([k, v]) => [k, v[1]]), p.colour, (v) => { p.colour = v; save(); rebuildSoon(); }),
    st.versus.on ? sel([['A', st.versus.A || 'A'], ['B', st.versus.B || 'B']], p.side, (v) => { p.side = v; save(); rebuildSoon(); }) : null)) : [];
  lookEl.replaceChildren(...[
    h('label', { class: 'mv-row mv-row2' }, h('span', { class: 'mv-lab' }, 'Title'), h('input', { type: 'text', class: 'text-input', maxlength: 40, value: st.title, placeholder: 'Shown at the top', oninput: (e) => { st.title = e.target.value; metaChanged(); } })),
    h('label', { class: 'mv-row mv-row2' }, h('span', { class: 'mv-lab' }, 'Two teams'), h('input', { type: 'checkbox', checked: st.versus.on, onchange: (e) => { st.versus.on = e.target.checked; for (const [i, p] of st.parts.entries()) p.side = e.target.checked ? (i % 2 ? 'B' : 'A') : 'A'; save(); renderLook(); rebuildSoon(); } })),
    st.versus.on ? h('div', { class: 'mv-teams' }, ['A', 'B'].map((s) => h('input', { type: 'text', class: 'text-input', maxlength: 14, value: st.versus[s], 'aria-label': 'Team ' + s, oninput: (e) => { st.versus[s] = e.target.value.toUpperCase(); metaChanged(); } }))) : null,
    base && timeline ? h('label', { class: 'mv-row mv-row2' }, h('span', { class: 'mv-lab' }, 'Parts'), sel([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [String(n), String(n)]), String(nParts), (v) => repart(+v))) : null,
    base ? h('div', { class: 'mv-parts' }, parts) : h('div', { class: 'mv-note' }, 'Choose a song, or use the demo, to set up the parts.')].filter(Boolean));
}
function renderExport() {
  const o = st.out, pre = PRESETS.find((p) => p.id === o.res) || PRESETS[1], [w, hh] = dims(pre.short, o.aspect), mbps = o.mbps || pre.mbps, dur = engine?.duration || 0, sz = (mbps * (o.codec === 'small' ? 0.65 : 1) * dur / 8).toFixed(0);
  const pick = (k, v) => () => { o[k] = v; if (k === 'res') o.mbps = 0; save(); if (k === 'aspect') { makeEngine(); } renderExport(); };
  const seg = (label, k, opts) => h('div', { class: 'mv-seg-wrap' }, h('div', { class: 'mv-lab' }, label), h('div', { class: 'mv-seg' }, opts.map(([v, l]) => h('button', { class: o[k] === v ? 'on' : '', onclick: pick(k, v) }, l))));
  exportEl.replaceChildren(
    seg('Shape', 'aspect', [['9:16', 'Reels 9:16'], ['16:9', 'Wide 16:9']]), seg('Quality', 'res', PRESETS.map((p) => [p.id, p.label])), seg('File', 'codec', [['compat', 'Works everywhere (H.264)'], ['small', 'Smaller file (H.265)']]),
    h('label', { class: 'mv-row' }, h('span', { class: 'mv-lab' }, 'Bitrate'), h('input', { type: 'range', min: 4, max: 120, step: 1, value: mbps, oninput: (e) => { o.mbps = +e.target.value; $('#mv-mb').textContent = e.target.value + ' Mbps'; save(); } }), h('span', { class: 'mv-val', id: 'mv-mb' }, mbps + ' Mbps')),
    h('div', { class: 'mv-note' }, `${w}×${hh} at ${pre.fps} fps, real pixels. About ${sz} MB for ${dur.toFixed(0)} s.`),
    ...(supportsWebCodecs() ? [] : [h('div', { class: 'mv-warn' }, 'This browser cannot export. Use Chrome, Edge or Brave.')]),
    h('button', { class: 'btn primary mv-go', disabled: !base || !supportsWebCodecs(), onclick: doExport }, 'Render video'), h('button', { class: 'btn', id: 'mv-cancel', hidden: true, onclick: () => abort?.abort() }, 'Cancel'), bar, expStat);
}
const expStat = h('div', { class: 'mv-note' }), bar = h('progress', { max: 1, value: 0, hidden: true }); let abort = null;
async function doExport() {
  const o = st.out, pre = PRESETS.find((p) => p.id === o.res) || PRESETS[1], [w, hh] = dims(pre.short, o.aspect);
  let handle = null; if (typeof showSaveFilePicker === 'function') try { handle = await showSaveFilePicker({ suggestedName: 'marble-video.mp4', types: [{ description: 'MP4 video', accept: { 'video/mp4': ['.mp4'] } }] }); } catch (e) { if (e.name === 'AbortError') return; }
  audio.pause(); playBtn.textContent = 'Play'; abort = new AbortController(); bar.hidden = false; $('#mv-cancel').hidden = false; $('.mv-go').disabled = true; bar.value = 0;
  try {
    const blob = await exportVideo({ song: song(), title: st.title, versus: st.versus, audio: audioBlob, W: w, H: hh, fps: pre.fps, mbps: o.mbps || pre.mbps, codec: o.codec, handle, signal: abort.signal, onProgress: (p) => { bar.value = p.n / p.N; expStat.textContent = `Frame ${p.n} of ${p.N} · ${p.fps.toFixed(1)} frames/s · about ${Math.ceil(p.eta)} s left`; } });
    if (blob) h('a', { href: URL.createObjectURL(blob), download: 'marble-video.mp4' }).click();
    expStat.textContent = 'Done. The video is saved' + (handle ? ' where you chose.' : ' to your downloads.');
  } catch (e) { expStat.textContent = e.name === 'AbortError' ? 'Cancelled.' : 'Could not render: ' + e.message; }
  bar.hidden = true; $('#mv-cancel').hidden = true; $('.mv-go').disabled = false; abort = null;
}

// ------------------------------------------------------------- page
const scrub = h('input', { type: 'range', min: 0, max: 30, step: 0.01, value: 0, class: 'mv-scrub', oninput: () => { audio.currentTime = +scrub.value; dirty = true; } });
const clock = h('span', { class: 'mv-clock' }, '0.0 / 0.0 s');
const playBtn = h('button', { class: 'btn primary', onclick: () => { if (!engine) return; if (audio.paused) { audio.currentTime = +scrub.value >= engine.duration - 0.1 ? 0 : +scrub.value; audio.play(); playBtn.textContent = 'Pause'; } else { audio.pause(); playBtn.textContent = 'Play'; } } }, 'Play');
const emptyEl = h('div', { class: 'mv-empty' }, 'Choose a song, or use the demo, to see the preview.'), frame = h('div', { class: 'mv-frame' }, emptyEl);
const tabs = h('div', { class: 'mv-tabs' }, [['look', 'Look'], ['export', 'Export']].map(([id, l]) => h('button', { 'data-t': id, class: id === tab ? 'on' : '', onclick: () => { tab = id; paintTabs(); } }, l)));
function paintTabs() { tabs.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.t === tab)); lookEl.hidden = tab !== 'look'; exportEl.hidden = tab !== 'export'; if (tab === 'export') renderExport(); }
function renderAll() { renderLook(); renderExport(); paintTabs(); }
document.getElementById('app').append(
  h('div', { class: 'mv-top' }, h('div', { class: 'mv-song' }, h('label', { class: 'btn' }, 'Choose a song', fileIn), fileName, h('label', { class: 'mv-in' }, 'from', startIn, 's'), h('label', { class: 'mv-in' }, 'for', lenIn, 's'), analyzeBtn, h('button', { class: 'btn', onclick: useDemo }, 'Use the demo song')), statusEl),
  h('div', { class: 'mv-main' }, h('div', { class: 'mv-stage' }, frame, h('div', { class: 'mv-bar' }, playBtn, scrub, clock)), h('aside', { class: 'mv-panel' }, tabs, lookEl, exportEl)));
renderAll(); loop();
audio.addEventListener('ended', () => { playBtn.textContent = 'Play'; });
// a small handle for automated rendering (the MCP server) and tests
window.__mv = { createEngine, exportVideo, buildSong, groupsFromTimeline, defaultCount, loadFont, st, useDemo, useTimeline, get engine() { return engine; }, setT: (t) => { scrub.value = t; dirty = true; } };
