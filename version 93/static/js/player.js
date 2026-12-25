// Two playback engines behind one tiny interface, plus the shared player UI.
//
//   engine.play() / pause() / seek(t) / destroy()
//   engine.time, duration, playing (user intent), buffering, growing
//   engine.on(fn) -> unsubscribe     (fn called on any state change)
//
// MediaEngine    : wraps an <audio> element (files, finished results)
// TimelineEngine : Web Audio, gapless playback of clips that keep arriving
//                  while text-to-speech is still being generated.
import { h, icon, fmtTime, clamp } from './dom.js';

class Emitter {
  constructor() { this._fns = new Set(); }
  on(fn) { this._fns.add(fn); return () => this._fns.delete(fn); }
  emit() { for (const f of [...this._fns]) { try { f(); } catch (e) { console.error(e); } } }
}

/* ------------------------------------------------------------------ MediaEngine */

const LIVE = new Set();
/** Pause every audio/video preview that is currently alive (used when you switch tools). */
export function pauseAllMedia() { for (const e of LIVE) { try { e.pause(); } catch { /* gone */ } } }

export class MediaEngine extends Emitter {
  constructor(src) {
    super();
    LIVE.add(this);
    this.audio = new Audio();
    this.audio.preload = 'auto';
    this.audio.src = src;
    this.growing = false;
    this._range = null;      // { start, end, skip } optional playback rules (cutter)
    this._raf = 0;
    for (const e of ['loadedmetadata', 'durationchange', 'timeupdate', 'play', 'pause', 'ended', 'seeked', 'waiting', 'playing', 'error']) {
      this.audio.addEventListener(e, () => this.emit());
    }
    this._dead = false;
  }
  get time() { return this.audio.currentTime || 0; }
  get duration() { const d = this.audio.duration; return Number.isFinite(d) ? d : 0; }
  get playing() { return !this.audio.paused && !this.audio.ended; }
  get buffering() { return !this.audio.paused && this.audio.readyState < 3 && !this.audio.ended; }
  async play() {
    if (this._dead) return;
    try { await this.audio.play(); }
    catch (e) { if (e && e.name !== 'AbortError') console.warn('Playback blocked:', e); }
  }
  pause() { this.audio.pause(); this._stopLoop(); }
  seek(t) { this.audio.currentTime = clamp(t, 0, this.duration || t); this.emit(); }

  /** Optional rules while playing: stop at `end`; jump over [skipFrom, skipTo). */
  setRules(rules) {
    this._range = rules;
    if (rules && !this._raf) this._loop();
    if (!rules) this._stopLoop();
  }
  _loop() {
    const tick = () => {
      this._raf = 0;
      const r = this._range;
      if (this._dead || !r) return;
      if (this.playing) {
        const t = this.audio.currentTime;
        if (r.skipFrom != null && t >= r.skipFrom && t < r.skipTo - 0.02) this.audio.currentTime = r.skipTo;
        else if (r.end != null && t >= r.end) {
          this.audio.pause();
          if (r.returnTo != null) this.audio.currentTime = r.returnTo;
          this.emit();
        }
      }
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }
  _stopLoop() { if (this._raf) cancelAnimationFrame(this._raf); this._raf = 0; }
  destroy() {
    LIVE.delete(this);
    this._dead = true;
    this._stopLoop();
    try { this.audio.pause(); this.audio.removeAttribute('src'); this.audio.load(); } catch { /* ignore */ }
    this._fns.clear();
  }
}

/* ------------------------------------------------------------------ TimelineEngine */

export class TimelineEngine extends Emitter {
  constructor({ sampleRate } = {}) {
    super();
    const AC = window.AudioContext || window.webkitAudioContext;
    try { this.ctx = sampleRate ? new AC({ sampleRate }) : new AC(); } catch { this.ctx = new AC(); }   // the device's own rate: Fish sends 44.1 kHz, so nothing is squeezed down
    this.out = this.ctx.createGain();
    this.out.connect(this.ctx.destination);
    this.clips = [];
    this.total = 0;
    this.finalized = false;
    this._playing = false;
    this._stalled = false;
    this._pos = 0;
    this._anchorCtx = 0;
    this._anchorPos = 0;
    this._sources = new Set();
    this._dead = false;
    this._timer = setInterval(() => this._tick(), 80);
  }
  get sampleRate() { return this.ctx.sampleRate; }
  get duration() { return this.total; }
  get growing() { return !this.finalized; }
  get playing() { return this._playing; }
  get buffering() { return this._playing && this._stalled; }
  get time() {
    if (!this._playing || this._stalled) return Math.min(this._pos, this.total);
    const p = this._anchorPos + (this.ctx.currentTime - this._anchorCtx);
    return clamp(p, this._anchorPos, this.total);
  }
  resume() { return this.ctx.state === 'suspended' ? this.ctx.resume().catch(() => {}) : Promise.resolve(); }
  async decode(blob) { return this.ctx.decodeAudioData(await blob.arrayBuffer()); }

