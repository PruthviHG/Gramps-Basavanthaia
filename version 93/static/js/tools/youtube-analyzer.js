// YouTube analyzer: a channel's most-viewed long-form videos or Shorts (or one video) -> one report with
// thumbnail, transcript, first-minute frames, tags and category. Preview it here, download it as Word or HTML.
import { h, icon, toast, isAbort } from '../dom.js';
import { workspace, segmented, selectBox, toggle, progress, notice, field } from '../ui.js';

const MODES = [
  { value: 'long', label: 'Channel · Long-form', hint: 'Paste a channel link, like youtube.com/@name. The 10 most-viewed long videos are analyzed.' },
  { value: 'short', label: 'Channel · Shorts', hint: 'Paste a channel link, like youtube.com/@name. The 10 most-viewed Shorts are analyzed.' },
  { value: 'single', label: 'Single video', hint: 'Paste the link of one video (long-form or Short).' },
];

export default {
  mount(ctx) {
    let busy = false, ac = null, mode = 'long';
    const st = { videos: new Map(), job: null };

    const urlInput = h('input', { type: 'url', class: 'field-input', placeholder: 'https://www.youtube.com/@channel', 'aria-label': 'Channel or video link', autocomplete: 'off', spellcheck: 'false' });
    const hint = h('div', { class: 'field-hint' }, MODES[0].hint);
    const modeSeg = segmented({ label: 'What to analyze', options: MODES.map(m => ({ value: m.value, label: m.label })), value: 'long', onChange: v => {
      mode = v; const m = MODES.find(x => x.value === v); hint.textContent = m.hint;
      urlInput.placeholder = v === 'single' ? 'https://www.youtube.com/watch?v=…' : 'https://www.youtube.com/@channel';
      countSel.el.parentElement.hidden = v === 'single';
    } });
    const goBtn = h('button', { type: 'button', class: 'btn primary' }, icon('play', 16), 'Analyze');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Stop');
    const errorSlot = h('div'), prog = progress();
    const list = h('div', { class: 'yt-list', hidden: true });
    const previewCard = h('section', { class: 'card yt-preview', hidden: true });

    // settings
    const countSel = selectBox({ label: 'Videos to analyze', options: ['5', '10', '15', '20'].map(v => ({ value: v, label: v === '10' ? '10 (most viewed)' : v })), value: '10' });
    const trTg = toggle({ label: 'Transcript of every video', checked: true });
    const frTg = toggle({ label: 'Frames from the first minute', checked: true });
    const everySel = selectBox({ label: 'One frame every', options: [{ value: '3', label: '3 seconds (20 frames)' }, { value: '5', label: '5 seconds (12 frames)' }, { value: '10', label: '10 seconds (6 frames)' }], value: '5' });
    const cookieSel = selectBox({ label: 'Use my browser sign-in', options: [{ value: '', label: 'No' }, { value: 'chrome', label: 'Chrome' }, { value: 'edge', label: 'Edge' }, { value: 'firefox', label: 'Firefox' }, { value: 'brave', label: 'Brave' }], value: '' });
    const keySlot = h('div', { class: 'yt-key' });
    const depSlot = h('div');

    function paintKey(hasKey) {
      const inp = h('input', { type: 'password', class: 'field-input', placeholder: 'Paste your YouTube Data API key', 'aria-label': 'YouTube API key', autocomplete: 'off' });
      const save = h('button', { type: 'button', class: 'btn small' }, 'Save key');
      save.addEventListener('click', async () => {
        const r = await fetch('/yt/key', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: inp.value.trim() }) });
        if (r.ok) { toast('Key saved on this computer.'); paintKey(true); } else toast((await r.json().catch(() => ({}))).error || 'Could not save the key.', 'error');
      });
      keySlot.replaceChildren(
        h('div', { class: 'field-label' }, 'YouTube API key'),
        hasKey ? h('div', { class: 'muted small' }, 'A key is saved on this computer. It is never shown or sent to the page.') : notice('info', 'Add a free YouTube Data API v3 key to start.'),
        h('div', { class: 'row-gap' }, inp, save));
    }
    fetch('/yt/key', { signal: ctx.signal }).then(r => r.json()).then(j => paintKey(j.has_key)).catch(() => paintKey(false));
    fetch('/yt/deps', { signal: ctx.signal }).then(r => r.json()).then(d => {
      const miss = [!d.transcript && 'transcripts', !d.frames && 'frames', !d.docx && 'the Word file'].filter(Boolean);
      if (miss.length) depSlot.replaceChildren(notice('error', `Not installed yet: ${miss.join(', ')}. Close this window and run the start file again; it installs them once.`));
    }).catch(() => {});

    function chip(label, state) { return h('span', { class: `yt-chip ${state}` }, label); }
    function paintList() {
      list.hidden = !st.videos.size;
      list.replaceChildren(...[...st.videos.values()].map((v, i) => h('div', { class: 'yt-row' },
        h('span', { class: 'agent-n' }, String(i + 1)),
        h('div', { class: 'yt-row-main' }, h('div', { class: 'yt-title' }, v.title), h('div', { class: 'muted small' }, `${v.views.toLocaleString()} views · ${v.durationText}${v.category ? ' · ' + v.category : ''}`)),
        h('div', { class: 'yt-chips' }, ...['thumb', 'transcript', 'frames'].filter(k => v.state[k] !== 'off').map(k => {
          const s = v.state[k];
          return h('span', { class: `yt-chip ${s}`, title: v.err?.[k] || '' }, `${k === 'thumb' ? 'Thumbnail' : k === 'transcript' ? 'Transcript' : 'Frames'} ${s === 'ok' ? '✓' : s === 'fail' ? '✕' : '…'}`);
        })))));
    }

    function handle(m) {
      if (m.type === 'status') prog.set(null, m.text);
      else if (m.type === 'channel') prog.set(null, `Channel: ${m.channel.title}`);
      else if (m.type === 'videos') {
        for (const v of m.items) st.videos.set(v.id, { ...v, err: {}, state: { thumb: 'wait', transcript: trTg.checked ? 'wait' : 'off', frames: frTg.checked ? 'wait' : 'off' } });
        paintList();
      } else if (m.type === 'item') {
        const v = st.videos.get(m.id); if (!v) return;
        v.state[m.what] = m.ok ? 'ok' : 'fail'; if (!m.ok) v.err[m.what] = m.error;
        const total = st.videos.size * (1 + (trTg.checked ? 1 : 0) + (frTg.checked ? 1 : 0));
        st.done = (st.done || 0) + 1; prog.set(Math.min(0.97, st.done / total), `Collecting… ${st.done} of ${total}`);
        paintList();
      } else if (m.type === 'error') { fail(m.message); }
      else if (m.type === 'done') { finish(m); }
    }

    function fail(message) {
      end(); errorSlot.replaceChildren(notice('error', message));
    }
    function end() { busy = false; goBtn.disabled = false; stopBtn.hidden = true; prog.hide(); }

    function finish(m) {
      end();
      st.job = m.job;
      const base = `/yt/file/${m.job}`;
      const frame = h('iframe', { class: 'yt-frame', src: `${base}/report.html`, title: 'Report preview' });
      const word = h('a', { class: 'btn primary', href: `${base}/report.docx`, download: 'youtube-analysis.docx' }, icon('download', 16), 'Download Word (.docx)');
      const htmlB = h('a', { class: 'btn', href: `${base}/download.html`, download: 'youtube-analysis.html' }, icon('download', 16), 'Download HTML');
      const open = h('a', { class: 'btn', href: `${base}/report.html`, target: '_blank', rel: 'noopener' }, 'Open in a new tab');
      previewCard.hidden = false;
      previewCard.replaceChildren(
        h('div', { class: 'result-head' }, h('h3', null, m.title), h('div', { class: 'muted small' }, m.problems ? `${m.problems} item(s) could not be collected — see the marks above; the report says why.` : 'Everything was collected.')),
        h('div', { class: 'actions' }, word, htmlB, open), frame);
      previewCard.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    }

    async function run() {
      if (busy) return;
      const url = urlInput.value.trim();
      if (!url) { urlInput.focus(); toast('Paste a link first.'); return; }
      busy = true; ac = new AbortController(); goBtn.disabled = true; stopBtn.hidden = false;
      errorSlot.replaceChildren(); previewCard.hidden = true; previewCard.replaceChildren(); st.videos.clear(); st.done = 0; paintList();
      prog.set(null, 'Starting…');
      try {
        const resp = await fetch('/yt/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: ac.signal,
          body: JSON.stringify({ url, mode, count: Number(countSel.value), transcript: trTg.checked, frames: frTg.checked, every: Number(everySel.value), cookies: cookieSel.value }) });
        if (!resp.ok) { let msg = 'Could not start.'; try { msg = (await resp.json()).error || msg; } catch { /* keep */ } return fail(msg); }
        const reader = resp.body.getReader(), dec = new TextDecoder();
        let buf = '', ended = false;
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            let m; try { m = JSON.parse(line); } catch { continue; }
            if (m.type === 'done' || m.type === 'error') ended = true;
            handle(m);
          }
        }
        if (!ended && busy) fail('The analysis stopped before it finished. Check the black window for details.');
      } catch (e) {
        if (isAbort(e) || ac.signal.aborted) { end(); errorSlot.replaceChildren(notice('info', 'Stopped.')); }
        else fail('Could not reach the app on this computer. Is the black window still open?');
      }
    }
    goBtn.addEventListener('click', run);
    stopBtn.addEventListener('click', () => ac?.abort());
    urlInput.addEventListener('keydown', e => { if (e.key === 'Enter') run(); });
    ctx.keepAlive(() => busy);
    ctx.onCleanup(() => ac?.abort());

    ctx.root.append(workspace({
      title: 'YouTube Analyzer',
      subtitle: 'See what works on a channel: the most-viewed videos with thumbnails, transcripts, first-minute frames, tags and categories in one document.',
      main: [
        h('section', { class: 'card' }, modeSeg.el, h('div', { class: 'field' }, h('div', { class: 'field-label' }, 'Link'), urlInput, hint),
          h('div', { class: 'actions' }, goBtn, stopBtn), prog.el, errorSlot, depSlot),
        list,
        previewCard,
      ],
      side: [
        h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Settings')), field('Videos to analyze', countSel.el), trTg.el, frTg.el, field('One frame every', everySel.el), field('Use my browser sign-in', cookieSel.el, 'Only needed if frames fail with a message asking to sign in.')),
        h('section', { class: 'card' }, keySlot),
      ],
    }));
  },
};
