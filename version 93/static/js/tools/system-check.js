// System check: what this computer can do, what is installed, how much space the models use, and how to fix problems.
import { h, icon, fmtBytes, toast } from '../dom.js';
import { workspace, notice } from '../ui.js';

const DOT = { ok: '●', warn: '▲', bad: '✕' };

export default {
  mount(ctx) {
    const list = h('div', { class: 'stack' }), models = h('div', { class: 'stack' });
    const again = h('button', { type: 'button', class: 'btn primary' }, icon('sliders', 16), 'Check again');
    const card = h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'This computer')), list, h('div', { class: 'tool-actions' }, again));
    const mcard = h('section', { class: 'card stack' }, h('div', { class: 'card-head' }, h('h2', null, 'Models on this computer')), models);

    async function load() {
      list.replaceChildren(h('div', { class: 'skeleton-row' }, h('span', { class: 'spinner' }), 'Checking… (this takes a few seconds)'));
      try {
        const r = await fetch('/system', { signal: ctx.signal });
        if (!r.ok) throw new Error('The check could not run.');
        const d = await r.json();
        list.replaceChildren(...d.items.map(i => h('div', { class: `sys-row sys-${i.status}` },
          h('span', { class: 'sys-dot', 'aria-label': i.status }, DOT[i.status] || '●'),
          h('div', { class: 'sys-main' }, h('div', { class: 'sys-label' }, i.label), h('div', { class: 'field-hint keep' }, i.detail), i.fix ? h('div', { class: 'field-hint sys-fix' }, i.fix) : null))));
        models.replaceChildren(...(d.models.length ? d.models.map(m => {
          const del = m.id ? h('button', { type: 'button', class: 'btn ghost small' }, icon('trash', 14), 'Remove') : null;
          del?.addEventListener('click', async () => {
            if (!confirm(`Remove ${m.name}? It will download again the next time it is needed.`)) return;
            const rr = await fetch('/models/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: m.id }) });
            toast(rr.ok ? 'Removed.' : 'Could not remove it.'); load();
          });
          return h('div', { class: 'take' }, h('div', { class: 'take-main' }, h('div', { class: 'take-text' }, m.name), h('div', { class: 'field-hint keep' }, `${m.kind} · ${fmtBytes(m.bytes)}`)), h('div', { class: 'take-actions' }, del));
        }) : [h('div', { class: 'field-hint keep' }, 'Nothing downloaded yet.')]), h('div', { class: 'field-hint keep' }, `Folder: ${d.folder}`));
      } catch (e) {
        if (ctx.alive) list.replaceChildren(notice('error', e.message || 'The check could not run.'));
      }
    }
    again.addEventListener('click', load);
    load();
    ctx.root.append(workspace({ title: 'System check', subtitle: 'See what this computer can do, what is installed and how to fix problems.', main: [card], side: [mcard] }));
  },
};
