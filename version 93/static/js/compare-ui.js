// Shared pieces of the comparison tools: the track list and the side-by-side measurement table.
import { h, icon } from './dom.js';
import { COLORS, LABELS } from './compare.js';

/** Table: one column per file; every number also shows how far it is from file A. rows: { label, vals: [text|null], nums?: [number|null], digits?, unit?, group? } */
export function metricTable(cols, rows) {
  const head = h('tr', null, h('th', { scope: 'col', class: 'mt-label' }, ''), cols.map((c, i) => h('th', { scope: 'col' },
    h('span', { class: 'mt-tag', style: `background:${COLORS[i]}` }, LABELS[i]), h('span', { class: 'mt-name', title: c }, c))));
  const body = [];
  let last = null;
  for (const r of rows) {
    if (r.group && r.group !== last) { last = r.group; body.push(h('tr', { class: 'mt-group' }, h('th', { colspan: String(cols.length + 1) }, r.group))); }
    const cells = r.vals.map((v, i) => {
      let d = null;
      if (i > 0 && r.nums && r.nums[0] != null && r.nums[i] != null && Number.isFinite(r.nums[0]) && Number.isFinite(r.nums[i])) {
        const diff = r.nums[i] - r.nums[0];
        if (Math.abs(diff) > Math.pow(10, -(r.digits ?? 1)) / 2) d = h('span', { class: 'mt-delta' }, `${diff > 0 ? '+' : '−'}${Math.abs(diff).toFixed(r.digits ?? 1)}${r.unit ? ' ' + r.unit : ''}`);
      }
      let best = false;
      if (r.best && r.nums && r.nums[i] != null && Number.isFinite(r.nums[i])) {
        const ok = r.nums.filter(x => x != null && Number.isFinite(x)), top = r.best === 'high' ? Math.max(...ok) : Math.min(...ok), tol = Math.pow(10, -(r.digits ?? 1)) / 2;
        best = ok.length > 1 && Math.abs(r.nums[i] - top) < tol && ok.some(x => Math.abs(x - top) >= tol);
      }
      const differs = i > 0 && r.vals[0] != null && v != null && String(v) !== String(r.vals[0]);
      return h('td', { class: `${differs && !d && !r.nums ? 'mt-diff' : ''}${best ? ' mt-best' : ''}`.trim() }, v == null ? h('span', { class: 'muted' }, '—') : String(v), best ? h('span', { class: 'mt-star', title: 'Better here' }, '★') : null, d);
    });
    body.push(h('tr', null, h('th', { scope: 'row', class: 'mt-label' }, r.label), cells));
  }
  return h('div', { class: 'mt-wrap' }, h('table', { class: 'mt' }, h('thead', null, head), h('tbody', null, body)));
}

/** One row per loaded file: colour tag, name, facts, "hear only this" and remove. */
export function trackRow({ i, name, meta, onSolo, onRemove, soloOn }) {
  const tag = h('span', { class: 'mt-tag lg', style: `background:${COLORS[i]}` }, LABELS[i]);
  const solo = h('button', { type: 'button', class: `icon-btn${soloOn ? ' on' : ''}`, 'aria-label': `Hear only ${LABELS[i]}`, title: `Hear only ${LABELS[i]}`, 'aria-pressed': String(!!soloOn) }, icon('headphones', 16));
  solo.addEventListener('click', onSolo);
  const rm = h('button', { type: 'button', class: 'icon-btn', 'aria-label': `Remove ${LABELS[i]}`, title: 'Remove' }, icon('x', 16));
  rm.addEventListener('click', onRemove);
  return h('div', { class: 'file-chip cmp-track' }, tag,
    h('div', { class: 'file-info' }, h('div', { class: 'file-name', title: name }, name), h('div', { class: 'file-meta' }, meta)), solo, rm);
}

export const fx = (v, d = 1, u = '') => (v == null || !Number.isFinite(v) ? null : `${v.toFixed(d)}${u}`);
export const hz = v => (v == null || !Number.isFinite(v) || v <= 0 ? null : v >= 1000 ? `${(v / 1000).toFixed(1)} kHz` : `${Math.round(v)} Hz`);
export const kbps = v => (v ? `${Math.round(v / 1000)} kb/s` : null);

/** Banner naming the best file. scores: [0..100|null]; reasons: [[text]] per file. */
export function qualityBanner(names, scores, reasons, how) {
  const ok = scores.map((v, i) => [v, i]).filter(([v]) => v != null && Number.isFinite(v));
  if (ok.length < 2) return null;
  ok.sort((a, b) => b[0] - a[0]);
  const [top, i] = ok[0], second = ok[1][0];
  const tie = top - second < 2;
  return h('div', { class: 'cmp-best', title: how },
    h('span', { class: 'mt-tag lg', style: `background:${tie ? '#888' : COLORS[i]}` }, tie ? '=' : LABELS[i]),
    h('div', null, h('b', null, tie ? 'Practically equal quality' : `${LABELS[i]} has the best quality`), h('div', { class: 'small muted' }, tie ? ok.map(([v, k]) => `${LABELS[k]} ${v.toFixed(0)}`).join('  ·  ') : `${names[i]} · score ${top.toFixed(0)} against ${ok.slice(1).map(([v, k]) => `${LABELS[k]} ${v.toFixed(0)}`).join(', ')}${reasons[i]?.length ? ' · ' + reasons[i].join(', ') : ''}`)));
}
