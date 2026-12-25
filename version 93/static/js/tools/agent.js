// Agent mode: say what you want done to a recording; the agent plans the steps, you can change the plan, then it runs them in order.
// Everything runs on this computer with the tools already in the app. There is no online AI and nothing is uploaded.
import { h, icon, toast, fmtTime, isAbort, abortError, nextFrame } from '../dom.js';
import { workspace, toggle, selectBox, progress, notice, ResultCard } from '../ui.js';
import { bufferChannels, baseName, decodeFile, decodeArrayBuffer, mixToMono, downloadBlob, encodeMp3, encodeWav } from '../audio.js';
import { singleFileLoader } from './_common.js';
import { highpass, reduceNoise, studioVoice, normalizeLoudness } from '../clean.js';
import { spleeter } from '../spleeter.js';
import { segmentWords, rowsFromFlags } from './transcriber.js';

/* ------------------------------------------------------------------ planning (pure, tested without a browser) */

export const STEPS = {
  vocals:     { label: 'Keep only the voice (remove music and background sounds)', needsAudio: true },
  music:      { label: 'Remove the voice and keep the music', needsAudio: true },
  clean:      { label: 'Clean the voice: reduce noise, studio finish, even loudness', needsAudio: true },
  transcribe: { label: 'Write down what is said, with timestamps', needsAudio: true },
  compress:   { label: 'Make the file much smaller (MP3)', needsAudio: true },
  voiceover:  { label: 'Read the text aloud as speech', needsAudio: false },
};
const ORDER = ['voiceover', 'vocals', 'music', 'clean', 'transcribe', 'compress'];

const LANG_WORDS = [[/hinglish|hindi.{0,6}english|english.{0,6}hindi/, 'hinglish'], [/hindi/, 'hi'], [/telugu/, 'te'], [/tamil/, 'ta'], [/kannada/, 'kn'], [/malayalam/, 'ml'],
  [/marathi/, 'mr'], [/bengali/, 'bn'], [/spanish/, 'es'], [/french/, 'fr'], [/german/, 'de'], [/arabic/, 'ar'], [/english/, 'en']];

/** Turns a sentence like "remove the music, clean it and transcribe" into an ordered list of steps. */
export function plan(goal) {
  const g = String(goal || '').toLowerCase();
  const on = new Set();
  if (/(remove|without|no|mute|kill|get rid of|strip)\s+(the\s+)?(background\s+)?(music|instrumental|beat|bgm)|vocals?\s+only|only\s+(the\s+)?(voice|vocals?|speech)|isolate\s+(the\s+)?(voice|vocals?|speech)|extract\s+(the\s+)?(voice|vocals?)/.test(g)) on.add('vocals');
  if (/(remove|without|no|mute|strip|get rid of)\s+(the\s+)?(vocals?|voice|singer|singing)|instrumental\s+(only|version)|karaoke|only\s+(the\s+)?(music|instrumental)|extract\s+(the\s+)?(music|instrumental)/.test(g)) { on.add('music'); on.delete('vocals'); }
  if (/clean|denois|noise|hiss|hum\b|studio|enhance|improve (the )?(sound|audio|quality)|professional|crisp|clear(er)?\b|fix (the )?(sound|audio)/.test(g)) on.add('clean');
  if (/transcri|subtitle|caption|script\b|timestamp|write (it )?down|speech to text|text of|convert .* to text|\bsrt\b/.test(g)) on.add('transcribe');
  if (/compress|smaller|small(er)? size|reduce (the )?size|shrink|lighter|whatsapp|email it/.test(g)) on.add('compress');
  let text = '';
  const q = /["“”']([^"“”']{6,})["“”']/.exec(goal || '') || /(?:read|speak|say|narrate|voice ?over|text to speech|tts)[^:\n]{0,40}:\s*([\s\S]{6,})/i.exec(goal || '');
  if (q) text = q[1].trim();
  if (text || /voice ?over|read (this|it|the text)|text to speech|\btts\b|narrat/.test(g)) { if (text) on.add('voiceover'); }
  let language = 'auto';
  for (const [re, code] of LANG_WORDS) if (re.test(g)) { language = code; break; }
  const steps = ORDER.filter(s => on.has(s));
  return { steps, text, language };
}

