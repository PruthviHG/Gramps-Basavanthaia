// Song Studio: full songs with vocals from the ACE-Step engine running on this computer.
// Three ways in, like Suno: describe a song, write your own lyrics, or instrumental. Every song is kept in the Library.
import { h, icon, toast } from '../dom.js';
import { workspace, segmented, selectBox, progress, notice, field } from '../ui.js';

const STYLES = [
  ['Genre', ['indie pop', 'pop', 'rock', 'lo-fi hip hop', 'trap', 'R&B', 'acoustic folk', 'EDM', 'synthwave', 'jazz', 'bollywood', 'country', 'cinematic', 'reggae']],
  ['Mood', ['happy', 'sad', 'romantic', 'energetic', 'chill', 'dark', 'dreamy', 'epic', 'nostalgic']],
  ['Voice', ['female vocals', 'male vocals', 'duet', 'choir', 'whispered', 'powerful vocals']],
  ['Instruments', ['acoustic guitar', 'piano', 'strings', 'synth', 'soft drums', 'heavy bass', 'flute', 'tabla']],
];
const LANGS = [['unknown', 'Auto'], ['en', 'English'], ['hi', 'Hindi'], ['kn', 'Kannada'], ['ta', 'Tamil'], ['te', 'Telugu'], ['bn', 'Bengali'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['pt', 'Portuguese'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese']];
const LENGTHS = [['auto', 'Automatic'], ['30', '0:30'], ['60', '1:00'], ['120', '2:00'], ['180', '3:00'], ['240', '4:00']];
const TAGS = ['[Verse]', '[Pre-Chorus]', '[Chorus]', '[Bridge]', '[Outro]'];
const clock = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export default {
  mount(ctx) {
    let view = 'create', busy = false, jobId = null, timer = null, lastReq = null, installed = true;
    const prog = progress(), errorSlot = h('div'), resultEl = h('div', { class: 'stack' }), libEl = h('div', { class: 'stack' });

    // ---- inputs
    const idea = h('textarea', { class: 'text-input', rows: 4, maxlength: 400, placeholder: 'A soft Hindi love song for a rainy evening', 'aria-label': 'Describe the song' });
    const style = h('textarea', { class: 'text-input', rows: 2, maxlength: 400, placeholder: 'warm indie pop, female vocals, acoustic guitar, soft drums', 'aria-label': 'Style' });
    const lyrics = h('textarea', { class: 'text-input', rows: 12, maxlength: 6000, placeholder: '[Verse]\nYour words here…\n\n[Chorus]\n…', 'aria-label': 'Lyrics' });
    const title = h('input', { type: 'text', class: 'text-input sg-title', maxlength: 80, placeholder: 'Automatic', 'aria-label': 'Title' });
    const lang = selectBox({ label: 'Language', options: LANGS.map(([value, label]) => ({ value, label })), value: 'unknown' });
    const len = selectBox({ label: 'Length', options: LENGTHS.map(([value, label]) => ({ value, label })), value: 'auto' });
    const takes = segmented({ label: 'Versions', options: [1, 2, 3, 4].map(n => ({ value: n, label: String(n) })), value: 2 });
    const mode = segmented({ label: 'Mode', options: [{ value: 'describe', label: 'Describe' }, { value: 'lyrics', label: 'Lyrics' }, { value: 'instrumental', label: 'Instrumental' }], value: 'describe', onChange: paintMode });
    const nav = segmented({ label: 'View', options: [{ value: 'create', label: 'Create' }, { value: 'library', label: 'Library' }], value: 'create', onChange: v => { view = v; paintView(); } });

    const chipBtns = [];
    const styleCard = h('div', { class: 'stack' }, field('Style', style), ...STYLES.map(([g, list]) => h('div', { class: 'sg-chips', 'aria-label': g }, list.map(p => {
      const b = h('button', { type: 'button', class: 'sg-chip', dataset: { p }, onclick: () => togglePhrase(p) }, p); chipBtns.push(b); return b;
    }))));
    const phrases = () => style.value.split(',').map(s => s.trim()).filter(Boolean);
    function togglePhrase(p) {
      const have = phrases(), i = have.findIndex(x => x.toLowerCase() === p.toLowerCase());
      if (i >= 0) have.splice(i, 1); else have.push(p);
      style.value = have.join(', '); paintChips();
    }
    function paintChips() { const have = new Set(phrases().map(x => x.toLowerCase())); chipBtns.forEach(b => b.classList.toggle('on', have.has(b.dataset.p.toLowerCase()))); }
    style.addEventListener('input', paintChips);
    const tagRow = h('div', { class: 'sg-chips' }, TAGS.map(t => h('button', { type: 'button', class: 'sg-chip', onclick: () => {
      const s = lyrics.selectionStart ?? lyrics.value.length, e = lyrics.selectionEnd ?? s, pre = s && lyrics.value[s - 1] !== '\n' ? '\n' : '';
      lyrics.setRangeText(`${pre}${t}\n`, s, e, 'end'); lyrics.focus();
    } }, t)));

    const slotL = h('div'), slotI = h('div');
    const describeCard = h('section', { class: 'card stack' }, idea);
    const lyricsCard = h('section', { class: 'card stack' }, slotL, field('Lyrics', lyrics), tagRow);
    const instCard = h('section', { class: 'card stack' }, slotI);
    const goBtn = h('button', { type: 'button', class: 'btn primary' }, icon('headphones', 16), 'Create song');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');
    const langField = field('Language', lang.el);

    function paintMode() {
      const m = mode.value;
      describeCard.hidden = m !== 'describe'; lyricsCard.hidden = m !== 'lyrics'; instCard.hidden = m !== 'instrumental';
      langField.hidden = m === 'instrumental';
      (m === 'instrumental' ? slotI : slotL).append(styleCard);        // one style block, shown in whichever card is open
      paintChips();
    }

    function setBusy(b) { busy = b; goBtn.hidden = b; stopBtn.hidden = !b; goBtn.disabled = b || !installed; mode.setDisabled(b); }
    function request() {
      const m = mode.value;
      return { mode: m, idea: idea.value.trim(), style: style.value.trim(), lyrics: lyrics.value.trim(), language: lang.value, duration: len.value, takes: takes.value, title: title.value.trim() };
    }
    async function go(req) {
      if (busy) return;
      errorSlot.replaceChildren(); resultEl.replaceChildren();
      lastReq = req; setBusy(true); prog.set(null, 'Starting…');
      try {
        const r = await fetch('/song/make', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(req) });
        const j = await r.json();
        if (!r.ok) throw new Error(j.error || 'Could not start.');
        jobId = j.job; tick();
      } catch (e) { fail(e.message); }
    }
    function tick() {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const r = await fetch(`/song/job/${jobId}`); const j = await r.json();
          if (!r.ok) throw new Error(j.error || 'Lost the job.');
          if (j.state === 'working') { prog.set(null, `${j.phase}  ${clock(j.elapsed)}`); return tick(); }
          if (j.state === 'failed') return fail(j.error);
          prog.hide(); setBusy(false); showResult(j.result);
        } catch (e) { fail(e.message); }
      }, 1500);
    }
    function fail(msg) { clearTimeout(timer); prog.hide(); setBusy(false); errorSlot.replaceChildren(notice('error', msg)); }
    function takeCard(sid, t, name) {
      const base = `/song/file/${sid}/take${t.n}`;
      return h('div', { class: 'sg-take' },
        h('div', { class: 'sg-take-head' }, h('b', null, name || `Version ${t.n}`), h('span', { class: 'muted small' }, [t.seconds ? clock(Math.round(t.seconds)) : '', t.bpm ? `${Math.round(t.bpm)} BPM` : '', t.key || ''].filter(Boolean).join(' · '))),
        h('audio', { controls: true, preload: 'none', src: `${base}.wav`, class: 'mix-audio' }),
        h('div', { class: 'actions' }, h('a', { class: 'btn', href: `${base}.wav?dl=1` }, icon('download', 16), 'WAV'),
          ...(t.mp3 ? [h('a', { class: 'btn', href: `${base}.mp3?dl=1` }, icon('download', 16), 'MP3')] : [])));
    }
    function showResult(r) {
      const again = h('button', { type: 'button', class: 'btn', onclick: () => go(lastReq) }, icon('reset', 16), 'Make another');
      resultEl.replaceChildren(h('section', { class: 'card stack' },
        h('div', { class: 'result-head' }, h('h3', null, r.title), h('div', { class: 'muted small' }, `Made in ${clock(r.seconds)}`)),
        ...(r.note ? [notice('warn', r.note)] : []),
        ...r.takes.map(t => takeCard(r.id, t)),
        h('div', { class: 'actions' }, again)));
      resultEl.scrollIntoView({ block: 'nearest' });
    }

    async function loadLibrary() {
      libEl.replaceChildren(h('div', { class: 'muted' }, 'Loading…'));
      try {
        const { items } = await (await fetch('/song/library')).json();
        if (!items.length) { libEl.replaceChildren(h('div', { class: 'muted' }, 'No songs yet.')); return; }
        libEl.replaceChildren(...items.map(it => h('section', { class: 'card stack' },
          h('div', { class: 'result-head' }, h('h3', null, it.title || 'Untitled'), h('div', { class: 'muted small' }, (it.created || '').replace('T', ' ').slice(0, 16))),
          h('div', { class: 'muted small' }, it.style || ''),
          ...it.takes.map(t => takeCard(it.id, t)),
          h('details', null, h('summary', null, 'Lyrics'), h('pre', { class: 'sg-lyrics' }, it.lyrics || '')),
          h('div', { class: 'actions' },
            h('button', { type: 'button', class: 'btn', onclick: () => reuse(it.request) }, icon('reset', 16), 'Reuse settings'),
            h('button', { type: 'button', class: 'btn', onclick: async () => {
              if (!confirm('Delete this song?')) return;
              await fetch('/song/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: it.id }) }); loadLibrary();
            } }, icon('trash', 16), 'Delete')))));
      } catch { libEl.replaceChildren(notice('error', 'Could not load the library.')); }
    }
    function reuse(r) {
      mode.set(r.mode || 'lyrics'); idea.value = r.idea || ''; style.value = r.style || ''; lyrics.value = r.lyrics || ''; title.value = r.title || '';
      lang.set(r.language || 'unknown'); len.set(r.duration || 'auto'); takes.set(Number(r.takes) || 2);
      view = 'create'; nav.set('create'); paintMode(); paintView();
    }
    function paintView() { createEl.hidden = view !== 'create'; sideEl.hidden = view !== 'create'; libEl.hidden = view !== 'library'; if (view === 'library') loadLibrary(); }

    goBtn.addEventListener('click', () => go(request()));
    stopBtn.addEventListener('click', async () => { if (jobId) await fetch(`/song/cancel/${jobId}`, { method: 'POST' }); fail('Cancelled.'); });
    ctx.onCleanup(() => clearTimeout(timer));
    ctx.keepAlive(() => busy);

    const createEl = h('div', { class: 'stack' }, mode.el, describeCard, lyricsCard, instCard, resultEl);
    const sideEl = h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Song')),
      field('Title', title), langField, field('Length', len.el), field('Versions', takes.el),
      h('div', { class: 'tool-actions' }, goBtn, stopBtn), prog.el, errorSlot);
    ctx.root.append(workspace({ title: 'Song Studio', subtitle: 'Full songs with vocals, made on your own computer.',
      main: [nav.el, createEl, libEl], side: [sideEl] }));
    paintMode(); paintView();
    fetch('/song/status').then(r => r.json()).then(s => {
      installed = s.installed;
      if (!installed) { errorSlot.replaceChildren(notice('error', 'The music engine is not installed. Install ACE-Step, put its folder path in song_engine.txt, then reload this page.')); goBtn.disabled = true; }
    }).catch(() => {});
  },
};
