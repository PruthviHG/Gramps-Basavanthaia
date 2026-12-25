// Professor: reads any text aloud like an audio book and shows the word being read, in large type.
// Click any word to continue from there. The voices are the same as in Text to Speech.
import { h, icon, toast, fmtTime, isAbort, abortError } from '../dom.js';
import { workspace, slider, segmented, selectBox, progress, notice, dropzone } from '../ui.js';
import { animate } from '../vendor/anime.esm.min.js';

const SIZES = [{ value: '34', label: 'Large' }, { value: '48', label: 'Very large' }, { value: '66', label: 'Huge' }];
const ABBR = /^(mr|mrs|ms|dr|prof|st|vs|etc|e\.g|i\.e|no|fig|inc|ltd|jr|sr)\.$/i;
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* ignore */ } },
};

/** Words with their position in the text, and the sentences / reading chunks they fall into. */
function prepare(raw) {
  const text = raw.replace(/\r/g, '').replace(/^[ \t]*#{1,6}[ \t]+/gm, '').replace(/^[ \t]*>[ \t]?/gm, '').replace(/[*_`~]+/g, '');
  const lines = text.split('\n'), words = [];
  lines.forEach((line, li) => {
    const toks = line.match(/\S+/g) || [];
    toks.forEach((t, i) => words.push({ t, line: li, endLine: i === toks.length - 1 }));
  });
  // sentences
  const sents = []; let cur = [];
  words.forEach((w, i) => {
    cur.push(i);
    const strong = /[.!?…।。！？]["'”’)\]]*$/.test(w.t) && !ABBR.test(w.t);
    if (strong || w.endLine) { sents.push(cur); cur = []; }
  });
  if (cur.length) sents.push(cur);
  // chunks of whole sentences: a small first one so speech starts quickly
  const chunks = []; let acc = [], len = 0;
  for (const s of sents) {
    const l = s.reduce((a, i) => a + words[i].t.length + 1, 0), lim = chunks.length === 0 ? 150 : 360;
    if (acc.length && len + l > lim) { chunks.push(acc); acc = []; len = 0; }
    acc = acc.concat(s); len += l;
    if (chunks.length === 0 && len >= 90) { chunks.push(acc); acc = []; len = 0; }
  }
  if (acc.length) chunks.push(acc);
  const sentStart = sents.map(s => s[0]);
  return { words, chunks: chunks.map(idx => ({ idx, text: idx.map((i, k) => words[i].t + (words[i].endLine && k < idx.length - 1 ? '\n' : ' ')).join('').trim() })), sentStart };
}

/** Where the voiced part of the audio starts and ends, and the quiet gaps inside it. */
function analyse(buf) {
  const d = buf.getChannelData(0), sr = buf.sampleRate, win = Math.max(1, Math.round(sr * 0.01)), n = Math.floor(d.length / win), rms = new Float32Array(n);
  let peak = 0;
  for (let i = 0; i < n; i++) { let s = 0; for (let j = i * win, e = j + win; j < e; j++) s += d[j] * d[j]; rms[i] = Math.sqrt(s / win); if (rms[i] > peak) peak = rms[i]; }
  const thr = Math.max(peak * 0.03, 0.002);
  let a = 0, b = n - 1;
  while (a < n && rms[a] < thr) a++;
  while (b > a && rms[b] < thr) b--;
  const gaps = []; let run = -1;
  for (let i = a; i <= b; i++) {
    if (rms[i] < thr) { if (run < 0) run = i; } else if (run >= 0) { if (i - run >= 15) gaps.push([run / 100, i / 100]); run = -1; }
  }
  return { t0: Math.max(0, a / 100 - 0.02), t1: Math.min(buf.duration, (b + 1) / 100 + 0.03), gaps };
}

const pauseWeight = t => (/[.!?…।。！？]["'”’)\]]*$/.test(t) ? 5 : /[;:—–]$/.test(t) ? 3.5 : /[,،、]["'”’)\]]*$/.test(t) ? 2.5 : 0);

/** Start time of every word of a chunk inside its audio. */
function timeline(words, idx, an) {
  const w = idx.map(i => Math.max(2, (words[i].t.match(/[\p{L}\p{N}]/gu) || []).length + 0.5)), p = idx.map((i, k) => pauseWeight(words[i].t) + (words[i].endLine ? 2 : 0));
  const strong = p.map((x, k) => (k < idx.length - 1 && x >= 2.5 ? k : -1)).filter(k => k >= 0);
  const out = new Array(idx.length);
  const spread = (from, to, t0, t1) => {            // words from..to (inclusive) share the time t0..t1 by weight (their pause counts, the last one's does not)
    let tot = 0; for (let k = from; k <= to; k++) tot += w[k] + (k < to ? p[k] : 0);
    let t = t0; for (let k = from; k <= to; k++) { out[k] = t; t += (t1 - t0) * (w[k] + (k < to ? p[k] : 0)) / (tot || 1); }
  };
  if (strong.length && an.gaps.length === strong.length) {         // the quiet gaps in the audio line up with the commas and full stops: use them
    let from = 0, t = an.t0;
    strong.forEach((k, j) => { spread(from, k, t, an.gaps[j][0]); from = k + 1; t = an.gaps[j][1]; });
    spread(from, idx.length - 1, t, an.t1);
  } else spread(0, idx.length - 1, an.t0, an.t1);
  return out;
}

export default {
  mount(ctx) {
    let voices = [], voiceId = store.get('osr-voice', ''), rate = Number(store.get('osr-prof-rate', '1')) || 1, size = store.get('osr-prof-size', '48');
    let doc = null, chunks = [], cur = -1, curChunk = -1, playing = false, ac = null, raf = 0, quality = 'fast', waiting = false, anim = null, ready = false;
    const audio = new Audio(); audio.preload = 'auto'; audio.preservesPitch = true;
    const actx = new (window.AudioContext || window.webkitAudioContext)();
    const rid = () => Math.random().toString(36).slice(2, 10);

    /* ---------- editing view */
    const ta = h('textarea', { class: 'textarea pf-input', id: 'pf-text', placeholder: 'Paste or type the text you want to study…', rows: 10, 'aria-label': 'Text to read' });
    ta.value = store.get('osr-prof-text', '');
    const zone = dropzone({ title: 'Drop a text file here, or click to choose', hint: 'TXT or Markdown. You can also paste text above.', accept: '.txt,.md,.markdown,text/plain,text/markdown', onFiles: async fs => { ta.value = await fs[0].text(); store.set('osr-prof-text', ta.value); paintStart(); } });
    const editCard = h('section', { class: 'card stack' }, ta, zone);
    const reader = h('div', { class: 'pf-reader', tabindex: 0, 'aria-label': 'Reading text' });
    const mark = h('div', { class: 'pf-mark', hidden: true });
    const readCard = h('section', { class: 'card pf-card', hidden: true }, reader);

    /* ---------- controls */
    const errorSlot = h('div'), status = h('div', { class: 'muted small', role: 'status' }), bar = h('div', { class: 'pf-bar' }, h('div', { class: 'pf-fill' }));
    const startBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('play', 16), 'Start reading');
    const playBtn = h('button', { type: 'button', class: 'btn primary', hidden: true }, icon('play', 16), 'Play');
    const prevBtn = h('button', { type: 'button', class: 'btn', hidden: true, title: 'Back one sentence' }, icon('chevronUp', 14), 'Back');
    const nextBtn = h('button', { type: 'button', class: 'btn', hidden: true, title: 'Next sentence' }, 'Next', icon('chevronDown', 14));
    const editBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('file', 14), 'Edit text');
    const voiceSlot = h('div', { class: 'field' });
    const RATES = [0.7, 0.8, 0.9, 1, 1.1, 1.25, 1.4, 1.6];
    if (!RATES.includes(rate)) rate = RATES.reduce((a, b) => (Math.abs(b - rate) < Math.abs(a - rate) ? b : a));
    const rateSel = selectBox({ label: 'Reading speed', options: RATES.map(v => ({ value: String(v), label: `${v}×` })), value: String(rate), onChange: v => { rate = Number(v); audio.playbackRate = rate; store.set('osr-prof-rate', String(rate)); } });
    const sizeSel = selectBox({ label: 'Text size', options: SIZES, value: size, onChange: v => { size = v; store.set('osr-prof-size', v); applySize(); if (cur >= 0) moveMark(cur, true); } });
    const applySize = () => reader.style.setProperty('--pf-size', `${size}px`);
    applySize();
    audio.playbackRate = rate;

    function paintStart() { startBtn.disabled = !ta.value.trim() || !ready; }
    ta.addEventListener('input', () => { store.set('osr-prof-text', ta.value); paintStart(); });

    /* ---------- voices */
    (async () => {
      try {
        const [v, i] = await Promise.all([fetch('/voices', { signal: ctx.signal }).then(r => r.json()), fetch('/info', { signal: ctx.signal }).then(r => r.json()).catch(() => ({}))]);
        voices = v; quality = i?.best?.status === 'ready' ? 'best' : 'fast';
        if (!voices.some(x => x.id === voiceId)) voiceId = voices[0]?.id || '';
        const sel = selectBox({ label: 'Voice', options: voices.map(x => ({ value: x.id, label: `${x.name}${x.accent ? ` · ${x.accent}` : ''}` })), value: voiceId, onChange: val => changeVoice(val) });
        voiceSlot.replaceChildren(h('div', { class: 'field-label' }, 'Voice'), sel.el);
        ready = voices.length > 0; paintStart();
        if (!ready) errorSlot.replaceChildren(notice('error', 'The voices are not ready yet. Wait a moment and reopen this tool.'));
      } catch (e) { if (!isAbort(e)) errorSlot.replaceChildren(notice('error', 'The voices could not be loaded.')); }
    })();
    function changeVoice(id) {
      voiceId = id; store.set('osr-voice', id);
      if (!doc) return;
      const at = Math.max(0, cur), was = playing;
      halt(); for (const c of chunks) { c.p = null; c.url && URL.revokeObjectURL(c.url); c.url = null; }
      if (was) startAt(at); else { cur = at; }
    }

    /* ---------- generating audio, one reading chunk at a time */
    function load(i) {
      const c = chunks[i]; if (!c) return Promise.resolve();
      if (c.p) return c.p;
      const myAc = ac;
      c.p = (async () => {
        let last;
        for (let a = 0; a < 3; a++) {
          if (myAc?.signal.aborted) throw abortError();
          try {
            const res = await fetch('/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: myAc?.signal,
              body: JSON.stringify({ text: c.text, voice: voiceId, speed: 1, pitch: 0, emotion: 'natural', quality, opts: { clean: true, verify: true, fast: false }, run: rid() }) });
            if (!res.ok) { let m = `Server error ${res.status}`; try { m = (await res.json()).error || m; } catch { /* */ } throw new Error(m); }
            const blob = await res.blob();
            if (blob.size < 200) throw new Error('The server returned empty audio.');
            const buf = await actx.decodeAudioData(await blob.arrayBuffer());
            c.an = analyse(buf); c.times = timeline(doc.words, c.idx, c.an); c.dur = buf.duration; c.url = URL.createObjectURL(blob);
            return;
          } catch (e) { if (isAbort(e) || myAc?.signal.aborted) throw abortError(); last = e; await new Promise(r => setTimeout(r, 500 * (a + 1))); }
        }
        throw last;
      })();
      c.p.catch(() => { c.p = null; });
      return c.p;
    }
    const ahead = i => { for (let k = i; k < Math.min(chunks.length, i + 3); k++) load(k).catch(() => {}); };

    /* ---------- playing */
    const chunkOf = w => chunks.findIndex(c => c.idx[0] <= w && c.idx[c.idx.length - 1] >= w);
    function halt() { ac?.abort(); ac = null; audio.pause(); cancelAnimationFrame(raf); raf = 0; playing = false; waiting = false; paintPlay(); }
    async function startAt(w) {
      if (!doc) return;
      w = Math.max(0, Math.min(doc.words.length - 1, w));
      ac?.abort(); ac = new AbortController(); audio.pause();
      const my = ac, ci = chunkOf(w); curChunk = ci; cur = w; moveMark(w, true); playing = true; waiting = true; paintPlay(); setStatus();
      try {
        ahead(ci); await load(ci);
        if (my.signal.aborted) return;
        const c = chunks[ci];
        audio.src = c.url; audio.playbackRate = rate;
        await new Promise(res => { if (audio.readyState >= 1) res(); else audio.addEventListener('loadedmetadata', res, { once: true }); });
        audio.currentTime = c.times[c.idx.indexOf(w)] ?? c.an.t0;
        await audio.play(); waiting = false; setStatus(); loop();
      } catch (e) {
        if (isAbort(e) || my.signal.aborted) return;
        halt(); errorSlot.replaceChildren(notice('error', e.message || 'Could not read this part.'));
      }
    }
    audio.addEventListener('ended', () => { if (playing) nextChunk(); });
    async function nextChunk() {
      const ni = curChunk + 1;
      if (ni >= chunks.length) { playing = false; paintPlay(); setStatus('Finished'); return; }
      startAt(chunks[ni].idx[0]);
    }
    function loop() {
      cancelAnimationFrame(raf);
      const step = () => {
        const c = chunks[curChunk];
        if (!playing || !c) return;
        const t = audio.currentTime;
        if (c.an && t >= c.an.t1 - 0.01 && !audio.paused) { /* the tail is silence: go on to the next part now */ if (curChunk + 1 < chunks.length && chunks[curChunk + 1].url) { nextChunk(); return; } }
        let k = c.idx.indexOf(cur); if (k < 0) k = 0;
        while (k + 1 < c.idx.length && t >= c.times[k + 1]) k++;
        while (k > 0 && t < c.times[k]) k--;
        const w = c.idx[k];
        if (w !== cur) { cur = w; moveMark(w, false); progressBar(); }
        raf = requestAnimationFrame(step);
      };
      raf = requestAnimationFrame(step);
    }
    function togglePlay() {
      if (!doc) return;
      if (playing && !audio.paused) { audio.pause(); cancelAnimationFrame(raf); playing = false; paintPlay(); setStatus('Paused'); return; }
      if (audio.src && audio.currentTime > 0 && !audio.ended && chunks[curChunk]?.url && chunkOf(cur) === curChunk) { playing = true; paintPlay(); audio.play().then(loop).catch(() => startAt(cur)); setStatus(); return; }
      startAt(cur < 0 || cur >= doc.words.length - 1 ? 0 : cur);
    }
    function skip(dir) {
      if (!doc) return;
      const s = doc.sentStart; let k = s.findIndex((x, i) => x <= cur && (i + 1 === s.length || s[i + 1] > cur));
      if (k < 0) k = 0;
      const target = dir < 0 ? (cur - s[k] > 2 ? s[k] : s[Math.max(0, k - 1)]) : s[Math.min(s.length - 1, k + 1)];
      startAt(target);
    }
    function paintPlay() {
      const on = playing && !audio.paused || (playing && waiting);
      playBtn.replaceChildren(icon(on ? 'stop' : 'play', 16), on ? 'Pause' : (cur > 0 ? 'Continue' : 'Play'));
    }
    function setStatus(msg) { status.textContent = msg ?? (waiting ? 'Getting the voice ready…' : ''); progressBar(); }
    function progressBar() { if (doc) { bar.firstChild.style.width = `${(Math.max(0, cur) + 1) / doc.words.length * 100}%`; } }

    /* ---------- the text on screen and the moving highlight */
    let spans = [];
    function show(raw) {
      doc = prepare(raw); chunks = doc.chunks.map(c => ({ ...c, p: null }));
      if (!doc.words.length) return false;
      reader.replaceChildren(mark); spans = [];
      let p = null, line = -1;
      doc.words.forEach((w, i) => {
        if (w.line !== line) { p = h('p', { class: 'pf-p' }); reader.append(p); line = w.line; }
        const s = h('span', { class: 'pf-w', dataset: { i } }, w.t); spans.push(s); p.append(s, ' ');
      });
      for (let l = 0; l < doc.words[doc.words.length - 1].line; l++) { /* blank lines are paragraph gaps through the p margins */ }
      return true;
    }
    reader.addEventListener('click', e => {
      const s = e.target.closest('.pf-w'); if (!s) return;
      if (getSelection().toString()) return;
      startAt(Number(s.dataset.i));
    });
    function moveMark(i, jump) {
      const s = spans[i]; if (!s) return;
      mark.hidden = false;
      const x = s.offsetLeft - 6, y = s.offsetTop - 3, w = s.offsetWidth + 12, hh = s.offsetHeight + 6;
      const sameLine = Math.abs(y - (mark._y ?? y)) < 4;
      anim?.pause();
      if (jump || !sameLine || !mark._ready) { mark.style.transform = `translate(${x}px, ${y}px)`; mark.style.width = `${w}px`; mark.style.height = `${hh}px`; }
      else anim = animate(mark, { translateX: x, translateY: y, width: w, height: hh, duration: 150, ease: 'outQuad' });
      mark._x = x; mark._y = y; mark._ready = true;
      spans.forEach((el, k) => el.classList.toggle('done', k < i));
      s.classList.add('now'); spans[mark._last]?.classList.remove('now'); mark._last = i;
      const box = reader, top = s.offsetTop, bot = top + s.offsetHeight;
      if (top < box.scrollTop + box.clientHeight * 0.18 || bot > box.scrollTop + box.clientHeight * 0.72) box.scrollTop = Math.max(0, top - box.clientHeight * 0.38);
    }

    /* ---------- screens */
    startBtn.addEventListener('click', () => {
      errorSlot.replaceChildren();
      if (!show(ta.value)) return;
      editCard.hidden = true; readCard.hidden = false; startBtn.hidden = true; for (const b of [playBtn, prevBtn, nextBtn, editBtn]) b.hidden = false;
      cur = 0; moveMark(0, true); progressBar(); startAt(0);
    });
    editBtn.addEventListener('click', () => {
      halt(); for (const c of chunks) c.url && URL.revokeObjectURL(c.url);
      doc = null; chunks = []; cur = curChunk = -1; readCard.hidden = true; editCard.hidden = false; startBtn.hidden = false; for (const b of [playBtn, prevBtn, nextBtn, editBtn]) b.hidden = true; status.textContent = ''; bar.firstChild.style.width = '0';
    });
    playBtn.addEventListener('click', togglePlay); prevBtn.addEventListener('click', () => skip(-1)); nextBtn.addEventListener('click', () => skip(1));
    bar.addEventListener('pointerdown', e => { if (!doc) return; const r = bar.getBoundingClientRect(); startAt(Math.floor((e.clientX - r.left) / r.width * doc.words.length)); });
    ctx.on(document, 'keydown', e => {
      if (!doc || e.target.closest?.('input,textarea,select,[contenteditable]') || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.code === 'Space') { e.preventDefault(); togglePlay(); } else if (e.key === 'ArrowRight') { skip(1); } else if (e.key === 'ArrowLeft') { skip(-1); }
    });
    audio.addEventListener('pause', paintPlay); audio.addEventListener('play', paintPlay);
    ctx.onCleanup(() => { halt(); for (const c of chunks) c.url && URL.revokeObjectURL(c.url); audio.removeAttribute('src'); actx.close?.().catch(() => {}); });
    ctx.keepAlive(() => playing);

    ctx.root.append(workspace({ title: 'Professor', subtitle: 'Reads your text aloud like an audio book and shows each word as it is spoken. Click any word to continue from there.',
      main: [editCard, readCard],
      side: [h('section', { class: 'card stack pf-set' }, voiceSlot, h('div', { class: 'pf-two' }, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Speed'), rateSel.el), h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Text'), sizeSel.el)),
        h('div', { class: 'tool-actions' }, startBtn, playBtn), h('div', { class: 'tool-actions pf-row' }, prevBtn, nextBtn, editBtn), bar, status, errorSlot)] }));
    paintStart(); paintPlay();
  },
};