export const EXAMPLES = [
  'Remove the music, clean the voice and transcribe it',
  'Make this recording sound professional',
  'Transcribe this Hindi and English audio',
  'Keep only the vocals and make the file smaller',
  'Read this aloud: "Welcome to my channel. Today we begin something new."',
];

/** Timestamped lines in the (time) text style the Transcriber copies. */
export function transcriptText(rows) {
  return rows.map(r => `(${fmtTime(r.s)}) ${r.text}`).join('\n');
}

/* ------------------------------------------------------------------ page */

export default {
  mount(ctx) {
    let busy = false, ac = null, current = { steps: [], text: '', language: 'auto' };
    const goal = h('textarea', { class: 'composer-text', rows: 3, placeholder: 'Tell the agent what to do, for example: remove the music, clean the voice and write down what is said', 'aria-label': 'What should the agent do?' });
    goal.style.minHeight = '96px';
    const loader = singleFileLoader(ctx, { onLoad: () => replan(), onClear: () => replan(), previewLabel: 'Your file' });
    const planEl = h('div', { class: 'agent-plan' });
    const errorSlot = h('div'), prog = progress();
    const runBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('play', 16), 'Run the plan');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Stop');
    const log = h('ol', { class: 'agent-log', hidden: true });
    const audioOut = new ResultCard(ctx, { title: 'Result' });
    const textOut = h('section', { class: 'card', hidden: true });
    const checks = new Map();

    const hint = h('p', { class: 'muted small' }, 'The agent works from your sentence and the tools in this app. It does not use the internet or any online AI.');

    function replan() {
      current = plan(goal.value);
      checks.clear();
      const hasFile = !!loader.state.buffer;
      const items = current.steps.map(id => {
        const t = toggle({ label: STEPS[id].label, checked: true });
        checks.set(id, t);
        return h('div', { class: 'agent-step' }, h('span', { class: 'agent-n' }, String(checks.size)), t.el);
      });
      if (!current.steps.length) {
        planEl.replaceChildren(h('div', { class: 'muted' }, goal.value.trim() ? 'I could not find a task in that. Try words like clean, remove the music, transcribe, compress, or read this aloud: "your text".' : 'Describe what you want and the plan appears here.'));
      } else {
        const needsFile = current.steps.some(s => STEPS[s].needsAudio);
        planEl.replaceChildren(...[h('div', { class: 'field-label' }, 'Plan'), ...items,
          needsFile && !hasFile ? notice('info', 'Add a recording above for these steps.') : null].filter(Boolean));
      }
      runBtn.disabled = busy || !current.steps.length || (current.steps.some(s => STEPS[s].needsAudio) && !hasFile);
    }
    goal.addEventListener('input', replan);

    const chips = h('div', { class: 'agent-examples' }, ...EXAMPLES.map(t => {
      const b = h('button', { type: 'button', class: 'btn small' }, t);
      b.addEventListener('click', () => { goal.value = t; replan(); goal.focus(); });
      return b;
    }));

    function addLog(text) { log.hidden = false; const li = h('li', null, text); log.append(li); return li; }

    /* ---- the steps */
    const frame = async () => { if (ac.signal.aborted) throw abortError(); await nextFrame(); };

    async function stepVoiceover(w) {
      let voice = '';
      try { voice = localStorage.getItem('osr-voice') || ''; } catch { /* default voice */ }
      if (!voice) { const vs = await (await fetch('/voices', { signal: ac.signal })).json(); voice = (vs.find(v => !String(v.id).startsWith('cb')) || vs[0] || {}).id || ''; }
      const parts = (current.text.match(/[^.!?।\n]+[.!?।]*\s*/g) || [current.text]).reduce((acc, s) => { const l = acc[acc.length - 1]; if (l && (l + s).length < 600) acc[acc.length - 1] = l + s; else acc.push(s); return acc; }, []);
      const bufs = []; let sr = 24000, quality = 'best';
      for (let i = 0; i < parts.length; i++) {
        prog.set(i / parts.length, `Speaking part ${i + 1} of ${parts.length}…`);
        const ask = quality => fetch('/tts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal, body: JSON.stringify({ text: parts[i].trim(), voice, speed: 1, pitch: 0, emotion: 'natural', quality, intensity: 0.5, opts: {} }) });
        let res = await ask(quality);
        if (!res.ok && quality === 'best') { res = await ask('fast'); if (res.ok) quality = 'fast'; }   // the full-quality model is not downloaded yet
        if (!res.ok) { let m = 'The voice engine could not make the speech.'; try { m = (await res.json()).error || m; } catch { /* keep */ } throw new Error(m); }
        const b = await decodeArrayBuffer(await res.arrayBuffer(), 24000);
        sr = b.sampleRate; bufs.push(b.getChannelData(0));
      }
      const total = bufs.reduce((n, b) => n + b.length, 0), out = new Float32Array(total);
      let o = 0; for (const b of bufs) { out.set(b, o); o += b.length; }
      w.channels = [out]; w.sr = sr; w.name = 'voiceover';
    }

    async function stepSeparate(w, keep) {
      const res = await spleeter(await encodeWav(w.channels, w.sr), { signal: ac.signal, onProgress: (f, text) => prog.set(f, text) });
      w.channels = keep === 'vocals' ? res.vocals : res.music;
      w.sr = res.sampleRate;
    }

    async function stepClean(w) {
      let ch = w.channels.map(c => highpass(c, w.sr, 80));
      const out = [];
      for (let k = 0; k < ch.length; k++) out.push(await reduceNoise(ch[k], 0.6, f => prog.set((k + f) / ch.length, 'Reducing background noise…'), frame));
      await frame();
      ch = out.map(c => studioVoice(c, w.sr));
      w.channels = normalizeLoudness(ch, w.sr, -16).channels;
    }

    async function stepTranscribe(w) {
      const info = await fetch('/asr/info', { signal: ac.signal }).then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (!info?.available) throw new Error('The accurate speech engine is not installed. Run the start file once more, or use the Audio Transcriber tool (it can also work inside the browser).');
      // 16 kHz mono from the current working audio
      const mono = mixToMono(w.channels), ratio = w.sr / 16000, n = Math.floor(mono.length / ratio), pcm = new Int16Array(n);
      for (let i = 0; i < n; i++) { const v = mono[Math.floor(i * ratio)]; pcm[i] = (v > 1 ? 1 : v < -1 ? -1 : v) * 32767; }
      const model = (info.models.find(m => m.id === 'accurate') || info.models[0]).id;
      const resp = await fetch(`/asr?model=${encodeURIComponent(model)}&language=${encodeURIComponent(current.language)}`, { method: 'POST', body: pcm.buffer, signal: ac.signal, headers: { 'Content-Type': 'application/octet-stream' } });
      if (!resp.ok) { let m = 'The speech engine could not start.'; try { m = (await resp.json()).error || m; } catch { /* keep */ } throw new Error(m); }
      const reader = resp.body.getReader(), dec = new TextDecoder(), words = [];
      let buf = '', failed = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          let m; try { m = JSON.parse(line); } catch { continue; }
          if (m.type === 'words') { words.push(...m.words); prog.set(m.frac, `Writing down the speech… ${Math.round(m.frac * 100)}%`); }
          else if (m.type === 'status') prog.set(null, m.text);
          else if (m.type === 'error') failed = m.message;
        }
      }
      if (failed) throw new Error(failed);
      if (!words.length) throw new Error('No speech was found in this recording.');
      words.sort((a, b) => a.s - b.s);
      segmentWords(words, { sentence: true, pause: 1.5 });
      w.rows = rowsFromFlags(words);
    }

    async function stepCompress(w) {
      prog.set(null, 'Making the MP3…');
      const mono = [new Float32Array(mixToMono(w.channels))];
      w.mp3 = await encodeMp3(mono, w.sr, 96, { signal: ac.signal, onProgress: f => prog.set(f, `Making the MP3… ${Math.round(f * 100)}%`) });
    }

    /* ---- run */
    async function run() {
      if (busy) return;
      const chosen = current.steps.filter(id => checks.get(id)?.checked);
      if (!chosen.length) { toast('Switch on at least one step.'); return; }
      busy = true; ac = new AbortController(); runBtn.disabled = true; stopBtn.hidden = false;
      errorSlot.replaceChildren(); log.replaceChildren(); log.hidden = true; audioOut.clear(); textOut.hidden = true; textOut.replaceChildren();
      const st = loader.state;
      const w = { channels: st.buffer ? bufferChannels(st.buffer).map(c => new Float32Array(c)) : [], sr: st.buffer?.sampleRate || 44100, name: st.file ? baseName(st.file.name) : 'agent' };
      const t0 = performance.now();
      try {
        for (const id of chosen) {
          const li = addLog(`${STEPS[id].label} …`);
          if (id !== 'voiceover' && !w.channels.length) throw new Error('Add a recording first.');
          prog.set(0, STEPS[id].label);
          if (id === 'voiceover') await stepVoiceover(w);
          else if (id === 'vocals' || id === 'music') await stepSeparate(w, id);
          else if (id === 'clean') await stepClean(w);
          else if (id === 'transcribe') await stepTranscribe(w);
          else if (id === 'compress') await stepCompress(w);
          li.textContent = `Done — ${STEPS[id].label}`; li.classList.add('done');
        }
        prog.hide();
        showOutputs(w, chosen, (performance.now() - t0) / 1000);
      } catch (e) {
        prog.hide();
        if (!isAbort(e)) errorSlot.replaceChildren(notice('error', e.message || 'The agent could not finish.'));
        else addLog('Stopped.');
      } finally { busy = false; stopBtn.hidden = true; replan(); }
    }

    function showOutputs(w, chosen, secs) {
      const changed = chosen.some(s => ['vocals', 'music', 'clean', 'voiceover'].includes(s));
      if (changed && w.channels.length) audioOut.show({ channels: w.channels, sampleRate: w.sr, name: `${w.name}-agent` });
      if (w.mp3) {
        const b = h('button', { type: 'button', class: 'btn' }, icon('download', 16), `Download the small MP3`);
        b.addEventListener('click', () => downloadBlob(w.mp3, `${w.name}-small.mp3`));
        textOut.hidden = false; textOut.append(h('div', { class: 'result-head' }, h('h3', null, 'Small file')), h('div', { class: 'muted small' }, `${(w.mp3.size / 1048576).toFixed(2)} MB`), h('div', { class: 'actions' }, b));
      }
      if (w.rows) {
        const text = transcriptText(w.rows);
        const ta = h('textarea', { class: 'text-input', rows: 12, readonly: true }); ta.value = text;
        const copy = h('button', { type: 'button', class: 'btn primary' }, icon('copy', 16), 'Copy with timestamps');
        const plainBtn = h('button', { type: 'button', class: 'btn' }, 'Copy text only');
        const save = h('button', { type: 'button', class: 'btn' }, icon('download', 16), 'Download .txt');
        const doCopy = async t => { try { await navigator.clipboard.writeText(t); toast('Copied to the clipboard.'); } catch { ta.select(); toast('Select the text and copy it.'); } };
        copy.addEventListener('click', () => doCopy(text));
        plainBtn.addEventListener('click', () => doCopy(w.rows.map(r => r.text).join('\n')));
        save.addEventListener('click', () => downloadBlob(new Blob([text + '\n'], { type: 'text/plain' }), `${w.name}-transcript.txt`));
        textOut.hidden = false;
        textOut.append(h('div', { class: 'result-head' }, h('h3', null, 'What was said')), ta, h('div', { class: 'actions' }, copy, plainBtn, save));
      }
      addLog(`All finished in ${secs < 90 ? `${Math.round(secs)} s` : fmtTime(secs)}.`);
    }

    runBtn.addEventListener('click', run);
    stopBtn.addEventListener('click', () => ac?.abort());
    ctx.keepAlive(() => busy);
    ctx.onCleanup(() => ac?.abort());

    replan();
    ctx.root.append(workspace({
      title: 'Agent',
      subtitle: 'Describe the job. The agent makes a plan, you can change it, then it does the work on this computer.',
      main: [
        h('section', { class: 'card' }, h('div', { class: 'field-label' }, 'What should I do?'), goal, chips, hint),
        h('section', { class: 'card' }, h('div', { class: 'field-label' }, 'Your recording'), loader.el),
        h('section', { class: 'card' }, planEl, h('div', { class: 'actions' }, runBtn, stopBtn), prog.el, errorSlot, log),
        audioOut.el, textOut,
      ],
      side: [],
    }));
  },
};