  _anchor(pos) { this._anchorCtx = this.ctx.currentTime + 0.04; this._anchorPos = pos; }
  _startClip(clip, fromPos) {
    const src = this.ctx.createBufferSource();
    src.buffer = clip.buffer;
    src.connect(this.out);
    const when = this._anchorCtx + Math.max(0, clip.start - fromPos);
    const offset = Math.max(0, fromPos - clip.start);
    src.onended = () => { this._sources.delete(src); try { src.disconnect(); } catch { /* ignore */ } };
    this._sources.add(src);
    src.start(when, offset);
  }
  _scheduleFrom(pos) { for (const c of this.clips) if (c.end > pos + 1e-6) this._startClip(c, pos); }
  _stopSources() {
    for (const s of this._sources) { s.onended = null; try { s.stop(); } catch { /* not started */ } try { s.disconnect(); } catch { /* ignore */ } }
    this._sources.clear();
  }

  addClip(buffer) {
    if (this._dead) return;
    const clip = { buffer, start: this.total, end: this.total + buffer.duration };
    this.clips.push(clip);
    this.total = clip.end;
    if (this._playing) {
      if (this._stalled) {
        this._stalled = false;
        this._anchor(clip.start);
        this._startClip(clip, clip.start);
      } else if (this._anchorCtx + (clip.start - this._anchorPos) < this.ctx.currentTime + 0.01) {
        // playback already ran past the previous clip's end: resume from this clip
        this._anchor(clip.start);
        this._startClip(clip, clip.start);
      } else {
        this._startClip(clip, this._anchorPos);
      }
    }
    this.emit();
  }

  finish() {
    this.finalized = true;
    if (this._playing && this._stalled) this._endPlayback();
    this.emit();
  }

  _endPlayback() {
    this._playing = false;
    this._stalled = false;
    this._pos = this.total;
    this._stopSources();
    this.emit();
  }

  _tick() {
    if (this._dead || !this._playing || this._stalled) return;
    if (this.time >= this.total - 0.01) {
      if (this.finalized) this._endPlayback();
      else { this._stalled = true; this._pos = this.total; this._stopSources(); this.emit(); }
    }
  }

  play() {
    if (this._dead || this._playing) return;
    this.resume();
    if (this.finalized && this._pos >= this.total - 0.01) this._pos = 0;
    this._playing = true;
    if (!this.clips.length || this._pos >= this.total - 0.01) {
      this._stalled = true;                       // waiting for more audio
    } else {
      this._stalled = false;
      this._anchor(this._pos);
      this._scheduleFrom(this._pos);
    }
    this.emit();
  }

  pause() {
    if (!this._playing) return;
    this._pos = this.time;
    this._playing = false;
    this._stalled = false;
    this._stopSources();
    this.emit();
  }

