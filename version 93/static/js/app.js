// App shell: header, Tools menu, theme, and a tiny hash router.
// Every page is mounted with a ViewContext. Leaving a page aborts its work and
// runs its cleanups (stops audio, terminates workers, frees object URLs), so
// moving between services can never leave something running or half-drawn.
import { pauseAllMedia } from './player.js';
import { h, icon, toast } from './dom.js';
import { enterView, menuIn, pressFeel } from './motion.js';
pressFeel();

const MAIN_HOME = { id: '', title: 'Text to speech', desc: 'Turn text into natural speech', icon: 'speech', load: () => import('./tts.js') };
const ALL_TOOLS = [
  { id: 'professor', group: 'audio', title: 'Professor', desc: 'Reads your text aloud with the word shown, click a word to continue from it', icon: 'headphones', load: () => import('./tools/professor.js') },
  { id: 'transcriber', title: 'Audio Transcriber', desc: 'Speech to text with word & sentence timestamps', icon: 'mic', load: () => import('./tools/transcriber.js') },
  { id: 'scenes', title: 'Scene Breaker', desc: 'Split a voiceover into timed, meaningful scenes', icon: 'layers', load: () => import('./tools/scene-breaker.js') },
  { id: 'bg-music', title: 'Background Music', desc: 'Music that fits the script, with smart volume in breaks', icon: 'headphones', load: () => import('./tools/bg-music.js') },
  { id: 'merger', title: 'Audio Merger', desc: 'Join several clips into one file', icon: 'layers', load: () => import('./tools/merger.js') },
  { id: 'song-studio', group: 'audio', title: 'Song Studio', desc: 'Full songs with vocals: describe it, write lyrics, or instrumental', icon: 'headphones', load: () => import('./tools/song-studio.js') },
  { id: 'mixer', group: 'audio', title: 'Audio Mixer', desc: 'Mix tracks with their own volume, speed and start time, lossless', icon: 'layers', load: () => import('./tools/audio-mixer.js') },
  { id: 'audio-compare', title: 'Audio Compare', desc: 'Hear and measure recordings side by side, in sync', icon: 'headphones', load: () => import('./tools/audio-compare.js') },
  { id: 'cutter', title: 'Audio Cutter', desc: 'Trim or remove a section on a waveform', icon: 'scissors', load: () => import('./tools/cutter.js') },
  { id: '8d', title: '8D Converter', desc: 'Make audio circle around your head', icon: 'headphones', load: () => import('./tools/eight-d.js') },
  { id: 'speed-pitch', title: 'Speed & Pitch Changer', desc: 'Change tempo and pitch independently', icon: 'sliders', load: () => import('./tools/speed-pitch.js') },
  { id: 'translator', title: 'Audio Translator', desc: 'Translate a voiceover into another language', icon: 'speech', load: () => import('./tools/translator.js') },
  { id: 'audio-cleaner', title: 'Audio Cleaner (Studio)', desc: 'Reduce noise, studio-level voice finish', icon: 'sliders', load: () => import('./tools/audio-clean.js') },
  { id: 'vocal-separator', title: 'Vocal & Music Separator', desc: 'Split vocals from music and rebalance', icon: 'headphones', load: () => import('./tools/vocal-separator.js') },
  { id: 'audio-compressor', title: 'Audio Compressor', desc: 'Make audio files much smaller', icon: 'layers', load: () => import('./tools/audio-compress.js') },
  { id: 'video-frames', group: 'video', title: 'Video to Frames', desc: 'Save pictures from a video, any length', icon: 'grid', load: () => import('./tools/video-frames.js') },
  { id: 'video-smooth', group: 'video', title: 'Smooth to 60 fps', desc: 'Add in-between frames so any video plays at 60 fps', icon: 'play', load: () => import('./tools/video-smooth.js') },
  { id: 'video-cutter', group: 'video', title: 'Video Cutter', desc: 'Keep only the parts you want, cut to the exact frame', icon: 'scissors', load: () => import('./tools/video-cutter.js') },
  { id: 'video-unique', group: 'video', title: 'Unique Frames', desc: 'Keep only the pictures that really differ, with a live uniqueness slider', icon: 'search', load: () => import('./tools/video-unique.js') },
  { id: 'youtube-analyzer', group: 'video', title: 'YouTube Analyzer', desc: 'Top videos of a channel: thumbnails, transcripts, frames, tags', icon: 'grid', load: () => import('./tools/youtube-analyzer.js') },
  { id: 'video-to-audio', group: 'video', title: 'Video to Audio', desc: 'Extract the sound from a video', icon: 'headphones', load: () => import('./tools/video-audio.js') },
  { id: 'video-joiner', group: 'video', title: 'Video Merger', desc: 'Join several videos into one', icon: 'layers', load: () => import('./tools/video-joiner.js') },
  { id: 'video-merger', group: 'video', title: 'Add Audio to Video', desc: 'Put a sound track on a video', icon: 'layers', load: () => import('./tools/video-merger.js') },
  { id: 'video-compare', group: 'video', title: 'Video Compare', desc: 'Play and measure videos side by side, in sync', icon: 'grid', load: () => import('./tools/video-compare.js') },
  { id: 'music-video', group: 'video', title: 'Music Video', desc: 'Turn a song into a 3D music video: live preview, many looks, export up to 4K 60 fps', icon: 'play', load: () => import('./tools/music-video.js') },
  { id: 'spectrum', group: 'video', title: 'Spectrum Video', desc: 'Audio to a moving spectrum video', icon: 'sliders', load: () => import('./tools/spectrum.js') },
  { id: 'agent', group: 'agent', title: 'Agent', desc: 'Describe the job; the agent plans and runs the steps', icon: 'sliders', load: () => import('./tools/agent.js') },
  { id: 'system-check', title: 'System check', desc: 'What this computer can do, installed models, fixes', icon: 'grid', load: () => import('./tools/system-check.js') },
];
const SITE = document.documentElement.dataset.site === 'video' ? 'video' : 'main';
// Two websites share this code: the voice & audio site, and the video site (its own address, one port higher).
const OTHER = { label: SITE === 'video' ? 'Voice & audio tools' : 'Video tools', href: `${location.protocol}//${location.hostname}:${Number(location.port || 80) + (SITE === 'video' ? -1 : 1)}/` };
const VIDEO_TOOLS = ALL_TOOLS.filter(t => t.group === 'video');
const HOME = SITE === 'video' ? { ...VIDEO_TOOLS[0], id: '' } : MAIN_HOME;
document.documentElement.dataset.home = HOME.title;
const TOOLS = SITE === 'video' ? VIDEO_TOOLS.slice(1) : ALL_TOOLS.filter(t => t.group !== 'video' && t.group !== 'agent');
const ALL = [HOME, ...TOOLS, ...(SITE === 'main' ? ALL_TOOLS.filter(t => t.group === 'agent') : [])];

