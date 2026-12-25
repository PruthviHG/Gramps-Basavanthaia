// Video & Audio Merger: put a sound track on a video, or join several videos into one. Everything is made in the
// browser (VP9 + Opus in a WebM file), nothing is uploaded.
import { h, icon, toast, fmtTime, isAbort, abortError, nextFrame } from '../dom.js';
import { workspace, segmented, selectBox, slider, toggle, progress, notice, dropzone, fileChip, field } from '../ui.js';
import { decodeFile, bufferChannels, baseName } from '../audio.js';
import { hasWebCodecs, NEEDS_CHROME, createVideoEncoder, encodeOpus, waitForQueue } from '../codecs.js';
import { WebMWriter } from '../webm.js';
import { videoResult } from './_video.js';
import { reveal, scrollToSee } from '../motion.js';

const SR = 48000, FPS = 30;
const isVideo = f => /^video\//.test(f.type) || /\.(mp4|mov|webm|mkv|m4v|avi)$/i.test(f.name);

async function openVideo(file) {
  const url = URL.createObjectURL(file);
  const v = h('video', { muted: true, preload: 'auto', playsinline: true, src: url });
  await new Promise((res, rej) => { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error(`“${file.name}” could not be opened as a video.`)), { once: true }); });
  if (!v.videoWidth) { URL.revokeObjectURL(url); throw new Error(`“${file.name}” has no picture.`); }
  return { file, url, duration: v.duration, w: v.videoWidth, h: v.videoHeight };
}
const stereo = ch => (ch.length === 1 ? [ch[0], ch[0]] : ch.slice(0, 2));
async function soundOf(file, seconds) {           // a video without sound counts as silence
  const n = Math.round(seconds * SR);
  try { const ch = stereo(bufferChannels(await decodeFile(file, SR))); return ch.map(c => { const o = new Float32Array(n); o.set(c.subarray(0, n)); return o; }); }
  catch { return [new Float32Array(n), new Float32Array(n)]; }
}