  seek(t) {
    t = clamp(t, 0, this.total);
    const was = this._playing;
    this._stopSources();
    this._pos = t;
    if (was) {
      if (t >= this.total - 0.01) {
        if (this.finalized) { this._endPlayback(); return; }
        this._stalled = true;
      } else {
        this._stalled = false;
        this._anchor(t);
        this._scheduleFrom(t);
      }
    }
    this.emit();
  }

  destroy() {
    this._dead = true;
    clearInterval(this._timer);
    this._stopSources();
    this._playing = false;
    this._fns.clear();
    try { this.ctx.close(); } catch { /* ignore */ }
  }
}

/* ------------------------------------------------------------------ player UI */

// Spacebar plays / pauses the player you are looking at (the one that is playing, else the last one used, else the first on screen).
const PLAYERS = new Set();
let lastUsed = null;
document.addEventListener('keydown', e => {
  if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return;
  const t = e.target;
  if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT|BUTTON|A|SUMMARY)$/.test(t.tagName) || t.closest?.('[role=radio],[role=menuitem],[role=slider]'))) return;
  const shown = [...PLAYERS].filter(p => !p.disposed && p.el.isConnected && p.el.getClientRects().length);
  if (!shown.length) return;
  const p = shown.find(x => x.engine.playing) || (shown.includes(lastUsed) ? lastUsed : shown[0]);
  e.preventDefault();
  if (p.engine.playing) p.engine.pause(); else p.engine.play();
});

export function createPlayer(engine, { label = 'Audio player' } = {}) {
  const btn = h('button', { type: 'button', class: 'play-btn', 'aria-label': 'Play' });
  const scrub = h('input', { type: 'range', class: 'scrub', min: 0, max: 1000, step: 1, value: 0, 'aria-label': 'Seek' });
  const cur = h('span', { class: 'time' }, '0:00');
  const tot = h('span', { class: 'time dim' }, '0:00');
  const state = h('span', { class: 'player-state' });
  const el = h('div', { class: 'player', role: 'group', 'aria-label': label }, btn, cur, scrub, tot, state);

  let dragging = false, raf = 0, disposed = false, lastPlaying = null;

  function paint() {
    if (disposed) return;
    const d = engine.duration;
    const t = engine.time;
    const playing = engine.playing;
    if (playing !== lastPlaying) {
      lastPlaying = playing;
      btn.replaceChildren(icon(playing ? 'pause' : 'play', 20));
      btn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    }
    btn.disabled = d <= 0 && !playing;
    scrub.disabled = d <= 0;
    const shown = dragging ? (scrub.value / 1000) * d : t;
    if (!dragging) scrub.value = d > 0 ? Math.round((t / d) * 1000) : 0;
    scrub.style.setProperty('--fill', `${d > 0 ? (shown / d) * 100 : 0}%`);
    cur.textContent = fmtTime(shown);
    tot.textContent = fmtTime(d) + (engine.growing ? '+' : '');
    state.textContent = engine.buffering ? 'Buffering…' : '';
    el.classList.toggle('is-playing', playing);
  }
  function loop() {
    raf = 0;
    paint();
    if (!disposed && engine.playing) raf = requestAnimationFrame(loop);
  }
  const off = engine.on(() => { paint(); if (engine.playing && !raf) raf = requestAnimationFrame(loop); });

  const rec = { el, engine, get disposed() { return disposed; } };
  PLAYERS.add(rec);
  btn.addEventListener('click', () => { lastUsed = rec; if (engine.playing) engine.pause(); else engine.play(); });
  scrub.addEventListener('input', () => { dragging = true; paint(); });
  scrub.addEventListener('change', () => {
    const d = engine.duration;
    dragging = false;
    if (d > 0) engine.seek((scrub.value / 1000) * d);
    paint();
  });
  scrub.addEventListener('keydown', e => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      engine.seek(engine.time + (e.key === 'ArrowRight' ? 5 : -5));
    }
  });
  paint();

  return {
    el,
    repaint: paint,
    destroy() { disposed = true; PLAYERS.delete(rec); if (lastUsed === rec) lastUsed = null; off(); if (raf) cancelAnimationFrame(raf); },
  };
}