/** When a tool's main button is out of sight (a long page), a copy of it floats at the bottom of the screen, so nothing important needs scrolling to. */
function dockMainAction(ctx) {
  const orig = [...ctx.root.querySelectorAll('.tool-actions > .btn.primary, .actions > .btn.primary')].find(b => !b.closest('[hidden]'));
  if (!orig || !('IntersectionObserver' in window)) return;
  const dock = h('button', { type: 'button', class: 'btn primary dock-btn', hidden: true });
  const sync = () => { dock.replaceChildren(...[...orig.childNodes].map(n => n.cloneNode(true))); dock.disabled = orig.disabled; };
  let visible = true, ready = false;
  const show = () => { dock.hidden = visible || orig.hidden || !orig.offsetParent || !ready || ctx.root.hidden; };
  const io = new IntersectionObserver(es => { visible = es[es.length - 1].isIntersecting; show(); }, { threshold: 0.6 });
  const mo = new MutationObserver(() => { sync(); show(); });
  dock.addEventListener('click', () => orig.click());
  sync(); ready = true; io.observe(orig);
  mo.observe(orig, { attributes: true, childList: true, subtree: true, characterData: true });
  ctx.root.append(dock);
  ctx.onCleanup(() => { io.disconnect(); mo.disconnect(); dock.remove(); });
}

