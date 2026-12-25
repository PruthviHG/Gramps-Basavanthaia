// Motion: calm, human-paced animation with anime.js (MIT, bundled in ./vendor, nothing loaded from the internet).
// Everything here is optional polish: if the library cannot load, or the person prefers reduced motion, the page simply appears.
let A = null;
// anime.js is intentionally not loaded: no motion on interaction (faster start, less work)
const calm = () => true;       // nothing animates while you click, open, go back or scroll: every response is instant
const clean = els => els.forEach(e => { e.style.opacity = ''; e.style.transform = ''; e.style.willChange = ''; });

/** A page arrives: heading first, then the cards one after another, each rising a few pixels. */
export function enterView(root) {
  if (calm()) return;
  const els = [...root.querySelectorAll('.page-head, .hero, .composer, .ws-main > *, .ws-side > *, .page > .card, .page > section')].slice(0, 16);
  if (!els.length) return;
  try {
    els.forEach(e => { e.style.opacity = '0'; e.style.willChange = 'opacity, transform'; });
    A.animate(els, { opacity: [0, 1], translateY: [14, 0], duration: 520, delay: A.stagger(55), ease: 'outCubic', onComplete: () => clean(els) });
    setTimeout(() => clean(els), 1800);                        // never leave anything hidden, whatever happens
  } catch { clean(els); }
}

/** A result appears: it settles into place with a slight spring. */
export function reveal(el) {
  if (calm() || !el) return;
  try {
    el.style.opacity = '0';
    A.animate(el, { opacity: [0, 1], translateY: [18, 0], scale: [0.985, 1], duration: 620, ease: A.spring({ stiffness: 170, damping: 20 }), onComplete: () => clean([el]) });
    setTimeout(() => clean([el]), 1500);
  } catch { clean([el]); }
}

export function menuIn(menu) {
  if (calm()) return;
  const els = [...menu.querySelectorAll('.menu-item')];
  try {
    els.forEach(e => { e.style.opacity = '0'; });
    A.animate(els, { opacity: [0, 1], translateX: [-8, 0], duration: 300, delay: A.stagger(18), ease: 'outQuad', onComplete: () => clean(els) });
    setTimeout(() => clean(els), 1200);
  } catch { clean(els); }
}

export function toastIn(el) {
  if (calm()) return;
  try { A.animate(el, { translateY: [14, 0], opacity: [0, 1], duration: 450, ease: A.spring({ stiffness: 220, damping: 22 }), onComplete: () => clean([el]) }); } catch { clean([el]); }
}

// ---- scrolling like a person: eased, and it gives up the moment you touch the wheel or screen
let scrollAnim = null;
function scroller(el) {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight + 2) return p;
  }
  return null;
}
export function scrollToSee(el, margin = 20) {
  const box = scroller(el);
  if (!box) return;
  const r = el.getBoundingClientRect(), b = box.getBoundingClientRect();
  let delta = 0;
  if (r.bottom > b.bottom - margin) delta = Math.min(r.bottom - b.bottom + margin, r.top - b.top - margin);
  else if (r.top < b.top + margin) delta = r.top - b.top - margin;
  if (Math.abs(delta) < 4) return;
  if (calm()) { box.scrollTop += delta; return; }
  try {
    scrollAnim?.pause();
    const from = box.scrollTop, st = { v: from }, stop = () => { scrollAnim?.pause(); cleanup(); };
    const cleanup = () => { ['wheel', 'touchstart', 'keydown', 'pointerdown'].forEach(t => box.removeEventListener(t, stop)); };
    ['wheel', 'touchstart', 'keydown', 'pointerdown'].forEach(t => box.addEventListener(t, stop, { passive: true }));
    scrollAnim = A.animate(st, { v: from + delta, duration: Math.min(1100, 380 + Math.abs(delta) * 0.5), ease: 'inOutCubic', onUpdate: () => { box.scrollTop = st.v; }, onComplete: cleanup });
  } catch { box.scrollTop += delta; }
}

// ---- buttons answer the finger: a small press and a springy release
export function pressFeel() {
  const sel = '.btn, .chip, .seg-btn, .step-btn, .voice-card, .menu-item';
  let down = null;
  document.addEventListener('pointerdown', e => {
    if (calm()) return;
    const t = e.target.closest?.(sel); if (!t || t.disabled) return;
    down = t; try { A.animate(t, { scale: 0.965, duration: 110, ease: 'outQuad' }); } catch { /* ignore */ }
  }, { passive: true });
  const up = () => { if (!down) return; const t = down; down = null; try { A.animate(t, { scale: 1, duration: 520, ease: A.spring({ stiffness: 260, damping: 14 }), onComplete: () => { t.style.transform = ''; } }); } catch { t.style.transform = ''; } };
  document.addEventListener('pointerup', up, { passive: true });
  document.addEventListener('pointercancel', up, { passive: true });
}

/** Open or close a panel with a smooth height change (used by every "more options" section). */
export function setOpen(panel, open, instant = false) {
  if (open) panel.hidden = false;
  if (instant || calm()) { panel.hidden = !open; panel.style.height = ''; panel.style.overflow = ''; return; }
  try {
    const full = panel.scrollHeight;
    panel.style.overflow = 'hidden';
    A.animate(panel, { height: open ? [0, full] : [full, 0], opacity: open ? [0, 1] : [1, 0], duration: open ? 380 : 260, ease: open ? 'outCubic' : 'inCubic',
      onComplete: () => { panel.style.height = ''; panel.style.overflow = ''; panel.style.opacity = ''; if (!open) panel.hidden = true; } });
  } catch { panel.hidden = !open; }
}
