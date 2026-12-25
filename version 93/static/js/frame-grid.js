// A grid that can show any number of pictures: only the rows on screen exist in the page, so 100,000 frames
// scroll as smoothly as 10. Click to select, Shift-click for a range, size from Small to Biggest.
import { h, icon, fmtTime } from './dom.js';

export const SIZES = { small: 130, big: 230, bigger: 360, biggest: 560 };
const GAP = 10;

export function frameGrid({ onOpen, onDownload, onSelection } = {}) {
  const spacer = h('div', { class: 'fg-spacer' });
  const el = h('div', { class: 'fg-view', tabindex: '-1' }, spacer);
  let frames = [], size = 'big', aspect = 16 / 9, cols = 1, cw = 200, ch = 112, rows = 0, raf = 0, last = -1;
  const sel = new Set(), live = new Map();

  function layout() {
    const W = Math.max(120, el.clientWidth - 2);
    const minW = Math.min(SIZES[size], W);
    cols = Math.max(1, Math.floor((W + GAP) / (minW + GAP)));
    cw = (W - GAP * (cols - 1)) / cols; ch = cw / aspect;
    rows = Math.ceil(frames.length / cols);
    spacer.style.height = `${Math.max(0, rows * (ch + GAP) - GAP)}px`;
    for (const [i, c] of live) place(i, c);
  }
  function place(i, c) {
    const r = Math.floor(i / cols), k = i % cols;
    c.style.width = `${cw}px`; c.style.height = `${ch}px`;
    c.style.transform = `translate(${k * (cw + GAP)}px, ${r * (ch + GAP)}px)`;
  }
  function make(i) {
    const f = frames[i], u = URL.createObjectURL(f.blob);
    const img = h('img', { src: u, alt: `Frame ${i + 1}`, decoding: 'async', draggable: 'false' });
    const tick = h('span', { class: 'fg-tick', 'aria-hidden': 'true' }, icon('check', 14));
    const dl = h('button', { type: 'button', class: 'icon-btn small fg-btn fg-dl', 'aria-label': 'Download this frame', title: 'Download this frame' }, icon('download', 15));
    const big = h('button', { type: 'button', class: 'icon-btn small fg-btn fg-big', 'aria-label': 'View larger', title: 'View larger' }, icon('search', 15));
    const c = h('div', { class: 'fg-card', role: 'checkbox', tabindex: '0', 'aria-checked': String(sel.has(i)), 'aria-label': `Frame ${i + 1} at ${fmtTime(f.t, true)}` },
      img, tick, h('span', { class: 'fg-num' }, `${i + 1}`), h('span', { class: 'fg-time' }, fmtTime(f.t, true)), dl, big);
    c._url = u; c.dataset.i = String(i); c.classList.toggle('on', sel.has(i));
    dl.addEventListener('click', e => { e.stopPropagation(); onDownload?.(i); });
    big.addEventListener('click', e => { e.stopPropagation(); onOpen?.(i); });
    c.addEventListener('dblclick', () => onOpen?.(i));
    c.addEventListener('click', e => click(i, e));
    c.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); click(i, e); } else if (e.key === 'ArrowRight') nav(i + 1); else if (e.key === 'ArrowLeft') nav(i - 1); else if (e.key === 'ArrowDown') nav(i + cols); else if (e.key === 'ArrowUp') nav(i - cols); });
    return c;
  }
  function nav(i) { if (i < 0 || i >= frames.length) return; scrollToIndex(i); requestAnimationFrame(() => live.get(i)?.focus({ preventScroll: true })); }
  function scrollToIndex(i) {
    const top = Math.floor(i / cols) * (ch + GAP);
    if (top < el.scrollTop) el.scrollTop = top; else if (top + ch > el.scrollTop + el.clientHeight) el.scrollTop = top + ch - el.clientHeight;
    render();
  }
  function click(i, e) {
    if (e.shiftKey && last >= 0) { const [a, b] = [Math.min(last, i), Math.max(last, i)]; for (let k = a; k <= b; k++) sel.add(k); }
    else if (sel.has(i)) sel.delete(i); else sel.add(i);
    last = i; paintSel();
  }
  function paintSel() {
    for (const [i, c] of live) { const on = sel.has(i); c.classList.toggle('on', on); c.setAttribute('aria-checked', String(on)); }
    onSelection?.(sel.size, frames.length);
  }
  function render() {
    raf = 0;
    if (!frames.length) { for (const [, c] of live) { URL.revokeObjectURL(c._url); c.remove(); } live.clear(); return; }
    const rh = ch + GAP, top = el.scrollTop, r0 = Math.max(0, Math.floor(top / rh) - 2), r1 = Math.min(rows - 1, Math.ceil((top + el.clientHeight) / rh) + 2);
    const a = r0 * cols, b = Math.min(frames.length - 1, (r1 + 1) * cols - 1);
    for (const [i, c] of live) if (i < a || i > b) { URL.revokeObjectURL(c._url); c.remove(); live.delete(i); }
    for (let i = a; i <= b; i++) if (!live.has(i)) { const c = make(i); place(i, c); spacer.append(c); live.set(i, c); }
  }
  const schedule = () => { if (!raf) raf = requestAnimationFrame(render); };
  el.addEventListener('scroll', schedule, { passive: true });
  const ro = new ResizeObserver(() => { layout(); schedule(); });
  ro.observe(el);

  return {
    el,
    get selected() { return [...sel].sort((x, y) => x - y); },
    get count() { return frames.length; },
    setFrames(list) {
      const grew = list.length >= frames.length && list[0] === frames[0];
      frames = list;
      if (!grew) { sel.clear(); last = -1; for (const [, c] of live) { URL.revokeObjectURL(c._url); c.remove(); } live.clear(); el.scrollTop = 0; }
      layout(); schedule(); onSelection?.(sel.size, frames.length);
    },
    setAspect(a) { if (a > 0.2 && a < 6) { aspect = a; layout(); schedule(); } },
    setSize(s) {
      if (!SIZES[s]) return;
      const keepRow = Math.floor(el.scrollTop / (ch + GAP)) * cols;
      size = s; for (const [, c] of live) { URL.revokeObjectURL(c._url); c.remove(); } live.clear(); layout();
      el.scrollTop = Math.floor(keepRow / cols) * (ch + GAP); schedule();
    },
    selectAll() { frames.forEach((_, i) => sel.add(i)); paintSel(); },
    selectNone() { sel.clear(); paintSel(); },
    invert() { frames.forEach((_, i) => (sel.has(i) ? sel.delete(i) : sel.add(i))); paintSel(); },
    selectEvery(n) { sel.clear(); for (let i = 0; i < frames.length; i += Math.max(1, n)) sel.add(i); paintSel(); },
    toggle(i) { if (sel.has(i)) sel.delete(i); else sel.add(i); paintSel(); },
    isSelected: i => sel.has(i),
    destroy() { ro.disconnect(); for (const [, c] of live) URL.revokeObjectURL(c._url); live.clear(); },
  };
}