class ViewContext {
  constructor(root, id = '') {
    this.root = root;
    this.id = id;
    this._busy = null; this._parkFns = [];
    this.ac = new AbortController();
    this.signal = this.ac.signal;
    this.alive = true;
    this._cleanups = [];
  }
  onCleanup(fn) { this._cleanups.push(fn); }
  /** Declare how to tell that this page is working. A working page keeps running in the background when you open another tool. */
  keepAlive(fn) { this._busy = fn; }
  /** Called when the page is sent to the background (stop sound, but keep working). */
  onPark(fn) { this._parkFns.push(fn); }
  get busy() { try { return !!this._busy?.(); } catch { return false; } }
  park() { for (const fn of this._parkFns) { try { fn(); } catch (e) { console.error(e); } } this.root.hidden = true; }
  /** addEventListener that is removed automatically when the page is left. */
  on(target, type, fn, opts) { target.addEventListener(type, fn, { ...(opts || {}), signal: this.signal }); }
  destroy() {
    if (!this.alive) return;
    this.alive = false;
    this.ac.abort();
    for (const fn of this._cleanups.reverse()) { try { fn(); } catch (e) { console.error('cleanup failed', e); } }
    this._cleanups = [];
    this.root.replaceChildren();
    this.root.remove();
  }
}

/* ------------------------------------------------------------------ theme */

const themeBtn = document.getElementById('theme-btn');
function currentTheme() { return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'; }
function paintThemeBtn() {
  const dark = currentTheme() === 'dark';
  themeBtn.replaceChildren(icon(dark ? 'sun' : 'moon', 18));
  themeBtn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  themeBtn.title = dark ? 'Light theme' : 'Dark theme';
}
themeBtn.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('osr-theme', next); } catch { /* storage unavailable */ }
  paintThemeBtn();
  document.dispatchEvent(new Event('themechange'));
});
paintThemeBtn();

/* ------------------------------------------------------------------ Audio / Video switch (the two websites) */

const siteBox = document.getElementById('site-switch');
if (siteBox) {
  const base = `${location.protocol}//${location.hostname}:`, port = Number(location.port || 80), audioPort = SITE === 'video' ? port - 1 : port, videoPort = SITE === 'video' ? port : port + 1;
  const seg = (label, ic, href, on) => h('a', { href, class: on ? 'on' : '', 'aria-current': on ? 'page' : 'false', title: label === 'Audio' ? 'Voices and audio tools' : 'Video tools and YouTube analyzer' }, icon(ic, 16), h('span', null, label));
  siteBox.replaceChildren(seg('Audio', 'headphones', `${base}${audioPort}/`, SITE === 'main'), seg('Video', 'grid', `${base}${videoPort}/`, SITE === 'video'));
}

/* ------------------------------------------------------------------ Creator / Agent switch (main site) */

const modeBox = document.getElementById('mode-switch');
let lastCreator = '';
function paintMode(id) {
  if (!modeBox) return;
  const agent = id === 'agent';
  if (!agent) lastCreator = id;
  modeBox.querySelectorAll('a').forEach(a => { const on = (a.dataset.mode === 'agent') === agent; a.classList.toggle('on', on); a.setAttribute('aria-current', on ? 'true' : 'false'); });
}
if (modeBox && SITE === 'main') {
  modeBox.hidden = false;
  modeBox.replaceChildren(
    h('a', { href: '#/', 'data-mode': 'creator', title: 'Voices and audio tools' }, 'Creator'),
    h('a', { href: '#/agent', 'data-mode': 'agent', title: 'Describe the job and let the agent do it' }, 'Agent'));
  modeBox.firstChild.addEventListener('click', e => { if (lastCreator) { e.preventDefault(); location.hash = `#/${lastCreator}`; } });
}

/* ------------------------------------------------------------------ tools menu */

const toolsBtn = document.getElementById('tools-btn');
const menu = document.getElementById('tools-menu');
const wrap = toolsBtn.parentElement;

