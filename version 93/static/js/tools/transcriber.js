// Audio transcriber with word-level and sentence-level timestamps.
// Runs Whisper in your browser (background worker). Nothing is uploaded; the model is
// downloaded once from a CDN and cached.
import { h, icon, toast, fmtTime, fmtBytes, clamp, isAbort } from '../dom.js';
import { workspace, slider, segmented, selectBox, toggle, progress, notice, dropzone, fileChip, openModal, numberField } from '../ui.js';
import { decodeFile, mixToMono, downloadBlob, baseName, MAX_DECODE_BYTES } from '../audio.js';
import { MediaEngine, createPlayer } from '../player.js';
import { visualBreaks, clock, LEVELS } from '../visual-breaks.js';
import { saveWork, loadWork, workKey } from '../store.js';
import { queueView, runQueue, openSink, uniqueBases } from '../batch.js';

export const MODELS = [
  { value: 'onnx-community/whisper-base_timestamped', label: 'Base — balanced, many languages (~80 MB)', en: false },
  { value: 'onnx-community/whisper-tiny.en_timestamped', label: 'Tiny — fastest, English only (~40 MB)', en: true },
  { value: 'onnx-community/whisper-small_timestamped', label: 'Small — most accurate, many languages (~250 MB)', en: false },
];
const LANGS = [
  ['auto', 'Detect automatically'], ['english', 'English'], ['hindi', 'Hindi'], ['telugu', 'Telugu'], ['tamil', 'Tamil'],
  ['kannada', 'Kannada'], ['marathi', 'Marathi'], ['bengali', 'Bengali'], ['urdu', 'Urdu'], ['spanish', 'Spanish'],
  ['french', 'French'], ['german', 'German'], ['portuguese', 'Portuguese'], ['italian', 'Italian'], ['arabic', 'Arabic'],
  ['chinese', 'Chinese'], ['japanese', 'Japanese'], ['korean', 'Korean'], ['russian', 'Russian'],
];

const LOCAL_LANGS = [
  ['auto', 'Detect automatically (handles mixed languages)'], ['hinglish', 'Hindi + English mixed — Roman letters (Hinglish)'], ['hindi-deva', 'Hindi + English mixed — Hindi script (देवनागरी)'],
  ['en', 'English'], ['hi', 'Hindi only'], ['te', 'Telugu'], ['ta', 'Tamil'], ['kn', 'Kannada'], ['ml', 'Malayalam'], ['mr', 'Marathi'], ['bn', 'Bengali'],
  ['gu', 'Gujarati'], ['pa', 'Punjabi'], ['ur', 'Urdu'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['pt', 'Portuguese'], ['it', 'Italian'],
  ['ar', 'Arabic'], ['zh', 'Chinese'], ['ja', 'Japanese'], ['ko', 'Korean'], ['ru', 'Russian'], ['tr', 'Turkish'], ['id', 'Indonesian'],
];

/* ------------------------------------------------------------------ pure helpers (also used by tests) */

const ABBREV = /^(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|no|fig|approx|inc|ltd|co)\.$/i;
const SENT_END = /[.!?…。！？।؟]["'”’)\]]*$/;

/** Group words into sentences: at sentence punctuation, long pauses, and an optional max length. */
export function groupSentences(words, { pause = 0, maxChars = 0 } = {}) {
  const rows = [];
  let from = 0, text = '';
  const push = to => {
    if (to > from) rows.push({ from, to, s: words[from].s, e: words[to - 1].e, text });
    from = to; text = '';
  };
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (maxChars > 0 && text && text.length + 1 + w.t.length > maxChars) push(i);
    text = text ? `${text} ${w.t}` : w.t;
    const next = words[i + 1];
    const endsSentence = SENT_END.test(w.t) && !ABBREV.test(w.t);
    const longPause = pause > 0 && next && next.s - w.e >= pause;
    if (endsSentence || longPause) push(i + 1);
  }
  push(words.length);
  return rows;
}

/** Re-split words into segments. Sets `b: true` on the first word of every segment. */
export function segmentWords(words, { sentence = true, pause = 1.5, maxWords = 0, maxChars = 0, maxDur = 0 } = {}) {
  let cnt = 0, chars = 0, start = 0;
  words.forEach((w, i) => {
    let brk = i === 0;
    if (!brk) {
      const p = words[i - 1];
      if (sentence && SENT_END.test(p.t) && !ABBREV.test(p.t)) brk = true;
      else if (pause > 0 && w.s - p.e >= pause) brk = true;
      else if (maxWords && cnt >= maxWords) brk = true;
      else if (maxChars && chars + 1 + w.t.length > maxChars) brk = true;
      else if (maxDur && w.e - words[start].s > maxDur) brk = true;
    }
    if (brk) { w.b = true; cnt = 0; chars = 0; start = i; } else delete w.b;
    cnt++; chars += (chars ? 1 : 0) + w.t.length;
  });
  return words;
}

/** Rows (segments) from the `b` flags. */
export function rowsFromFlags(words) {
  const rows = [];
  let from = 0;
  const push = to => { if (to > from) rows.push({ from, to, s: words[from].s, e: words[to - 1].e, text: words.slice(from, to).map(w => w.t).join(' ') }); from = to; };
  for (let i = 1; i < words.length; i++) if (words[i].b) push(i);
  push(words.length);
  return rows;
}

export function applyEdit(words, from, to, newText) {
  const toks = String(newText).replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const old = words.slice(from, to);
  if (!old.length) return false;
  if (old.map(w => w.t).join(' ') === toks.join(' ')) return false;
  if (!toks.length) { const nb = old[0].b; words.splice(from, to - from); if (nb && words[from]) words[from].b = true; return true; }
  if (toks.length === old.length) { old.forEach((w, i) => { w.t = toks[i]; }); return true; }
  const s = old[0].s, e = old[old.length - 1].e;
  const total = toks.reduce((a, t) => a + t.length + 1, 0);
  let cur = s;
  const fresh = toks.map(t => { const d = (e - s) * ((t.length + 1) / total); const w = { t, s: cur, e: cur + d }; cur += d; return w; });
  if (old[0].b) fresh[0].b = true;
  words.splice(from, to - from, ...fresh);
  return true;
}

const pad = (n, l = 2) => String(n).padStart(l, '0');
function stamp(t, sep) {
  t = Math.max(0, t);
  const ms = Math.round(t * 1000);
  return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${sep}${pad(ms % 1000, 3)}`;
}
export const toSrt = rows => rows.map((r, i) => `${i + 1}\n${stamp(r.s, ',')} --> ${stamp(Math.max(r.e, r.s + 0.05), ',')}\n${r.text}\n`).join('\n');
export const toVtt = rows => `WEBVTT\n\n${rows.map(r => `${stamp(r.s, '.')} --> ${stamp(Math.max(r.e, r.s + 0.05), '.')}\n${r.text}\n`).join('\n')}`;
export const toCsv = rows => `start,end,text\n${rows.map(r => `${Math.max(0, r.s).toFixed(3)},${Math.max(0, r.e).toFixed(3)},"${r.text.replace(/"/g, '""')}"`).join('\n')}\n`;

/* ---- minimal .docx (a zip of three XML parts, stored without compression) */
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc32 = u8 => { let c = 0xFFFFFFFF; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
export function zipStore(files) {
  const enc = new TextEncoder();
  const parts = [], central = [];
  let off = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data, crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, 0, true); lh.setUint16(12, 0x21, true); lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true);
    lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, 0, true); ch.setUint16(14, 0x21, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, off, true);
    central.push(new Uint8Array(ch.buffer), name);
    off += 30 + name.length + data.length;
  }
  const csize = central.reduce((n, p) => n + p.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, csize, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
}
const xml = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export function toDocx(rows, { title = '', stamps = true, fmt = t => t.toFixed(2) } = {}) {
  const para = (runs, bold) => `<w:p>${runs}</w:p>`;
  const run = (t, o = '') => `<w:r>${o ? `<w:rPr>${o}</w:rPr>` : ''}<w:t xml:space="preserve">${xml(t)}</w:t></w:r>`;
  const body = (title ? para(run(title, '<w:b/><w:sz w:val="32"/>')) : '') + rows.map(r =>
    para((stamps ? run(`${fmt(r.s)}  `, '<w:color w:val="808080"/><w:sz w:val="18"/>') : '') + run(r.text))).join('');
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  return zipStore([
    { name: '[Content_Types].xml', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>' },
    { name: '_rels/.rels', data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>' },
    { name: 'word/document.xml', data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>` },
  ]);
}