function makeTool(fixed, heading) {
  return {
  mount(ctx) {
    let busy = false, ac = null, mode = 'sound';
    const st = { video: null, audio: null, clips: [] };
    const result = videoResult(ctx, { title: 'Merged video' });
    const errorSlot = h('div'), prog = progress();
    const goBtn = h('button', { type: 'button', class: 'btn primary', disabled: true }, icon('play', 16), 'Merge');
    const stopBtn = h('button', { type: 'button', class: 'btn', hidden: true }, icon('stop', 14), 'Cancel');

    // ---------- settings
    const vsize = selectBox({ label: 'Video size', options: [{ value: '480', label: '480p (fastest)' }, { value: '720', label: '720p' }, { value: '1080', label: '1080p' }, { value: '0', label: 'Same size as the original (best)' }], value: '1080' });
    const origVol = slider({ label: 'Original sound', min: 0, max: 150, step: 5, decimals: 0, suffix: '%', nudge: 5, defaultValue: 100, value: 100, labelStep: 50, majorStep: 50 });
    const newVol = slider({ label: 'New audio', min: 0, max: 150, step: 5, decimals: 0, suffix: '%', nudge: 5, defaultValue: 100, value: 100, labelStep: 50, majorStep: 50 });
    const offset = slider({ label: 'New audio starts at', min: 0, max: 30, step: 0.5, decimals: 1, suffix: ' s', nudge: 0.5, defaultValue: 0, value: 0, labelStep: 10, majorStep: 10 });
    const loop = toggle({ label: 'Repeat the audio if it is shorter than the video', checked: true });
    const fade = toggle({ label: 'Fade the audio out at the end', checked: true });
    const fmtSel = selectBox({ label: 'Save as', options: [{ value: 'mp4', label: 'MP4 (plays everywhere)' }, { value: 'mkv', label: 'MKV' }, { value: 'mov', label: 'MOV' }], value: 'mp4' });
    const shortest = toggle({ label: 'Stop when the shorter one ends', checked: false });
    const soundOpts = h('div', { class: 'stack' }, origVol.el, newVol.el, offset.el, loop.el, fade.el, shortest.el);
    const fmtField = field('Save as', fmtSel.el); fmtField.hidden = true;
    let server = null;                                              // the FFmpeg engine on this computer, when it is there
    fetch('/merge/info', { signal: ctx.signal }).then(r => (r.ok ? r.json() : null)).then(i => { if (i?.ffmpeg) { server = i; fmtField.hidden = false; } shortest.el.hidden = !server; }).catch(() => {});
    shortest.el.hidden = true;

    // ---------- what to merge
    const slotV = h('div'), slotA = h('div'), listEl = h('div', { class: 'stack' }), clipsZone = h('div');
    const seg = segmented({ label: 'What to do', options: [{ value: 'sound', label: 'Add audio to a video' }, { value: 'join', label: 'Join videos' }], value: 'sound', onChange: v => {
      mode = v; soundBox.hidden = v !== 'sound'; joinBox.hidden = v !== 'join'; soundOpts.hidden = v !== 'sound'; result.clear(); errorSlot.replaceChildren(); paint(); } });

    const vZone = dropzone({ title: 'Drop the video here, or click to choose', hint: 'MP4, MOV, WEBM, MKV', compact: true, onFiles: async f => { try { setVideo(await openVideo(f.find(isVideo) || f[0])); } catch (e) { toast(e.message, 'error'); } } });
    const aZone = dropzone({ title: 'Drop the audio here, or click to choose', hint: 'Music, voiceover, any common format', compact: true, onFiles: f => { st.audio = f[0]; paint(); } });
    const jZone = dropzone({ title: 'Drop videos here, or click to choose', multiple: true, compact: true, onFiles: async fs => {
      const nat = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      for (const f of fs.filter(isVideo).sort((a, b) => nat.compare(a.name, b.name))) { try { st.clips.push(await openVideo(f)); } catch (e) { toast(e.message, 'error'); } paint(); } } });

    function setVideo(v) { if (st.video) URL.revokeObjectURL(st.video.url); st.video = v; paint(); }
    const soundBox = h('div', { class: 'stack' }, h('div', { class: 'field-label' }, '1 · Video'), slotV, h('div', { class: 'field-label' }, '2 · Audio'), slotA);
    const joinBox = h('div', { class: 'stack', hidden: true }, listEl, jZone);
    soundOpts.hidden = false;

    let drag = -1;
    function paint() {
      slotV.replaceChildren(st.video ? fileChip({ name: st.video.file.name, meta: `${fmtTime(st.video.duration)} · ${st.video.w}×${st.video.h}`, onRemove: () => setVideo(null), removeLabel: 'Remove this video' }) : vZone);
      slotA.replaceChildren(st.audio ? fileChip({ name: st.audio.name, onRemove: () => { st.audio = null; paint(); }, removeLabel: 'Remove this audio' }) : aZone);
      listEl.replaceChildren(...st.clips.map((c, i) => {
        const mv = (d) => { const j = i + d; if (j < 0 || j >= st.clips.length) return; [st.clips[i], st.clips[j]] = [st.clips[j], st.clips[i]]; paint(); };
        const b = (ic, label, fn, dis) => { const x = h('button', { type: 'button', class: 'icon-btn', 'aria-label': label, title: label, disabled: dis }, icon(ic, 16)); x.addEventListener('click', fn); return x; };
        const row = h('div', { class: 'file-chip', draggable: 'true', style: 'cursor:grab' }, h('span', { class: 'agent-n' }, String(i + 1)),
          h('div', { class: 'file-info' }, h('div', { class: 'file-name', title: c.file.name }, c.file.name), h('div', { class: 'file-meta' }, `${fmtTime(c.duration)} · ${c.w}×${c.h}`)),
          b('chevronUp', 'Move up', () => mv(-1), i === 0),
          b('chevronDown', 'Move down', () => mv(1), i === st.clips.length - 1),
          b('x', 'Remove', () => { URL.revokeObjectURL(c.url); st.clips.splice(i, 1); paint(); }));
        row.addEventListener('dragstart', e => { drag = i; e.dataTransfer.effectAllowed = 'move'; try { e.dataTransfer.setData('text/plain', String(i)); } catch { /* some browsers */ } row.style.opacity = '.5'; });
        row.addEventListener('dragend', () => { drag = -1; row.style.opacity = ''; });
        row.addEventListener('dragover', e => { if (drag >= 0) { e.preventDefault(); e.stopPropagation(); e.dataTransfer.dropEffect = 'move'; } });
        row.addEventListener('drop', e => {
          if (drag < 0) return;
          e.preventDefault(); e.stopPropagation();
          const [m] = st.clips.splice(drag, 1); st.clips.splice(i, 0, m); drag = -1; paint();
        });
        return row;
      }));
      goBtn.disabled = busy || (mode === 'sound' ? !(st.video && st.audio) : st.clips.length < 2);
    }
    ctx.onCleanup(() => { st.clips.forEach(c => URL.revokeObjectURL(c.url)); if (st.video) URL.revokeObjectURL(st.video.url); ac?.abort(); });

    // ---------- the merge
    function setBusy(b) { busy = b; goBtn.hidden = b; stopBtn.hidden = !b; paint(); }
    async function run() {
      if (busy) return;
      if (!server && !hasWebCodecs()) { errorSlot.replaceChildren(notice('error', NEEDS_CHROME)); return; }
      const clips = mode === 'sound' ? [st.video] : st.clips.slice();
      errorSlot.replaceChildren(); result.clear(); sresult.hidden = true; setBusy(true);
      if (server) return runServer(clips);
      const a = ac = new AbortController(), signal = a.signal, t0 = performance.now();
      let encoder = null, encErr = null, v = null;
      try {
        prog.set(null, 'Preparing the sound…');
        const durs = clips.map(c => c.duration), total = durs.reduce((x, y) => x + y, 0), N = Math.round(total * SR);
        let left = new Float32Array(N), right = new Float32Array(N), pos = 0;
        for (let i = 0; i < clips.length; i++) {                         // the videos' own sound, end to end
          const s = await soundOf(clips[i].file, durs[i]); if (signal.aborted) throw abortError();
          const g = mode === 'sound' ? origVol.value / 100 : 1;
          for (let k = 0; k < s[0].length && pos + k < N; k++) { left[pos + k] = s[0][k] * g; right[pos + k] = s[1][k] * g; }
          pos += s[0].length;
        }
        if (mode === 'sound') {
          const m = stereo(bufferChannels(await decodeFile(st.audio, SR))), len = m[0].length, g = newVol.value / 100, from = Math.round(offset.value * SR);
          const fadeN = fade.checked ? Math.min(Math.round(2 * SR), N) : 0;
          if (len < 100) throw new Error('That audio file is empty.');
          for (let i = from; i < N; i++) {
            let k = i - from; if (k >= len) { if (!loop.checked) break; k %= len; }
            let e = g; if (fadeN && i > N - fadeN) e *= (N - i) / fadeN;
            left[i] += m[0][k] * e; right[i] += m[1][k] * e;
          }
        }
        let peak = 0; for (let i = 0; i < N; i += 2) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]));
        if (peak > 0.98) { const k = 0.98 / peak; for (let i = 0; i < N; i++) { left[i] *= k; right[i] *= k; } }
        const audio = await encodeOpus([left, right], SR, { bitrate: 192000, signal });
        left = right = null;

        const maxH = parseInt(vsize.value, 10), ref = clips[0], sc = maxH ? Math.min(1, maxH / ref.h) : 1;
        const w = Math.max(2, Math.round(ref.w * sc / 2) * 2), hh = Math.max(2, Math.round(ref.h * sc / 2) * 2);
        let mux = null;
        const made = await createVideoEncoder({ width: w, height: hh, bitrate: w * hh * FPS * 0.14, fps: FPS, onChunk: c => mux?.addVideo(c), onError: e => { encErr = e; } });
        encoder = made.enc;
        mux = new WebMWriter({ video: { width: w, height: hh, codec: made.codecId }, audio: { channels: audio.channels, sampleRate: 48000 } });
        audio.packets.forEach(p => mux.addAudioPacket(p));
        const cv = new OffscreenCanvas(w, hh), x = cv.getContext('2d', { alpha: false });
        const seek = t => new Promise((res, rej) => { const to = setTimeout(() => rej(new Error('The video stopped responding.')), 15000); v.addEventListener('seeked', () => { clearTimeout(to); res(); }, { once: true }); v.currentTime = t; });
        const frames = clips.map(c => Math.max(1, Math.round(c.duration * FPS))), all = frames.reduce((p, q) => p + q, 0);
        let n = 0;
        for (let ci = 0; ci < clips.length; ci++) {
          v = h('video', { muted: true, preload: 'auto', playsinline: true, src: clips[ci].url });
          await new Promise((res, rej) => { if (v.readyState >= 2) res(); else { v.addEventListener('loadeddata', res, { once: true }); v.addEventListener('error', () => rej(new Error('A video could not be opened.')), { once: true }); } });
          const fit = Math.min(w / v.videoWidth, hh / v.videoHeight), dw = v.videoWidth * fit, dh = v.videoHeight * fit;
          for (let i = 0; i < frames[ci]; i++, n++) {
            if (signal.aborted) throw abortError();
            if (encErr) throw encErr;
            await seek(Math.min(i / FPS, Math.max(0, v.duration - 0.02)));
            x.fillStyle = '#000'; x.fillRect(0, 0, w, hh);                 // different shapes are fitted, not stretched
            x.drawImage(v, (w - dw) / 2, (hh - dh) / 2, dw, dh);
            const fr = new VideoFrame(cv, { timestamp: Math.round((n * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
            encoder.encode(fr, { keyFrame: n % (FPS * 3) === 0 }); fr.close();
            await waitForQueue(encoder, 6);
            if (n % 8 === 0) { const f = n / all, el = (performance.now() - t0) / 1000; prog.set(0.05 + f * 0.93, `Making the video… ${Math.round(f * 100)}%${f > 0.03 ? ` · about ${fmtTime(Math.max(0, el / f - el))} left` : ''}`); await nextFrame(); }
          }
          v.removeAttribute('src'); v.load?.();
        }
        prog.set(0.99, 'Finishing…');
        await encoder.flush(); encoder.close(); encoder = null;
        if (encErr) throw encErr;
        const blob = mux.finish();
        if (!ctx.alive || signal.aborted) return;
        prog.hide(); setBusy(false); ac = null;
        result.show({ blob, name: mode === 'sound' ? `${baseName(st.video.file.name)}-with-audio` : 'joined-video', duration: total, note: `Took ${fmtTime((performance.now() - t0) / 1000)}. WebM (VP9 + Opus).` });
      } catch (e) {
        try { encoder?.close(); } catch { /* closed */ }
        prog.hide(); setBusy(false); ac = null;
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', e.message || 'Could not merge.'));
      }
    }
    // ---- the fast way: FFmpeg on this computer copies the picture (no re-encode) and mixes the sound
    const sresult = h('section', { class: 'card result', hidden: true });
    ctx.onCleanup(() => { sresult.replaceChildren(); });
    async function runServer(clips) {
      const a = ac = new AbortController(), signal = a.signal;
      let id = null;
      try {
        prog.set(null, 'Sending the files…');
        const fd = new FormData();
        fd.append('mode', mode);
        clips.forEach(c => fd.append('video', c.file, c.file.name));
        if (mode === 'sound') fd.append('audio', st.audio, st.audio.name);
        const maxH = parseInt(vsize.value, 10), ref = clips[0], sc = maxH ? Math.min(1, maxH / ref.h) : 1;
        Object.entries({ format: fmtSel.value, durations: clips.map(c => c.duration.toFixed(3)).join(','), name: clips[0].file.name,
          orig_vol: origVol.value, new_vol: newVol.value, offset: offset.value, loop: loop.checked ? 1 : 0, fade: fade.checked ? 1 : 0, shortest: shortest.checked ? 1 : 0,
          w: Math.round(ref.w * sc), h: Math.round(ref.h * sc), fps: 30, bitrate: 192 }).forEach(([k, v]) => fd.append(k, v));
        const r = await fetch('/merge/start', { method: 'POST', body: fd, signal });
        const j = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(j.error || 'The merge could not start.');
        id = j.id;
        for (;;) {
          await new Promise(res => setTimeout(res, 400));
          if (signal.aborted) throw abortError();
          const s = await (await fetch(`/merge/status/${id}`, { signal })).json();
          if (s.state === 'error') throw new Error(s.message || 'The merge failed.');
          if (s.state === 'done') { done(id, s); return; }
          prog.set(0.03 + s.progress * 0.95, `Merging… ${Math.round(s.progress * 100)}%`);
        }
      } catch (e) {
        if (id && signal.aborted) fetch(`/merge/cancel/${id}`, { method: 'POST' }).catch(() => {});
        prog.hide(); setBusy(false); ac = null;
        if (!isAbort(e) && !signal.aborted) errorSlot.replaceChildren(notice('error', e.message || 'Could not merge.'));
      }
    }
    function done(id, s) {
      prog.hide(); setBusy(false); ac = null;
      const url = `/merge/file/${id}`, playable = !!document.createElement('video').canPlayType(s.format === 'mkv' ? 'video/x-matroska' : s.format === 'mov' ? 'video/quicktime' : 'video/mp4');
      const dl = h('a', { class: 'btn primary', href: `${url}?dl=1`, download: '' }, icon('download', 16), `Download .${s.format}`);
      sresult.replaceChildren(h('div', { class: 'result-head' }, h('h3', null, 'Merged video'), h('div', { class: 'muted small' }, `Took ${fmtTime(s.took || 0)} · ${s.how}`)),
        playable ? h('video', { class: 'video-preview', controls: true, playsinline: true, preload: 'metadata', src: url }) : null, h('div', { class: 'actions' }, dl));
      sresult.hidden = false; reveal(sresult); scrollToSee(sresult);
    }
    goBtn.addEventListener('click', run);
    stopBtn.addEventListener('click', () => ac?.abort());
    ctx.keepAlive(() => busy);
    if (fixed) { mode = fixed; seg.el.hidden = true; soundBox.hidden = fixed !== 'sound'; joinBox.hidden = fixed !== 'join'; soundOpts.hidden = fixed !== 'sound'; }
    paint();

    ctx.root.append(workspace({
      title: heading,
      main: [h('section', { class: 'card stack' }, seg.el, soundBox, joinBox, h('div', { class: 'actions' }, goBtn, stopBtn), prog.el, errorSlot), result.el, sresult],
      side: [h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Settings')), soundOpts, fmtField, field('Video size', vsize.el))],
    }));
  },
  };
}

export const joiner = makeTool('join', 'Video Merger');
export default makeTool('sound', 'Add Audio to Video');