function menuItem(t) {
  return h('a', { class: 'menu-item', role: 'menuitem', href: `#/${t.id}`, dataset: { route: t.id } },
    h('span', { class: 'mi-icon' }, icon(t.icon, 18)),
    h('span', { class: 'mi-text' }, h('b', null, t.title), h('small', null, t.desc)));
}
// Most used tools first. Opens are counted in this browser; ties keep the original order.
function toolUses() { try { return JSON.parse(localStorage.getItem('osr-tool-uses')) || {}; } catch { return {}; } }
function countUse(id) {
  if (!TOOLS.some(t => t.id === id)) return;
  const uses = toolUses(); uses[id] = (uses[id] || 0) + 1;
  try { localStorage.setItem('osr-tool-uses', JSON.stringify(uses)); } catch { /* storage unavailable */ }
}
function paintMenu() {
  const uses = toolUses(), sorted = [...TOOLS].sort((a, b) => (uses[b.id] || 0) - (uses[a.id] || 0));
  menu.replaceChildren(menuItem(HOME), h('div', { class: 'menu-sep', role: 'separator' }), h('div', { class: 'menu-label', 'aria-hidden': 'true' }, SITE === 'video' ? 'Video tools' : 'Audio tools'), ...sorted.map(menuItem));
}
paintMenu();
const items = () => [...menu.querySelectorAll('.menu-item')];

function openMenu(focusFirst = false) {
  paintMenu(); markActive(parseRoute());
  menu.hidden = false;
  menuIn(menu);
  toolsBtn.setAttribute('aria-expanded', 'true');
  if (focusFirst) (items().find(i => i.getAttribute('aria-current') !== 'page') || items()[0]).focus();
}
function closeMenu(returnFocus = false) {
  if (menu.hidden) return;
  menu.hidden = true;
  toolsBtn.setAttribute('aria-expanded', 'false');
  if (returnFocus) toolsBtn.focus();
}
toolsBtn.addEventListener('click', () => (menu.hidden ? openMenu() : closeMenu()));
toolsBtn.addEventListener('keydown', e => { if (e.key === 'ArrowDown') { e.preventDefault(); openMenu(true); } });
menu.addEventListener('click', e => { if (e.target.closest('.menu-item')) closeMenu(); });
menu.addEventListener('keydown', e => {
  const list = items();
  const i = list.indexOf(document.activeElement);
  if (e.key === 'ArrowDown') { e.preventDefault(); list[(i + 1) % list.length].focus(); }
  else if (e.key === 'ArrowUp') { e.preventDefault(); list[(i - 1 + list.length) % list.length].focus(); }
  else if (e.key === 'Home') { e.preventDefault(); list[0].focus(); }
  else if (e.key === 'End') { e.preventDefault(); list[list.length - 1].focus(); }
});
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !menu.hidden) { e.preventDefault(); closeMenu(true); } });
document.addEventListener('pointerdown', e => { if (!wrap.contains(e.target)) closeMenu(); });
wrap.addEventListener('focusout', e => { if (e.relatedTarget && !wrap.contains(e.relatedTarget)) closeMenu(); });

