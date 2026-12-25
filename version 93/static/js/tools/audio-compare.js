// Audio Compare: load two to four recordings, hear them in perfect sync (together or one at a time), and see every
// measurable difference side by side. Everything is measured in the browser; FFmpeg adds the exact file facts.
import { h, icon, fmtTime, fmtBytes, toast } from '../dom.js';
import { workspace, dropzone, segmented, toggle, notice, field, disclosure } from '../ui.js';
import { decodeArrayBuffer, bufferChannels, buildPeaks } from '../audio.js';
import { createPlayer } from '../player.js';
import { loudness } from '../clean.js';
import { COLORS, LABELS, SyncAudio, measureAudio, analyseSpectrum, spectrumFacts, monoOf, findOffset, compareSamples, bandDiff, drawWave } from '../compare.js';
import { metricTable, trackRow, fx, hz, kbps, qualityBanner } from '../compare-ui.js';

const SR = 44100, MAX = 4;
const BANDS = [['sub', 'Sub bass 20–60 Hz'], ['bass', 'Bass 60–250 Hz'], ['lowMid', 'Low mids 250–500 Hz'], ['mid', 'Mids 0.5–2 kHz'], ['presence', 'Presence 2–6 kHz'], ['air', 'Air 6 kHz and up']];

async function sha256(ab) { try { const d = await crypto.subtle.digest('SHA-256', ab); return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join(''); } catch { return null; } }
async function probe(file, signal) {
  try {
    const fd = new FormData(); fd.append('file', file, file.name);
    const r = await fetch('/compare/probe', { method: 'POST', body: fd, signal });
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

export default {
  mount(ctx) {
    const engine = new SyncAudio();
    const tracks = [];                                  // { file, name, ab, channels, sr, buffer, peaks, spec, facts, m, hash, probe, waveEl, specEl, phEl }
    let listen = 'all', match = false, raf = 0, busy = 0;
    const errorSlot = h('div'), listSlot = h('div', { class: 'stack' }), visSlot = h('div', { class: 'stack' });
    const tableSlot = h('div'), pairSlot = h('div', { class: 'stack' }), balanceSlot = h('div');
    const playerBox = h('div');
    const player = createPlayer(engine, { label: 'Synced player' });
    playerBox.append(player.el);
    ctx.onCleanup(() => { player.destroy(); engine.destroy(); cancelAnimationFrame(raf); });
    ctx.keepAlive?.(() => busy > 0);

    const zone = dropzone({ title: 'Drop two to four recordings, or click to choose', multiple: true, compact: true, onFiles: files => add(files) });
    const listenSeg = h('div');
    const matchTg = toggle({ label: 'Match loudness while listening', checked: false, onChange: v => { match = v; applyListen(); } });

    function refreshListen() {
      listenSeg.replaceChildren();
      if (tracks.length < 2) return;
      const options = [{ value: 'all', label: 'All together' }, ...tracks.map((_, i) => ({ value: String(i), label: LABELS[i] }))];
      if (listen !== 'all' && !tracks[+listen]) listen = 'all';
      const seg = segmented({ label: 'Hear', options, value: listen, onChange: v => { listen = v; applyListen(); paintList(); } });
      listenSeg.append(seg.el);
    }
    function applyListen() {
      engine.setListen(tracks.map((_, i) => listen === 'all' || +listen === i));
      engine.setMatch(match ? levelMatch() : tracks.map(() => 0));
    }
    function levelMatch() {            // bring every file to the loudness of the quietest, so louder never sounds "better"
      const l = tracks.map(t => t.m.lufs).map(v => (Number.isFinite(v) ? v : -70));
      const lo = Math.min(...l);
      return l.map(v => lo - v);
    }

    async function add(files) {
      const room = MAX - tracks.length;
      if (room <= 0) { toast(`Up to ${MAX} recordings at a time.`, 'error'); return; }
      const take = [...files].slice(0, room);
      if (files.length > room) toast(`Only ${MAX} fit; the first ${room} were added.`);
      busy++; errorSlot.replaceChildren(); 
      const note = h('div', { class: 'muted small' }, 'Reading and measuring…'); listSlot.append(note);
      for (const f of take) {
        try {
          const ab = await f.arrayBuffer();
          const [hash, buf] = await Promise.all([sha256(ab), decodeArrayBuffer(ab.slice(0), SR)]);
          const channels = bufferChannels(buf).map(c => Float32Array.from(c));
          const mono = monoOf(channels);
          const m = measureAudio(channels, SR);
          const spec = analyseSpectrum(mono, SR);
          const t = { file: f, name: f.name, size: f.size, hash, buffer: buf, channels, mono, m, spec, facts: spectrumFacts(spec.avg, spec.binHz), peaks: buildPeaks(channels, Math.max(64, Math.round(channels[0].length / 2000))), probe: null };
          tracks.push(t);
          probe(f).then(p => { t.probe = p || false; renderTable(); });
          rebuild();
          await new Promise(r => setTimeout(r, 0));
        } catch (e) { errorSlot.replaceChildren(notice('error', `“${f.name}” could not be read as audio.`)); }
      }
      note.remove(); busy--; rebuild();
    }

    function remove(i) { tracks.splice(i, 1); listen = 'all'; rebuild(); }

    function paintList() {
      listSlot.replaceChildren(...tracks.map((t, i) => trackRow({ i, name: t.name, soloOn: listen === String(i), meta: `${fmtTime(t.m.duration)} · ${fmtBytes(t.size)}`,
        onSolo: () => { listen = listen === String(i) ? 'all' : String(i); applyListen(); refreshListen(); paintList(); }, onRemove: () => remove(i) })));
    }

    function rebuild() {
      engine.setTracks(tracks.map(t => t.buffer));
      refreshListen(); applyListen(); paintList();
      visSlot.classList.toggle('dense', tracks.length >= 3);
      visSlot.replaceChildren(...tracks.map((t, i) => visual(t, i)));
      zone.hidden = tracks.length >= MAX;
      const D = engine.duration || 1;
      tracks.forEach(t => { if (t.innerEl) t.innerEl.style.width = `${t.m.duration / D * 100}%`; });
      requestAnimationFrame(() => { tracks.forEach((t, i) => paintVisual(t, i)); });
      renderTable(); renderPairs(); renderBalance();
    }

    function visual(t, i) {
      const wave = h('canvas', { class: 'wv' }), sp = h('canvas', { class: 'sp', width: t.spec.w, height: t.spec.h }), ph = h('div', { class: 'ph' });
      const tag = h('span', { class: 'mt-tag tagc', style: `background:${COLORS[i]}` }, LABELS[i]);
      const inner = h('div', { class: 'cmp-inner' }, wave, sp);
      const box = h('div', { class: 'cmp-vis' }, tag, inner, ph);
      t.innerEl = inner;
      box.addEventListener('click', e => { const r = box.getBoundingClientRect(); engine.seek((e.clientX - r.left) / r.width * engine.duration); });
      t.waveEl = wave; t.specEl = sp; t.phEl = ph;
      return box;
    }
    function paintVisual(t, i) {
      if (!t.waveEl?.isConnected) return;
      drawWave(t.waveEl, t.peaks, COLORS[i]);
      const g = t.specEl.getContext('2d'); g.putImageData(new ImageData(t.spec.img, t.spec.w, t.spec.h), 0, 0);
    }
    function movePlayheads() {
      const D = engine.duration || 1, t = engine.time;
      for (const k of tracks) if (k.phEl) { k.phEl.style.left = `${Math.min(100, t / D * 100)}%`; k.phEl.style.opacity = t > k.m.duration + 0.05 ? '.25' : '1'; }
    }
    engine.on(() => { movePlayheads(); if (engine.playing && !raf) raf = requestAnimationFrame(loop); });
    function loop() { raf = 0; movePlayheads(); if (engine.playing) raf = requestAnimationFrame(loop); }
    window.addEventListener('resize', () => tracks.forEach((t, i) => paintVisual(t, i)));

    /* ---------------- measurements */
    /** 0–100 from what can be measured: how the sound was stored, how far up it reaches, how clean it is, whether it clips. */
    function scoreAudio() {
      const ps = tracks.map(t => t.probe || null);
      if (ps.some(p => p === null)) return null;                                   // wait for the file facts
      const reasons = tracks.map(() => []);
      const sc = tracks.map((t, i) => {
        const a = ps[i]?.audio, codec = (a?.codec || '').toLowerCase();
        const lossless = /^(pcm|flac|alac|wavpack|tta|ape)/.test(codec);
        const kb = (a?.bitrate || ps[i]?.bitrate || 0) / 1000;
        const enc = lossless ? 1 : Math.min(0.95, kb / 256) * (/opus/.test(codec) ? 1.3 : /aac/.test(codec) ? 1.15 : 1);
        const bw = Math.min(1, t.facts.topHz / 20000);
        const noise = Math.max(0, Math.min(1, (t.m.rmsDb - t.m.noiseFloorDb - 20) / 60));        // how far the sound stands above its own background
        const clipPen = Math.min(1, t.m.clipped / (t.m.duration * SR * 0.0005 + 1));
        return 100 * (0.35 * Math.min(1, enc) + 0.30 * bw + 0.20 * noise + 0.15 * (1 - clipPen));
      });
      const w = sc.indexOf(Math.max(...sc));
      tracks.forEach((t, i) => { if (i !== w) return; const o = tracks.filter((_, k) => k !== i); const r = reasons[i];
        if (t.facts.topHz > Math.max(...o.map(x => x.facts.topHz)) * 1.1) r.push('reaches higher frequencies');
        if (t.m.rmsDb - t.m.noiseFloorDb > Math.max(...o.map(x => x.m.rmsDb - x.m.noiseFloorDb)) + 3) r.push('cleaner background');
        if (t.m.clipped < Math.min(...o.map(x => x.m.clipped))) r.push('less clipping');
        const ka = (ps[i]?.audio?.bitrate || 0), kb2 = Math.max(...o.map((_, k) => ps[tracks.indexOf(o[k])]?.audio?.bitrate || 0));
        if (ka > kb2 * 1.2) r.push('more data per second'); });
      return { sc, reasons };
    }
    function renderTable() {
      tableSlot.replaceChildren();
      if (!tracks.length) return;
      const P = tracks.map(t => t.probe || null), pa = P.map(p => p?.audio || null), L = P.map(p => p?.loudness || null);
      const num = f => tracks.map((t, i) => f(t, i));
      const rows = [
        { group: 'File', label: 'Size', vals: tracks.map(t => fmtBytes(t.size)), nums: tracks.map(t => t.size / 1048576), digits: 2, unit: 'MB' },
        { label: 'Container', vals: P.map(p => p?.container?.split(',')[0] || null) },
        { label: 'Codec', vals: pa.map(a => (a ? `${a.codec}${a.profile ? ` (${a.profile})` : ''}` : null)) },
        { best: 'high', label: 'Bitrate', vals: pa.map((a, i) => kbps(a?.bitrate || P[i]?.bitrate)), nums: pa.map((a, i) => (a?.bitrate || P[i]?.bitrate || 0) / 1000 || null), digits: 0, unit: 'kb/s' },
        { best: 'high', label: 'Sample rate', vals: pa.map(a => (a?.rate ? `${a.rate} Hz` : null)), nums: pa.map(a => a?.rate || null), digits: 0, unit: 'Hz' },
        { label: 'Bit depth', vals: pa.map(a => (a?.bits ? `${a.bits}-bit${/flt|dbl/.test(a.sample_fmt || '') ? ' float' : ''}` : null)) },
        { label: 'Channels', vals: tracks.map((t, i) => (pa[i]?.layout ? `${pa[i].layout}` : t.m.channels === 1 ? 'mono' : `${t.m.channels} channels`)) },
        { label: 'Length', vals: tracks.map(t => fmtTime(t.m.duration, true)), nums: tracks.map(t => t.m.duration), digits: 2, unit: 's' },
        { label: 'Checksum (SHA-256)', vals: tracks.map(t => (t.hash ? t.hash.slice(0, 12) + '…' : null)) },
        { group: 'Loudness', label: 'Integrated loudness', vals: tracks.map((t, i) => fx(L[i]?.integrated ?? t.m.lufs, 1, ' LUFS')), nums: tracks.map((t, i) => L[i]?.integrated ?? t.m.lufs), digits: 1, unit: 'LU' },
        { label: 'Loudness range', vals: tracks.map((t, i) => fx(L[i]?.range ?? t.m.loudnessRange, 1, ' LU')), nums: tracks.map((t, i) => L[i]?.range ?? t.m.loudnessRange), digits: 1, unit: 'LU' },
        { label: 'True peak', vals: tracks.map((t, i) => fx(L[i]?.true_peak ?? t.m.peakDb, 1, ' dBTP')), nums: tracks.map((t, i) => L[i]?.true_peak ?? t.m.peakDb), digits: 1, unit: 'dB' },
        { label: 'Average level (RMS)', vals: tracks.map(t => fx(t.m.rmsDb, 1, ' dBFS')), nums: tracks.map(t => t.m.rmsDb), digits: 1, unit: 'dB' },
        { label: 'Crest factor', vals: tracks.map(t => fx(t.m.crestDb, 1, ' dB')), nums: tracks.map(t => t.m.crestDb), digits: 1, unit: 'dB' },
        { best: 'low', label: 'Noise floor', vals: tracks.map(t => fx(t.m.noiseFloorDb, 1, ' dBFS')), nums: tracks.map(t => t.m.noiseFloorDb), digits: 1, unit: 'dB' },
        { label: 'Silence', vals: tracks.map(t => fx(t.m.silentPct, 1, ' %')), nums: tracks.map(t => t.m.silentPct), digits: 1, unit: '%' },
        { group: 'Quality', label: 'Clipped samples', vals: tracks.map(t => String(t.m.clipped)), nums: tracks.map(t => t.m.clipped), digits: 0 },
        { label: 'DC offset', vals: tracks.map(t => t.m.dcOffset.toExponential(1)) },
        { best: 'high', label: 'Highest frequency present', vals: tracks.map(t => hz(t.facts.topHz)), nums: tracks.map(t => t.facts.topHz), digits: 0, unit: 'Hz' },
        { best: 'high', label: 'Bandwidth (95% of energy)', vals: tracks.map(t => hz(t.facts.rolloff95)), nums: tracks.map(t => t.facts.rolloff95), digits: 0, unit: 'Hz' },
        { label: 'Brightness (centroid)', vals: tracks.map(t => hz(t.facts.centroid)), nums: tracks.map(t => t.facts.centroid), digits: 0, unit: 'Hz' },
        { label: 'Zero crossings', vals: tracks.map(t => `${Math.round(t.m.zeroCrossRate)} /s`), nums: tracks.map(t => t.m.zeroCrossRate), digits: 0 },
        ...BANDS.map(([k, name], j) => ({ group: j === 0 ? 'Energy by band' : undefined, label: name, vals: tracks.map(t => fx(t.facts.bands[k], 1, ' %')), nums: tracks.map(t => t.facts.bands[k]), digits: 1, unit: '%' })),
        { group: 'Stereo', label: 'Left–right match', vals: tracks.map(t => fx(t.m.stereoCorr, 2)), nums: tracks.map(t => t.m.stereoCorr), digits: 2 },
        { label: 'Side vs mid level', vals: tracks.map(t => fx(t.m.sideToMidDb, 1, ' dB')), nums: tracks.map(t => t.m.sideToMidDb), digits: 1, unit: 'dB' },
      ].map(r => ({ ...r, group: r.group }));
      let g = null; for (const r of rows) { if (r.group) g = r.group; else r.group = g; }          // keep group headers once
      let seen = null; for (const r of rows) { if (r.group === seen) r._same = true; seen = r.group; }
      const table = metricTable(tracks.map(t => t.name), rows.map(r => ({ ...r, group: r._same ? undefined : r.group })));
      const q = scoreAudio();
      const banner = q && qualityBanner(tracks.map(t => t.name), q.sc, q.reasons, 'Estimated from how the sound is stored (lossless or bitrate), how high in frequency it reaches, background noise and clipping.');
      tableSlot.append(h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Measurements')), banner, table));
    }

    function renderPairs() {
      pairSlot.replaceChildren();
      if (tracks.length < 2) return;
      const A = tracks[0], cards = [];
      for (let i = 1; i < tracks.length; i++) {
        const B = tracks[i];
        let off = 0, c = null;
        try { off = findOffset(A.mono, B.mono, SR); c = compareSamples(A.mono, B.mono, off); } catch { c = null; }
        const bd = bandDiff(A.facts, B.facts);
        const rows = c ? [
          ['Verdict', c.verdict], ['Timing offset', `${(off / SR * 1000).toFixed(1)} ms ${off > 0 ? `(${LABELS[i]} starts later)` : off < 0 ? `(${LABELS[i]} starts earlier)` : ''}`.trim()],
          ['Waveform match', `${(c.correlation * 100).toFixed(2)} %`], [`Level of ${LABELS[i]} against A`, `${(-c.gainDb).toFixed(2)} dB`],
          ['Samples exactly equal', `${c.identicalPct.toFixed(2)} %`], ['Left over after cancelling', `${c.nullDb.toFixed(1)} dB`], ['Left over after matching level', `${c.nullFitDb.toFixed(1)} dB`],
        ] : [['Verdict', 'These two could not be lined up.']];
        const bandRow = BANDS.map(([k, n]) => `${n.split(' ')[0]} ${bd[k] >= 0 ? '+' : '−'}${Math.abs(bd[k]).toFixed(1)}`).join('  ·  ');
        cards.push(h('section', { class: 'card stack' },
          h('div', { class: 'card-head' }, h('h2', null, h('span', { class: 'mt-tag', style: `background:${COLORS[i]}` }, LABELS[i]), `against `, h('span', { class: 'mt-tag', style: `background:${COLORS[0]}` }, 'A'))),
          h('div', { class: 'cmp-verdict' }, h('b', null, rows[0][1]), ...rows.slice(1).map(([k, v]) => h('div', { class: 'small' }, h('span', { class: 'muted' }, k + ': '), v))),
          h('div', { class: 'small muted' }, 'Tone difference (dB per band): ' + bandRow)));
      }
      pairSlot.append(...cards);
    }

    function renderBalance() {
      balanceSlot.replaceChildren();
      if (tracks.length < 1) return;
      const cv = h('canvas', { style: 'width:100%;height:220px;display:block' });
      const card = h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Frequency balance')), cv);
      balanceSlot.append(card);
      requestAnimationFrame(() => {
        const dpr = Math.min(2, window.devicePixelRatio || 1), W = cv.clientWidth || 600, H = 220;
        cv.width = W * dpr; cv.height = H * dpr; const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
        const cs = getComputedStyle(document.body), fg = cs.getPropertyValue('--text-dim') || '#888';
        const L = 38, R = 8, T = 8, B = 20, pw = W - L - R, ph = H - T - B, fmin = 30, fmax = 22050;
        const X = f => L + Math.log(f / fmin) / Math.log(fmax / fmin) * pw, Y = d => T + (1 - (d + 100) / 80) * ph;
        g.strokeStyle = 'rgba(128,128,128,.25)'; g.fillStyle = fg.trim() || '#888'; g.font = '10px sans-serif'; g.lineWidth = 1;
        for (const f of [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) { g.beginPath(); g.moveTo(X(f), T); g.lineTo(X(f), T + ph); g.stroke(); g.fillText(f >= 1000 ? f / 1000 + 'k' : String(f), X(f) - 8, H - 6); }
        for (const d of [-100, -80, -60, -40, -20]) { g.beginPath(); g.moveTo(L, Y(d)); g.lineTo(L + pw, Y(d)); g.stroke(); g.fillText(String(d), 4, Y(d) + 3); }
        tracks.forEach((t, i) => {
          g.strokeStyle = COLORS[i]; g.lineWidth = 1.6; g.beginPath(); let first = true;
          const smooth = []; const avg = t.spec.avg, bh = t.spec.binHz;
          for (let px = 0; px < pw; px += 2) {
            const f0 = fmin * Math.pow(fmax / fmin, px / pw), f1 = fmin * Math.pow(fmax / fmin, (px + 2) / pw);
            let a = Math.floor(f0 / bh), b = Math.max(a + 1, Math.floor(f1 / bh)), s = 0, n = 0;
            for (let k = a; k < b && k < avg.length; k++) { s += avg[k]; n++; }
            const d = 10 * Math.log10((n ? s / n : 1e-12) + 1e-12);
            const y = Y(Math.max(-100, d)); if (first) { g.moveTo(L + px, y); first = false; } else g.lineTo(L + px, y); smooth.push(d);
          }
          g.stroke();
        });
      });
    }
    window.addEventListener('resize', () => renderBalance());

    ctx.root.append(workspace({
      title: 'Audio Compare',
      main: [
        h('section', { class: 'card stack' }, playerBox, visSlot),
        balanceSlot, pairSlot, tableSlot,
      ],
      side: [h('section', { class: 'card stack' }, zone, listSlot, errorSlot, listenSeg, matchTg.el)],
    }));
  },
};
