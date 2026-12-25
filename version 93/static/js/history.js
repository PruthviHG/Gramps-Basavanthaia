// Saved takes: every finished voice-over is kept on this computer (IndexedDB) so you can replay, star, download or reuse it.
// Starred takes are never removed; the oldest others are cleared beyond the limit. Everything fails soft if storage is blocked.
const DB = 'om-sai-raam-takes', TABLE = 'takes';
let dbp = null;
function open() {
  if (!dbp) dbp = new Promise((res, rej) => {
    try {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(TABLE, { keyPath: 'id', autoIncrement: true });
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    } catch (e) { rej(e); }
  });
  return dbp;
}
const tx = (mode, fn) => open().then(db => new Promise((res, rej) => { const t = db.transaction(TABLE, mode); const q = fn(t.objectStore(TABLE)); t.oncomplete = () => res(q?.result); t.onerror = () => rej(t.error); })).catch(() => undefined);

export const MAX_SAVE_SECONDS = 20 * 60;

export async function listTakes() {
  const all = (await tx('readonly', s => s.getAll())) || [];
  return all.sort((a, b) => b.ts - a.ts);
}
export const addTake = take => tx('readwrite', s => s.add({ ...take, ts: Date.now(), starred: false }));
export const getTake = id => tx('readonly', s => s.get(id));
export const deleteTake = id => tx('readwrite', s => s.delete(id));
export async function setStar(id, on) {
  const t = await getTake(id);
  if (t) await tx('readwrite', s => s.put({ ...t, starred: on }));
}
/** Keep every starred take plus the newest `keep` others (0 = keep all). */
export async function prune(keep) {
  if (!keep) return;
  const rest = (await listTakes()).filter(t => !t.starred);
  for (const t of rest.slice(keep)) await deleteTake(t.id);
}