function markActive(id) {
  for (const a of items()) {
    const on = a.dataset.route === id;
    if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  toolsBtn.classList.toggle('active', id !== '');
}

/* ------------------------------------------------------------------ router */

const main = document.getElementById('main');
let token = 0;
let current = null;
let transient = null;                      // loading / error placeholder
const parked = new Map();                  // id -> ViewContext that kept working in the background
const MAX_PARKED = 3;

function parseRoute() {
  const m = /^#\/?([\w-]*)/.exec(location.hash);
  return m ? m[1] : '';
}

function setTransient(el) { transient?.remove(); transient = el; if (el) main.append(el); }
function showFailure(err) {
  setTransient(h('section', { class: 'page narrow' },
    h('div', { class: 'card center-card' },
      h('h2', null, 'Something went wrong'),
      h('p', { class: 'muted' }, 'This page could not be opened. Reload the page, or go back to the start.'),
      h('pre', { class: 'err-detail' }, String(err && err.message ? err.message : err)),
      h('a', { class: 'btn primary', href: '#/' }, `Back to ${HOME.title.toLowerCase()}`))));
}

async function navigate() {
  const my = ++token;
  const id = parseRoute();
  const page = ALL.find(t => t.id === id) || (SITE === 'video' && id === 'video-frames' ? HOME : null);
  if (!page) { location.replace('#/'); return; }
  countUse(id);

  // leave the previous page: a page that is still working goes to the background, anything else is closed right now
  if (current && current.id !== id) {
    pauseAllMedia();
    if (current.busy) {
      current.park(); parked.set(current.id, current);
      for (const [k, v] of parked) { if (parked.size <= MAX_PARKED) break; if (!v.busy && k !== current.id) { v.destroy(); parked.delete(k); } }
    } else current.destroy();
  }
  current = null;
  closeMenu();
  markActive(id);
  paintMode(id);
  document.title = id ? `${page.title} · Gramps Basavanthaia` : `Gramps Basavanthaia — ${HOME.title}`;
  setTransient(null);
  for (const c of main.children) c.hidden = true;

  const back = parked.get(id);
  if (back) {                              // coming back to a page that kept working
    parked.delete(id);
    back.root.hidden = false; current = back;
    main.focus({ preventScroll: true }); window.scrollTo(0, 0); main.scrollTop = 0;
    paintRunning();
    return;
  }

  setTransient(h('div', { class: 'page-loading', role: 'status' }, h('span', { class: 'spinner' }), 'Loading…'));
  let mod;
  try { mod = await page.load(); }
  catch (e) { console.error(e); if (my === token) showFailure(e); return; }
  if (my !== token) return;                // user already moved on
  setTransient(null);

  const root = h('div', { class: 'view' });
  main.append(root);
  const ctx = new ViewContext(root, id);
  current = ctx;
  try {
    mod.default.mount(ctx, { page, tools: TOOLS, home: HOME });
  } catch (e) {
    console.error(e);
    ctx.destroy();
    current = null;
    showFailure(e);
    return;
  }
  dockMainAction(ctx);
  main.focus({ preventScroll: true });
  window.scrollTo(0, 0); main.scrollTop = 0;
  enterView(root);
  paintRunning();
}

/** Mark tools that are still working in the background (a dot in the Tools menu). */
function paintRunning() {
  let any = false;
  for (const a of items()) {
    const v = parked.get(a.dataset.route);
    const on = !!v && v.busy;
    a.classList.toggle('running', on); a.classList.toggle('done', !!v && !on); any = any || on;
  }
  toolsBtn.classList.toggle('has-running', any);
}
setInterval(() => { if (!document.hidden) paintRunning(); }, 1000);     // idle while the tab is hidden

// On desktop the page itself must never move (only the panels inside it scroll); undo any stray jump at once.
window.addEventListener('scroll', () => { if (matchMedia('(min-width: 1040px) and (min-height: 560px)').matches && (window.scrollY || window.scrollX)) window.scrollTo(0, 0); }, { passive: true });
// Columns scroll up and down only: if something (focus, a long option) ever nudges one sideways, put it back.
document.addEventListener('scroll', e => { const t = e.target; if (t && t.scrollLeft && (t.id === 'main' || t.classList?.contains('ws-main') || t.classList?.contains('ws-side'))) t.scrollLeft = 0; }, true);
window.addEventListener('hashchange', navigate);
window.addEventListener('error', e => { if (e.message && !/ResizeObserver/.test(e.message)) console.error(e.error || e.message); });
window.addEventListener('unhandledrejection', e => {
  const r = e.reason;
  if (r && (r.name === 'AbortError' || r.message === 'Cancelled')) { e.preventDefault(); return; }
  console.error('Unhandled promise rejection:', r);
});
// A file dropped outside a drop zone must never replace the page.
const hasFiles = e => !!e.dataTransfer?.types?.includes('Files');
window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', e => { if (hasFiles(e)) e.preventDefault(); });

navigate().catch(e => { console.error(e); toast('Could not start the app.', 'error'); });

// Tell the local server this tab is open, so it can stop by itself when the last window is closed (only if started that way).
try {
  const tabId = Math.random().toString(36).slice(2, 12);
  fetch('/hello', { method: 'POST', body: tabId, keepalive: true }).catch(() => {});
  window.addEventListener('pagehide', () => { try { navigator.sendBeacon('/bye', tabId); } catch { /* ignore */ } });
} catch { /* not critical */ }