/* ------------------------------------------------------------------ page */

const clone = o => JSON.parse(JSON.stringify(o));
const SEG_DEFAULT = { sentence: true, pause: 1.5, maxWords: 0, maxChars: 0, maxDur: 0 };

export default {
  mount(ctx) {
    // ---- state
    let file = null, url = null, engine = null, player = null, offEngine = null;
    let worker = null, runId = 0, busy = false, localAbort = null;
    let local = null;                 // /asr/info when the accurate engine on this computer is available
    let words = [];
    let rowsCache = [];
    let raf = 0, lastActive = -1;
    let hist = [], redoStack = [], editSnapshot = null, modal = null, hitIdx = -1;
    let seg = { ...SEG_DEFAULT };
    const meta = { model: MODELS[2].value, language: 'auto' };
    const view = { vb: 'smaller', mode: 'segments', fmt: 'ms', autoScroll: true, stamps: true, edit: false };

    // ---- widgets
    const errorSlot = h('div');
    const prog = progress();
    const playerSlot = h('div', { class: 'preview-row' });
    const loaderSlot = h('div', { class: 'loader' });
    const modelSel = selectBox({ label: 'Model', options: MODELS.map(m => ({ value: m.value, label: m.label })), value: meta.model, onChange: v => { meta.model = v; syncLang(); } });
    const langSel = selectBox({ label: 'Language', options: LANGS.map(([value, label]) => ({ value, label })), value: 'auto', onChange: v => { meta.language = v; } });
    const gpu = toggle({ label: 'Use GPU if available (much faster; falls back automatically)', checked: !!navigator.gpu });
    const engSel = selectBox({ label: 'Engine', options: [{ value: 'browser', label: 'In your browser' }], value: 'browser', onChange: v => { meta.engine = v; applyEngine(); } });
    const engField = h('div', { class: 'field', hidden: true }, h('div', { class: 'field-label' }, 'Engine'), engSel.el);
    const engHint = h('div', { class: 'field-hint' }, 'The first run downloads the model once, then it works offline from your browser cache.');
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('mic', 16), 'Transcribe');
    const cancelBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    const viewSeg = segmented({ label: 'Show', options: [{ value: 'segments', label: 'Segments' }, { value: 'words', label: 'Word by word' }, { value: 'visual', label: 'Visual breaks' }], value: 'segments', onChange: v => { view.mode = v; vbSeg.el.hidden = v !== 'visual'; render(); } });
    const vbSeg = segmented({ label: 'Break size (new visual every…)', options: Object.entries(LEVELS).map(([value, l]) => ({ value, label: l.label })), value: 'smaller', onChange: v => { view.vb = v; render(); } });
    vbSeg.el.hidden = true;
    const fmtSel = selectBox({ label: 'Time format', options: [{ value: 'ms', label: '0:12.345' }, { value: 's', label: '0:12' }, { value: 'sec', label: '12.35 s' }], value: 'ms', onChange: v => { view.fmt = v; render(); } });
    const shiftSl = slider({ label: 'Shift all timestamps', min: -5, max: 5, step: 0.05, decimals: 2, suffix: 's', nudge: 0.1, defaultValue: 0, value: 0, labelStep: 1, majorStep: 1, hint: 'Nudge everything earlier or later (display and exports).', onInput: () => render() });
    const follow = toggle({ label: 'Follow along while playing', checked: true, onChange: v => { view.autoScroll = v; } });
    const stampsTg = toggle({ label: 'Show timestamps', checked: true, onChange: v => { view.stamps = v; render(); } });

    const list = h('div', { class: 'transcript', role: 'list', 'aria-label': 'Transcript' });
    const stats = h('div', { class: 'tr-stats', role: 'status' });
    const resultsCard = h('section', { class: 'card stack', hidden: true });

    const tbtn = (label, ic, fn, cls = '') => { const b = h('button', { type: 'button', class: `btn small ${cls}`.trim() }, ic ? icon(ic, 14) : null, label); b.addEventListener('click', fn); return b; };
    const editBtn = tbtn('Edit transcript', 'speech', () => setEdit(true), 'primary');
    const doneBtn = tbtn('Done editing', 'check', () => setEdit(false), 'primary');
    const discardBtn = tbtn('Discard changes', 'reset', discardChanges);
    const undoBtn = tbtn('Undo', 'reset', undo);
    const redoBtn = tbtn('Redo', null, redo);
    const findBtn = tbtn('Find & replace', null, openFind);
    const segBtn = tbtn('Resegment', 'layers', openResegment);
    const toolbar = h('div', { class: 'edit-bar' });

    const exportBtns = [
      tbtn('Copy text', 'copy', () => copy(false)), tbtn('Copy with times', 'copy', () => copy(true)),
      ...['TXT', 'MD', 'DOCX', 'SRT', 'VTT', 'CSV', 'JSON'].map(k => tbtn(k, 'download', () => save(k.toLowerCase()))),
    ];

    const modelField = h('div', { class: 'field', hidden: true }, h('div', { class: 'field-label' }, 'Model'), modelSel.el);
    function applyEngine() {
      const isLocal = meta.engine === 'local' && local;
      if (isLocal) {
        modelSel.el.replaceChildren(...local.models.map(m => h('option', { value: m.id }, m.ready ? m.label : `${m.label} · ${m.size} (getting ready in the background)`)));
        meta.model = local.models.some(m => m.id === meta.localModel) ? meta.localModel : local.models[0].id; meta.localModel = meta.model; modelSel.set(meta.model);
        langSel.el.replaceChildren(...LOCAL_LANGS.map(([v, l]) => h('option', { value: v }, l)));
        meta.language = 'auto'; langSel.set('auto'); langSel.setDisabled(false);
        engHint.textContent = `Runs on this computer (${local.device === 'cuda' ? 'your NVIDIA graphics card' : 'the processor — a long file takes a while'}). Nothing leaves it. For Hindi + English speech pick a Hinglish option.`;
      } else {
        modelSel.el.replaceChildren(...MODELS.map(m => h('option', { value: m.value }, m.label)));
        meta.model = MODELS[2].value; modelSel.set(meta.model);   // the most accurate in-browser model; nothing to choose
        langSel.el.replaceChildren(...LANGS.map(([v, l]) => h('option', { value: v }, l)));
        meta.language = 'auto'; langSel.set('auto'); syncLang();
        engHint.textContent = 'The first run downloads the model once, then it works offline from your browser cache.';
      }
      gpu.el.hidden = !!isLocal || !navigator.gpu;
    }
    fetch('/asr/info', { signal: ctx.signal }).then(r => (r.ok ? r.json() : null)).then(info => {
      if (!info?.available || !ctx.alive) return;
      local = info;
      engSel.el.replaceChildren(h('option', { value: 'local' }, 'Accurate — on this computer (recommended)'), h('option', { value: 'browser' }, 'In your browser (lighter, less accurate)'));
      engField.hidden = true; modelField.hidden = true; meta.engine = 'local'; engSel.set('local'); applyEngine();   // one best engine: no model or engine to choose
    }).catch(() => {});

    function syncLang() {
      if (meta.engine === 'local') return;
      const en = MODELS.find(m => m.value === meta.model)?.en;
      langSel.setDisabled(!!en);
      if (en) { langSel.set('english'); meta.language = 'english'; }
    }

    /* ---------------- history */
    const pushHist = before => { hist.push(before); if (hist.length > 100) hist.shift(); redoStack = []; paintBar(); };
    function mutate(fn) { const before = clone(words); if (fn() !== false) { pushHist(before); render(); return true; } return false; }
    function undo() { if (!hist.length) return; redoStack.push(clone(words)); words = hist.pop(); render(); paintBar(); }
    function redo() { if (!redoStack.length) return; hist.push(clone(words)); words = redoStack.pop(); render(); paintBar(); }
    function paintBar() {
      undoBtn.disabled = !hist.length; redoBtn.disabled = !redoStack.length;
      toolbar.replaceChildren(...(view.edit
        ? [undoBtn, redoBtn, findBtn, segBtn, h('span', { class: 'grow' }), discardBtn, doneBtn]
        : [editBtn, findBtn, segBtn]));
    }
    function setEdit(on) {
      view.edit = on;
      if (on) { editSnapshot = clone(words); hist = []; redoStack = []; }
      else editSnapshot = null;
      list.classList.toggle('editing', on);
      paintBar(); render();
      if (!on) toast('Changes saved.');
    }
    function discardChanges() {
      if (!editSnapshot) return setEdit(false);
      const dlg = openModal({ title: 'Discard changes?', body: h('p', null, 'Every edit since you started editing will be undone.'), actions: [
        { label: 'Keep editing' },
        { label: 'Discard', danger: true, onClick: () => { words = clone(editSnapshot); editSnapshot = null; view.edit = false; hist = []; redoStack = []; list.classList.remove('editing'); paintBar(); render(); } },
      ] });
      modal = dlg;
    }

    /* ---------------- dialogs */
    /** Click a segment: play from its start. Click the segment that is playing: pause. */
    function playFrom(r) {
      if (!engine) return;
      const t = engine.time;
      if (engine.playing && t >= r.s - 0.05 && t < r.e) { engine.pause(); return; }
      engine.seek(r.s); engine.play();
    }

    function openResegment() {
      const sentence = toggle({ label: 'Break at the end of a sentence', checked: seg.sentence });
      const pause = numberField({ label: 'Break at pauses longer than', value: seg.pause, min: 0, max: 10, step: 0.1, suffix: 's', hint: '0 = ignore pauses.' });
      const mw = numberField({ label: 'Max words per segment', value: seg.maxWords, min: 0, max: 200, hint: '0 = no limit.' });
      const mc = numberField({ label: 'Max characters per segment', value: seg.maxChars, min: 0, max: 600, hint: 'Subtitles: 42–84.' });
      const md = numberField({ label: 'Max duration per segment', value: seg.maxDur, min: 0, max: 120, step: 0.5, suffix: 's', hint: '0 = no limit.' });
      const presetRow = h('div', { class: 'presets' }, [
        ['Sentences', { sentence: true, pause: 1.5, maxWords: 0, maxChars: 0, maxDur: 0 }],
        ['Subtitles', { sentence: true, pause: 1, maxWords: 0, maxChars: 42, maxDur: 6 }],
        ['Short phrases', { sentence: true, pause: 0.6, maxWords: 8, maxChars: 0, maxDur: 4 }],
        ['Paragraphs', { sentence: false, pause: 2, maxWords: 80, maxChars: 0, maxDur: 0 }],
      ].map(([label, o]) => {
        const b = h('button', { type: 'button', class: 'btn small' }, label);
        b.addEventListener('click', () => { sentence.el.querySelector('input').checked = o.sentence; pause.set(o.pause); mw.set(o.maxWords); mc.set(o.maxChars); md.set(o.maxDur); });
        return b;
      }));
      modal = openModal({ title: 'Resegment', wide: true,
        body: h('div', { class: 'stack' },
          h('p', { class: 'field-hint' }, 'Choose how the transcript is split into segments. Your text edits are kept.'),
          presetRow, sentence.el,
          h('div', { class: 'form-row' }, pause.el, mw.el), h('div', { class: 'form-row' }, mc.el, md.el)),
        actions: [{ label: 'Cancel' }, { label: 'Resegment', primary: true, onClick: () => {
          seg = { sentence: sentence.checked, pause: pause.value, maxWords: mw.value, maxChars: mc.value, maxDur: md.value };
          mutate(() => { segmentWords(words, seg); });
          if (view.mode !== 'segments') { view.mode = 'segments'; vbSeg.el.hidden = true; viewSeg.set?.('segments'); }
        } }] });
    }

    function makeRe(find, matchCase) { return new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), matchCase ? 'g' : 'gi'); }
    function openFind() {
      const find = h('input', { type: 'text', class: 'text-input wide-input', placeholder: 'Find', spellcheck: 'false', 'aria-label': 'Find' });
      const rep = h('input', { type: 'text', class: 'text-input wide-input', placeholder: 'Replace with', spellcheck: 'false', 'aria-label': 'Replace with' });
      const mcase = toggle({ label: 'Match case', checked: false });
      const info = h('div', { class: 'field-hint', role: 'status' }, 'Type something to find.');
      const count = () => {
        const q = find.value; if (!q) return 0;
        const re = makeRe(q, mcase.checked);
        return rowsFromFlags(words).reduce((n, r) => n + (r.text.match(re)?.length || 0), 0);
      };
      const paint = () => { const n = count(); info.textContent = find.value ? `${n} match${n === 1 ? '' : 'es'}` : 'Type something to find.'; mark(); };
      function mark() {
        list.querySelectorAll('.seg-row.hit').forEach(r => r.classList.remove('hit'));
        if (!find.value) return;
        const re = makeRe(find.value, mcase.checked);
        rowsCache.forEach((r, i) => { if (re.test(r.text)) list.children[i]?.classList.add('hit'); re.lastIndex = 0; });
      }
      function next() {
        if (!find.value) return;
        const re = makeRe(find.value, mcase.checked);
        for (let k = 1; k <= rowsCache.length; k++) {
          const i = (hitIdx + k) % rowsCache.length;
          if (re.test(rowsCache[i].text)) { hitIdx = i; list.children[i]?.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
          re.lastIndex = 0;
        }
        info.textContent = 'No matches.';
      }
      function replaceAll() {
        if (!find.value) return;
        const re = makeRe(find.value, mcase.checked);
        const n = count();
        if (!n) { info.textContent = 'No matches.'; return false; }
        mutate(() => {
          const rows = rowsFromFlags(words);
          for (let i = rows.length - 1; i >= 0; i--) {
            const t = rows[i].text.replace(re, () => rep.value);
            if (t !== rows[i].text) applyEdit(words, rows[i].from, rows[i].to, t);
          }
        });
        toast(`Replaced ${n} match${n === 1 ? '' : 'es'}.`);
        paint();
        return false;
      }
      find.addEventListener('input', paint); mcase.el.addEventListener('change', paint);
      find.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); next(); } });
      modal = openModal({ title: 'Find & replace', onClose: () => list.querySelectorAll('.seg-row.hit').forEach(r => r.classList.remove('hit')),
        body: h('div', { class: 'stack' }, h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Find'), find), h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Replace with'), rep), mcase.el, info),
        actions: [{ label: 'Find next', onClick: () => { next(); return false; } }, { label: 'Replace all', primary: true, onClick: replaceAll }, { label: 'Close' }] });
      setTimeout(() => find.focus(), 30);
    }

    /* ---------------- file handling */
    const zone = dropzone({ multiple: true, title: 'Drop audio or video files here, or click to choose', hint: 'One file to edit it, or many to transcribe them all in one go. It never leaves your computer.', onFiles: fs => (fs.length > 1 ? openBatch(fs) : loadFile(fs[0])) });
    function releaseFile() {
      cancelAnimationFrame(raf); raf = 0;
      offEngine?.(); offEngine = null;
      player?.destroy(); engine?.destroy();
      if (url) URL.revokeObjectURL(url);
      file = url = engine = player = null;
    }
    function resetResults() {
      words = []; rowsCache = []; hist = []; redoStack = []; editSnapshot = null; view.edit = false; list.classList.remove('editing');
      resultsCard.hidden = true; errorSlot.replaceChildren(); list.replaceChildren(); playerSlot.replaceChildren(); paintBar();
    }
    function loadFile(f) {
      stopWork(true);
      releaseFile();
      resetResults();
      if (f.size > MAX_DECODE_BYTES) {
        loaderSlot.replaceChildren(zone, notice('error', `That file is ${fmtBytes(f.size)}, which is too large to process in the browser. Try a shorter recording.`));
        goBtn.disabled = true; return;
      }
      file = f; url = URL.createObjectURL(f);
      offerRestore(f);
      engine = new MediaEngine(url);
      player = createPlayer(engine, { label: 'Audio player' });
      const metaEl = h('div', { class: 'file-meta' }, fmtBytes(f.size));
      const chip = fileChip({ name: f.name, meta: '', onRemove: clearFile, removeLabel: 'Remove this file' });
      chip.querySelector('.file-info').append(metaEl);
      loaderSlot.replaceChildren(chip);
      playerSlot.replaceChildren(player.el);
      offEngine = engine.on(() => { if (engine) metaEl.textContent = `${engine.duration ? fmtTime(engine.duration) + ' · ' : ''}${fmtBytes(f.size)}`; startLoop(); });
      goBtn.disabled = false;
    }
    async function offerRestore(f) {
      const saved = await loadWork(workKey('transcript', f));
      if (!saved || file !== f || busy || words.length) return;
      const btn = h('button', { type: 'button', class: 'btn small' }, 'Restore it');
      const row = h('div', { class: 'notice info', role: 'status' }, icon('check', 18), h('div', null, `You transcribed this file before (${new Date(saved.savedAt).toLocaleString()}), including your edits.`), btn);
      btn.addEventListener('click', () => { words = saved.words; seg = saved.seg || seg; hist = []; redoStack = []; row.remove(); resultsCard.hidden = false; render(); toast('Restored.'); });
      errorSlot.replaceChildren(row);
    }
    function clearFile() {
      stopWork(true);
      releaseFile();
      resetResults();
      loaderSlot.replaceChildren(zone);
      goBtn.disabled = true;
    }

    /* ---------------- transcription */
    function setBusy(b) {
      busy = b;
      goBtn.hidden = b; cancelBtn.hidden = !b;
      goBtn.disabled = b || !file;
      modelSel.setDisabled(b); engSel.setDisabled(b); langSel.setDisabled(b || (meta.engine !== 'local' && !!MODELS.find(m => m.value === meta.model)?.en)); gpu.el.querySelector('input').disabled = b;
    }
    function stopWork(silent) {
      runId++;
      if (worker) { worker.terminate(); worker = null; }
      if (localAbort) { localAbort.abort(); localAbort = null; }
      prog.hide();
      if (busy) setBusy(false);
      if (!silent) toast('Cancelled.');
    }

    async function transcribe() {
      if (!file || busy) return;
      resetResults();
      const my = ++runId;
      setBusy(true);
      prog.set(null, 'Preparing audio…');
      let audio;
      try {
        const buf = await decodeFile(file, 16000);
        if (my !== runId || !ctx.alive) return;
        const chs = [buf.getChannelData(0)];
        if (buf.numberOfChannels > 1) chs.push(buf.getChannelData(1));
        audio = new Float32Array(mixToMono(chs));
        if (!audio.length) throw new Error('This file contains no audio.');
      } catch (e) {
        if (my !== runId) return;
        prog.hide(); setBusy(false);
        errorSlot.replaceChildren(notice('error', e.message || 'Could not read this file.'));
        return;
      }
      if (meta.engine === 'local' && local) { await runLocal(audio, my); return; }
      let w;
      try { w = new Worker(new URL('../workers/asr.worker.js', import.meta.url), { type: 'module' }); }
      catch (e) { prog.hide(); setBusy(false); errorSlot.replaceChildren(notice('error', 'Your browser could not start a background worker.')); return; }
      worker = w;
      const files = new Map();
      let phase = 'model';
      w.onmessage = ev => {
        if (my !== runId) return;
        const m = ev.data;
        if (m.type === 'status') prog.set(null, m.text);
        else if (m.type === 'download' && phase === 'model') {
          files.set(m.file, { loaded: m.loaded || 0, total: m.total || 0, done: m.status === 'done' });
          let l = 0, t = 0; for (const f of files.values()) { l += f.done && !f.total ? 0 : f.loaded; t += f.total; }
          if (t > 0) prog.set(Math.min(1, l / t), `Downloading the speech model (first time only)… ${fmtBytes(l)} of ${fmtBytes(t)}`);
          else prog.set(null, 'Loading the speech model…');
        } else if (m.type === 'loaded') { phase = 'run'; prog.set(0, 'Transcribing…'); }
        else if (m.type === 'words') {
          for (const w of m.words) { const p = words[words.length - 1]; if (p && /^(?:[.\-–%:,;'’][\p{L}\p{N}.]*|%)$/u.test(w.t) && !/^[.…]{2,}$/.test(w.t) && !/[.!?]$/.test(p.t)) { p.t += w.t; p.e = w.e; } else words.push(w); }
          prog.set(m.done / m.total, `Transcribing… part ${m.done} of ${m.total}`);
          if (m.words.length) { segmentWords(words, seg); resultsCard.hidden = false; render(); }
        } else if (m.type === 'done') {
          w.terminate(); if (worker === w) worker = null;
          prog.hide(); setBusy(false);
          finish();
        } else if (m.type === 'error') {
          w.terminate(); if (worker === w) worker = null;
          prog.hide(); setBusy(false);
          errorSlot.replaceChildren(notice('error', m.message));
          if (words.length) { resultsCard.hidden = false; render(); }
        }
      };
      w.onerror = ev => {
        if (my !== runId) return;
        w.terminate(); if (worker === w) worker = null;
        prog.hide(); setBusy(false);
        errorSlot.replaceChildren(notice('error', `The speech engine stopped unexpectedly${ev.message ? `: ${ev.message}` : '.'}`));
      };
      w.postMessage({ type: 'run', model: meta.model, language: meta.language, device: gpu.checked && navigator.gpu ? 'webgpu' : 'wasm', audio }, [audio.buffer]);
    }
    function addWords(list) {
      for (const w of list) { const p = words[words.length - 1]; if (p && /^(?:[.\-–%:,;'’][\p{L}\p{N}.]*|%)$/u.test(w.t) && !/^[.…]{2,}$/.test(w.t) && !/[.!?]$/.test(p.t)) { p.t += w.t; p.e = w.e; } else words.push(w); }
    }
    async function runLocal(audio, my) {
      const pcm = new Int16Array(audio.length);
      for (let i = 0; i < audio.length; i++) { const v = audio[i]; pcm[i] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767; }
      const ac = localAbort = new AbortController();
      const fail = msg => { if (my !== runId) return; localAbort = null; prog.hide(); setBusy(false); errorSlot.replaceChildren(notice('error', msg)); if (words.length) { resultsCard.hidden = false; render(); } };
      try {
        prog.set(null, 'Sending the audio to the speech engine on this computer…');
        const resp = await fetch(`/asr?model=${encodeURIComponent(meta.model)}&language=${encodeURIComponent(meta.language)}`, { method: 'POST', body: pcm.buffer, signal: ac.signal, headers: { 'Content-Type': 'application/octet-stream' } });
        if (!resp.ok) { let m = 'The speech engine could not start.'; try { m = (await resp.json()).error || m; } catch { /* keep default */ } return fail(m); }
        const reader = resp.body.getReader(), dec = new TextDecoder();
        let buf = '', finished = false;
        const handle = m => {
          if (my !== runId) return;
          if (m.type === 'status') prog.set(null, m.text);
          else if (m.type === 'progress' && m.phase === 'download') prog.set(m.frac, `Downloading the speech model (first time only)… ${fmtBytes(m.loaded)} of ${fmtBytes(m.total)}`);
          else if (m.type === 'words') { addWords(m.words); prog.set(m.frac, `Transcribing… ${Math.round(m.frac * 100)}%`); segmentWords(words, seg); resultsCard.hidden = false; render(); }
          else if (m.type === 'error') { finished = true; fail(m.message); }
          else if (m.type === 'done') { finished = true; localAbort = null; prog.hide(); setBusy(false); finish(); }
        };
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1); if (line) { try { handle(JSON.parse(line)); } catch { /* partial line */ } } }
        }
        if (!finished && my === runId) fail('The speech engine stopped before finishing. Check the black window for details.');
      } catch (e) {
        if (isAbort(e) || ac.signal.aborted) return;
        fail('Could not reach the speech engine on this computer. Is the black window still open?');
      }
    }
    function finish() {
      words.sort((a, b) => a.s - b.s);
      for (let i = 0; i < words.length - 1; i++) if (words[i].e > words[i + 1].s) words[i].e = words[i + 1].s;
      if (!words.length) {
        resultsCard.hidden = true;
        errorSlot.replaceChildren(notice('error', 'No speech was found in this recording. If it is very quiet, try boosting the volume first or pick another language.'));
        return;
      }
      segmentWords(words, seg);
      resultsCard.hidden = false;
      render();
      toast('Transcription finished.');
    }

    /* ---------------- rendering */
    const shift = () => shiftSl.value;
    function fmtT(t) {
      t = Math.max(0, t + shift());
      if (view.mode === 'visual') return clock(t);
      if (view.fmt === 'sec') return `${t.toFixed(2)} s`;
      return fmtTime(t, view.fmt === 'ms');
    }
    function currentRows() {
      if (view.mode === 'words') return words.map((w, i) => ({ from: i, to: i + 1, s: w.s, e: w.e, text: w.t }));
      if (view.mode === 'visual') return visualBreaks(words, view.vb);
      return rowsFromFlags(words);
    }
    let saveTimer = 0;
    function scheduleSave() {
      clearTimeout(saveTimer);
      if (!file || busy || !words.length) return;
      const key = workKey('transcript', file), snap = { words: clone(words), seg: { ...seg }, model: meta.model, language: meta.language };
      saveTimer = setTimeout(() => saveWork(key, snap), 900);
    }
    function render() {
      scheduleSave();
      rowsCache = currentRows();
      const editing = view.edit && view.mode !== 'visual', wordMode = view.mode === 'words' || view.mode === 'visual';
      list.classList.toggle('no-ts', !view.stamps);
      const frag = document.createDocumentFragment();
      rowsCache.forEach((r, i) => {
        const kids = [];
        if (view.stamps) {
          const ts = h('button', { type: 'button', class: 'seg-ts', title: 'Play from here', 'aria-label': `Play from ${fmtT(r.s)}` }, wordMode ? fmtT(r.s) : `${fmtT(r.s)} → ${fmtT(r.e)}`);
          ts.addEventListener('click', () => playFrom(r));
          kids.push(ts);
        }
        const tx = h('div', { class: 'seg-tx', spellcheck: 'false', role: editing ? 'textbox' : 'text', 'aria-label': `Text at ${fmtT(r.s)}` }, r.text);
        if (editing) {
          tx.contentEditable = 'true';
          tx.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); tx.blur(); } else if (e.key === 'Escape') { tx.textContent = r.text; tx.blur(); } });
          tx.addEventListener('blur', () => {
            const txt = tx.textContent;
            const before = clone(words);
            if (applyEdit(words, r.from, r.to, txt)) { pushHist(before); render(); }
            else if (!txt.trim()) tx.textContent = r.text;
          });
        } else {
          tx.addEventListener('click', () => { if (getSelection().toString()) return; playFrom(r); });
        }
        kids.push(tx);
        if (editing && !wordMode) {
          const act = h('div', { class: 'seg-actions' });
          const mk = (ic, label, fn, disabled) => { const b = h('button', { type: 'button', class: 'icon-btn small', title: label, 'aria-label': label, disabled: !!disabled }, icon(ic, 15)); b.addEventListener('mousedown', e => e.preventDefault()); b.addEventListener('click', fn); return b; };
          act.append(
            mk('plus', 'Split here (at the cursor)', () => {
              const sel = getSelection(); let k = 0;
              if (sel.rangeCount && tx.contains(sel.anchorNode)) k = tx.textContent.slice(0, sel.anchorOffset).trim().split(/\s+/).filter(Boolean).length;
              else k = Math.floor(r.to - r.from) >> 1;
              const before = clone(words);
              if (applyEdit(words, r.from, r.to, tx.textContent)) { /* keep unsaved text */ }
              const rr = rowsFromFlags(words)[i]; if (!rr) return;
              const at = rr.from + Math.min(Math.max(1, k), rr.to - rr.from - 1);
              if (at > rr.from && at < rr.to) { words[at].b = true; pushHist(before); render(); }
            }, r.to - r.from < 2),
            mk('down', 'Merge with the next segment', () => mutate(() => { const nxt = words[r.to]; if (!nxt) return false; delete nxt.b; }), i === rowsCache.length - 1),
            mk('trash', 'Delete this segment', () => mutate(() => { const nb = words[r.from].b; words.splice(r.from, r.to - r.from); if (words[r.from] && nb) words[r.from].b = true; if (words[0]) words[0].b = true; })));
          kids.push(act);
        }
        const row = h('div', { class: `seg-row${wordMode ? ' word-row' : ''}`, role: 'listitem', dataset: { i: String(i) } }, kids);
        frag.append(row);
      });
      list.replaceChildren(frag);
      lastActive = -1;
      const dur = words.length ? words[words.length - 1].e : 0;
      stats.textContent = `${words.length.toLocaleString()} words · ${rowsCache.length.toLocaleString()} ${wordMode ? 'rows' : 'segments'}${dur ? ` · ${fmtTime(dur)}` : ''}`;
      paintBar();
      highlight(true);
    }

    function activeIndex(t) {
      let lo = 0, hi = rowsCache.length - 1, ans = -1;
      while (lo <= hi) { const mid = (lo + hi) >> 1; if (rowsCache[mid].s <= t + 0.03) { ans = mid; lo = mid + 1; } else hi = mid - 1; }
      if (ans >= 0 && t > rowsCache[ans].e + 1.5) return -1;
      return ans;
    }
    function highlight(force) {
      if (!engine || !rowsCache.length) return;
      const idx = activeIndex(engine.time);
      if (idx === lastActive && !force) return;
      list.querySelector('.seg-row.active')?.classList.remove('active');
      lastActive = idx;
      if (idx < 0) return;
      const row = list.children[idx];
      if (!row) return;
      row.classList.add('active');
      if (view.autoScroll && engine.playing && !row.contains(document.activeElement)) {
        const top = row.offsetTop - list.offsetTop, bottom = top + row.offsetHeight;
        if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, top - list.clientHeight / 3);
      }
    }
    function startLoop() {
      if (raf || !engine) return;
      const tick = () => { raf = 0; highlight(false); if (engine?.playing) raf = requestAnimationFrame(tick); };
      raf = requestAnimationFrame(tick);
    }

    /* ---------------- export */
    function exportRows() {
      const o = shift();
      return currentRows().map(r => ({ ...r, s: Math.max(0, r.s + o), e: Math.max(0, r.e + o) }));
    }
    function plain(withTimes) {
      return currentRows().map(r => (withTimes && view.mode === 'visual' ? `(${fmtT(r.s)}) ${r.text}` : withTimes ? `[${fmtT(r.s)} → ${fmtT(r.e)}] ${r.text}` : r.text)).join('\n');
    }
    async function copy(withTimes) {
      const text = plain(withTimes);
      try { await navigator.clipboard.writeText(text); toast('Copied to the clipboard.'); }
      catch {
        const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } }); ta.value = text; document.body.append(ta); ta.select();
        try { document.execCommand('copy'); toast('Copied to the clipboard.'); } catch { toast('Could not copy — select the text and copy manually.', 'error'); }
        ta.remove();
      }
    }
    function toMd(rows, title, stamps) {
      return `# ${title}\n\n` + rows.map(r => (stamps ? `**[${fmtT(r.s)} → ${fmtT(r.e)}]** ` : '') + r.text).join('\n\n') + '\n';
    }
    function save(kind) {
      if (!words.length) return;
      const base = baseName(file?.name || 'transcript');
      let body, type = 'text/plain';
      const rows = exportRows();
      if (kind === 'txt') body = (view.stamps ? plain(true) : plain(false)) + '\n';
      else if (kind === 'md') { body = toMd(rows, base, view.stamps); type = 'text/markdown'; }
      else if (kind === 'docx') { downloadBlob(toDocx(rows, { title: base, stamps: view.stamps, fmt: t => fmtTime(t, false) }), `${base}.docx`); return; }
      else if (kind === 'srt') body = toSrt(rows);
      else if (kind === 'vtt') { body = toVtt(rows); type = 'text/vtt'; }
      else if (kind === 'csv') { body = toCsv(rows); type = 'text/csv'; }
      else {
        const o = shift();
        const segments = rowsFromFlags(words).map(r => ({ start: +Math.max(0, r.s + o).toFixed(3), end: +Math.max(0, r.e + o).toFixed(3), text: r.text }));
        body = JSON.stringify({ file: file?.name, model: meta.model, language: meta.language, offsetSeconds: o, segments, words: words.map(w => ({ start: +Math.max(0, w.s + o).toFixed(3), end: +Math.max(0, w.e + o).toFixed(3), text: w.t })) }, null, 2);
        type = 'application/json';
      }
      downloadBlob(new Blob([body], { type: `${type};charset=utf-8` }), `${base}.${kind}`);
    }


    /* ---------------- batch: many files, one after another, results saved for you */
    const BATCH_FMTS = [['srt', 'SRT'], ['vtt', 'VTT'], ['txt', 'TXT'], ['txtt', 'TXT with times'], ['md', 'MD'], ['docx', 'DOCX'], ['csv', 'CSV'], ['json', 'JSON']];
    const BATCH_SEG = { sentences: { sentence: true, pause: 1.5, maxWords: 0, maxChars: 0, maxDur: 0 }, subtitles: { sentence: true, pause: 1, maxWords: 0, maxChars: 42, maxDur: 6 }, phrases: { sentence: true, pause: 0.6, maxWords: 8, maxChars: 0, maxDur: 4 } };
    let bFiles = [], bBusy = false, bAbort = null, bWorker = null, bQueue = null;
    const bCard = h('section', { class: 'card stack', hidden: true });
    const bFmt = Object.fromEntries(BATCH_FMTS.map(([k, l]) => [k, toggle({ label: l, checked: k === 'srt' || k === 'txt' })]));
    const bSeg = selectBox({ label: 'Split lines', options: [{ value: 'sentences', label: 'Sentences' }, { value: 'subtitles', label: 'Subtitle lines (42 characters)' }, { value: 'phrases', label: 'Short phrases' }], value: 'sentences' });
    const bGo = h('button', { type: 'button', class: 'btn primary' }, icon('mic', 16), 'Transcribe all');
    const bStop = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const bBack = h('button', { type: 'button', class: 'btn' }, 'Choose other files');
    const bProg = progress(), bNote = h('div', { class: 'field-hint', role: 'status' });
    function openBatch(fs) {
      stopWork(true); releaseFile(); resetResults(); bFiles = fs.filter(f => f.size <= MAX_DECODE_BYTES);
      if (bFiles.length < fs.length) toast(`${fs.length - bFiles.length} file(s) were too large and skipped.`, 'error');
      if (bFiles.length < 2) { if (bFiles[0]) loadFile(bFiles[0]); return; }
      paintBatch(); loaderSlot.parentElement.hidden = true; bCard.hidden = false; goBtn.hidden = true;
    }
    function paintBatch() {
      bQueue = queueView(bFiles, { onRemove: i => { bFiles.splice(i, 1); if (bFiles.length < 2) closeBatch(); else paintBatch(); } });
      bFiles.forEach((_, i) => bQueue.set(i, 'waiting'));
      bCard.replaceChildren(h('div', { class: 'card-head' }, h('h2', null, `Batch · ${bFiles.length} files`)), bQueue.el,
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Save as'), h('div', { class: 'bq-fmts' }, BATCH_FMTS.map(([k]) => bFmt[k].el))),
        h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Split lines'), bSeg.el),
        h('div', { class: 'field-hint' }, 'The model and language on the right apply to every file. In Chrome or Edge you pick a folder once; elsewhere you get one ZIP at the end.'),
        h('div', { class: 'tool-actions' }, bGo, bStop, bBack), bProg.el, bNote);
    }
    function closeBatch() { bAbort?.abort(); bFiles = []; bCard.hidden = true; loaderSlot.parentElement.hidden = false; goBtn.hidden = false; goBtn.disabled = !file; bNote.textContent = ''; }
    bBack.addEventListener('click', closeBatch);
    bStop.addEventListener('click', () => bAbort?.abort());
    const BASE_MODEL = () => meta.model;
    async function batchWords(f, onP, signal) {
      const buf = await decodeFile(f, 16000); if (signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      const chs = [buf.getChannelData(0)]; if (buf.numberOfChannels > 1) chs.push(buf.getChannelData(1));
      const audio = new Float32Array(mixToMono(chs)); if (!audio.length) throw new Error('This file contains no audio.');
      const out = [], add = list => { for (const w of list) { const p = out[out.length - 1]; if (p && /^(?:[.\-–%:,;'’][\p{L}\p{N}.]*|%)$/u.test(w.t) && !/^[.…]{2,}$/.test(w.t) && !/[.!?]$/.test(p.t)) { p.t += w.t; p.e = w.e; } else out.push(w); } };
      if (meta.engine === 'local' && local) {
        const pcm = new Int16Array(audio.length); for (let i = 0; i < audio.length; i++) { const v = audio[i]; pcm[i] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767; }
        const resp = await fetch(`/asr?model=${encodeURIComponent(meta.model)}&language=${encodeURIComponent(meta.language)}`, { method: 'POST', body: pcm.buffer, signal, headers: { 'Content-Type': 'application/octet-stream' } });
        if (!resp.ok) { let m = 'The speech engine could not start.'; try { m = (await resp.json()).error || m; } catch { /* default */ } throw new Error(m); }
        const reader = resp.body.getReader(), dec = new TextDecoder(); let b = '', finished = false;
        for (;;) {
          const { value, done } = await reader.read(); if (done) break; b += dec.decode(value, { stream: true }); let nl;
          while ((nl = b.indexOf('\n')) >= 0) { const line = b.slice(0, nl).trim(); b = b.slice(nl + 1); if (!line) continue; let m; try { m = JSON.parse(line); } catch { continue; }
            if (m.type === 'words') { add(m.words); onP(m.frac); } else if (m.type === 'error') throw new Error(m.message); else if (m.type === 'done') finished = true; else if (m.type === 'status') onP(null, m.text); else if (m.type === 'progress' && m.phase === 'download') onP(m.frac, 'Downloading the model…'); }
        }
        if (!finished) throw new Error('The speech engine stopped before finishing.');
        return out;
      }
      if (!bWorker) { try { bWorker = new Worker(new URL('../workers/asr.worker.js', import.meta.url), { type: 'module' }); } catch { throw new Error('Your browser could not start a background worker.'); } }
      const w = bWorker;
      return new Promise((resolve, reject) => {
        const onAbort = () => { w.terminate(); if (bWorker === w) bWorker = null; reject(new DOMException('Cancelled', 'AbortError')); };
        signal.addEventListener('abort', onAbort, { once: true });
        w.onmessage = ev => { const m = ev.data;
          if (m.type === 'status') onP(null, m.text); else if (m.type === 'download') onP(null, 'Downloading the speech model (first time only)…'); else if (m.type === 'loaded') onP(0, 'Transcribing…');
          else if (m.type === 'words') { add(m.words); onP(m.done / m.total); } else if (m.type === 'done') { signal.removeEventListener('abort', onAbort); resolve(out); }
          else if (m.type === 'error') { signal.removeEventListener('abort', onAbort); w.terminate(); if (bWorker === w) bWorker = null; reject(new Error(m.message)); } };
        w.onerror = ev => { signal.removeEventListener('abort', onAbort); w.terminate(); if (bWorker === w) bWorker = null; reject(new Error(`The speech engine stopped unexpectedly${ev.message ? `: ${ev.message}` : '.'}`)); };
        w.postMessage({ type: 'run', model: meta.model, language: meta.language, device: gpu.checked && navigator.gpu ? 'webgpu' : 'wasm', audio }, [audio.buffer]);
      });
    }
    function buildOut(kind, ws, base) {
      segmentWords(ws, BATCH_SEG[bSeg.value] || SEG_DEFAULT); const rows = rowsFromFlags(ws);
      const plainT = withTimes => rows.map(r => (withTimes ? `[${fmtTime(r.s, true)} → ${fmtTime(r.e, true)}] ${r.text}` : r.text)).join('\n') + '\n', T = (b, t) => new Blob([b], { type: `${t};charset=utf-8` });
      if (kind === 'srt') return T(toSrt(rows), 'text/plain'); if (kind === 'vtt') return T(toVtt(rows), 'text/vtt'); if (kind === 'csv') return T(toCsv(rows), 'text/csv');
      if (kind === 'txt') return T(plainT(false), 'text/plain'); if (kind === 'txtt') return T(plainT(true), 'text/plain');
      if (kind === 'md') return T(toMd(rows, base, true), 'text/markdown');
      if (kind === 'docx') return toDocx(rows, { title: base, stamps: true, fmt: t => fmtTime(t, false) });
      return T(JSON.stringify({ file: base, model: meta.model, language: meta.language, segments: rows.map(r => ({ start: +r.s.toFixed(3), end: +r.e.toFixed(3), text: r.text })), words: ws.map(w => ({ start: +w.s.toFixed(3), end: +w.e.toFixed(3), text: w.t })) }, null, 2), 'application/json');
    }
    bGo.addEventListener('click', async () => {
      const kinds = BATCH_FMTS.map(([k]) => k).filter(k => bFmt[k].checked); if (!kinds.length) { toast('Pick at least one format to save.', 'error'); return; }
      const sink = await openSink({ zipName: 'transcripts' }); if (!sink) return;
      const ac = bAbort = new AbortController(), bases = uniqueBases(bFiles), ext = { txtt: 'times.txt' };
      bBusy = true; bGo.hidden = true; bStop.hidden = false; bBack.disabled = true; bQueue.lock(true); bNote.textContent = '';
      let done = 0, fail = 0; bFiles.forEach((_, i) => bQueue.set(i, 'waiting'));
      const res = await runQueue(bFiles, async (f, i) => {
        bQueue.set(i, 'running', 'Reading…'); bProg.set(done / bFiles.length, `File ${done + 1} of ${bFiles.length}`);
        const ws = await batchWords(f, (fr, txt) => { if (fr != null) bQueue.set(i, 'running', `${Math.round(fr * 100)}%`); else if (txt) bQueue.set(i, 'running', txt.length > 40 ? txt.slice(0, 40) + '…' : txt); }, ac.signal);
        ws.sort((a, b) => a.s - b.s); for (let k = 0; k < ws.length - 1; k++) if (ws[k].e > ws[k + 1].s) ws[k].e = ws[k + 1].s;
        if (!ws.length) throw new Error('No speech found');
        for (const k of kinds) await sink.put(`${bases[i]}.${ext[k] || k}`, buildOut(k, ws, bases[i]));
        done++; bQueue.set(i, 'done', `${ws.length.toLocaleString()} words`); bProg.set(done / bFiles.length, `${done} of ${bFiles.length} done`);
      }, { limit: 1, signal: ac.signal });
      res.forEach((r, i) => { if (!r.ok && !r.aborted) { fail++; bQueue.set(i, 'failed', r.error?.message?.slice(0, 80) || 'Failed'); } else if (r.aborted) bQueue.set(i, 'waiting', 'Cancelled'); });
      if (bWorker) { bWorker.terminate(); bWorker = null; }
      try { await sink.finish(); } catch (e) { toast(e.message || 'Could not save the ZIP.', 'error'); }
      bProg.hide(); bBusy = false; bAbort = null; bGo.hidden = false; bStop.hidden = true; bBack.disabled = false; bQueue.lock(false);
      bNote.textContent = ac.signal.aborted ? `Cancelled after ${done} file${done === 1 ? '' : 's'}. Saved to ${sink.where}.` : `${done} of ${bFiles.length} transcribed${fail ? `, ${fail} failed` : ''}. Saved to ${sink.where}.`;
      if (!ac.signal.aborted && done) toast(`${done} transcript${done === 1 ? '' : 's'} saved.`);
    });

    /* ---------------- assemble */
    goBtn.addEventListener('click', transcribe);
    cancelBtn.addEventListener('click', () => { stopWork(false); if (words.length) { resultsCard.hidden = false; render(); } });
    ctx.onCleanup(() => { stopWork(true); releaseFile(); modal?.close(); bAbort?.abort(); bWorker?.terminate(); });
    loaderSlot.append(zone);
    paintBar();

    resultsCard.append(
      h('div', { class: 'card-head' }, h('h2', null, 'Transcript'), stats),
      h('div', { class: 'export-row' }, exportBtns),
      toolbar,
      list,
      h('div', { class: 'field-hint' }, 'Click a line to play from there. Press “Edit transcript” to correct text, split, merge or delete segments.'));

    ctx.keepAlive(() => busy || bBusy);
    ctx.root.append(workspace({ title: 'Audio Transcriber', subtitle: 'Speech to text with timestamps, an editor and subtitle exports. Private — runs on this computer.',
      main: [h('section', { class: 'card stack' }, loaderSlot, playerSlot), bCard, resultsCard],
      side: [
        h('section', { class: 'card stack' },
          h('div', { class: 'card-head' }, h('h2', null, 'Transcribe')),
          h('div', { class: 'form-row' },
            modelField,
            h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Language'), langSel.el)),
          engField,
          navigator.gpu ? gpu.el : null,
          engHint,
          h('div', { class: 'tool-actions' }, goBtn, cancelBtn), prog.el, errorSlot),
        h('section', { class: 'card stack' },
          h('div', { class: 'card-head' }, h('h2', null, 'View')),
          h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Show'), viewSeg.el),
          vbSeg.el,
          h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Time format'), fmtSel.el),
          stampsTg.el, follow.el, shiftSl.el)] }));
  },
};
