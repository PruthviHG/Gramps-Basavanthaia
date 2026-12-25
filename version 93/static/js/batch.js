// Shared helpers for "many files at once": a queue list, a runner (one or two at a time, failures do not stop the rest),
// and a place to put the results: a folder you pick (Chrome / Edge) or ZIP downloads (any browser).
import { h, icon, isAbort } from './dom.js';
import { progress } from './ui.js';
import { downloadBlob } from './audio.js';
import { planArchives, buildZipBlob } from './zip.js';

const strip = n => n.replace(/\.[^.]+$/, '');
export function uniqueBases(files) {
  const seen = new Map();
  return files.map(f => { const b = strip(f.name).replace(/[\\/:*?"<>|]+/g, '_') || 'file'; const k = b.toLowerCase(), n = (seen.get(k) || 0) + 1; seen.set(k, n); return n === 1 ? b : `${b} (${n})`; });
}

/** The list of queued files with a state for each: waiting, running, done, failed. */
export function queueView(files, { onRemove } = {}) {
  const rows = files.map((f, i) => {
    const st = h('span', { class: 'bq-st' }, 'Waiting'), ic = h('span', { class: 'bq-ic' });
    const rm = h('button', { type: 'button', class: 'btn small bq-rm', 'aria-label': `Remove ${f.name}` }, icon('x', 12));
    const el = h('div', { class: 'bq-row waiting', role: 'listitem' }, ic, h('span', { class: 'bq-name', title: f.name }, f.name), st, rm);
    rm.addEventListener('click', () => onRemove?.(i));
    return { el, st, ic, rm };
  });
  const el = h('div', { class: 'bq', role: 'list', 'aria-label': 'Files in the batch' }, rows.map(r => r.el));
  return {
    el,
    set(i, state, text) {
      const r = rows[i]; if (!r) return;
      r.el.className = `bq-row ${state}`; r.st.textContent = text || ({ waiting: 'Waiting', running: 'Working…', done: 'Done', failed: 'Failed' }[state]);
      r.ic.replaceChildren(state === 'running' ? h('span', { class: 'spinner' }) : state === 'done' ? icon('check', 14) : state === 'failed' ? icon('x', 14) : '');
      r.rm.hidden = state !== 'waiting' || !onRemove;
    },
    lock(b) { rows.forEach(r => { r.rm.hidden = b || !onRemove || !r.el.classList.contains('waiting'); }); },
  };
}

/** Run `job(item, index)` for every item, `limit` at a time. A failed job is recorded and the rest carry on. */
export async function runQueue(items, job, { limit = 1, signal } = {}) {
  let next = 0; const out = items.map(() => ({ ok: false }));
  const lane = async () => {
    for (;;) {
      if (signal?.aborted) return;
      const i = next++; if (i >= items.length) return;
      try { out[i] = { ok: true, value: await job(items[i], i) }; }
      catch (e) { if (isAbort(e) || signal?.aborted) { out[i] = { ok: false, aborted: true }; return; } out[i] = { ok: false, error: e }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  return out;
}

/** Where results go. Must be opened from a click (the folder picker needs it). Returns null when the person cancels. */
export async function openSink({ zipName = 'results' } = {}) {
  let dir = null;
  if (window.showDirectoryPicker) {
    try { dir = await window.showDirectoryPicker({ mode: 'readwrite' }); }
    catch (e) { if (e.name === 'AbortError') return null; dir = null; }
  }
  const small = []; const subs = new Map();
  const dirFor = async parts => { let d = dir, key = ''; for (const p of parts) { key += `/${p}`; if (!subs.has(key)) subs.set(key, await d.getDirectoryHandle(p, { create: true })); d = subs.get(key); } return d; };
  const sink = {
    mode: dir ? 'folder' : 'zip', where: dir ? `the folder “${dir.name}”` : 'your Downloads',
    /** one small file (a transcript) */
    async put(path, blob) {
      if (!dir) { small.push({ name: path, blob }); return; }
      const parts = path.split('/'), name = parts.pop(), d = await dirFor(parts);
      const w = await (await d.getFileHandle(name, { create: true })).createWritable(); await w.write(blob); await w.close();
    },
    /** many files that belong together (the pictures of one video) */
    async bundle(folder, files, name) {
      if (dir) { for (const f of files) await sink.put(`${folder}/${f.name}`, f.blob); return; }
      const parts = planArchives(files);
      for (let k = 0; k < parts.length; k++) { downloadBlob(await buildZipBlob(parts[k]), parts.length > 1 ? `${name}-part${k + 1}.zip` : `${name}.zip`); await new Promise(r => setTimeout(r, 500)); }
    },
    async finish() {
      if (dir || !small.length) return;
      const parts = planArchives(small);
      for (let k = 0; k < parts.length; k++) { downloadBlob(await buildZipBlob(parts[k]), parts.length > 1 ? `${zipName}-part${k + 1}.zip` : `${zipName}.zip`); await new Promise(r => setTimeout(r, 500)); }
    },
  };
  return sink;
}

/** One bar for the whole batch. */
export function batchProgress() { return progress(); }
