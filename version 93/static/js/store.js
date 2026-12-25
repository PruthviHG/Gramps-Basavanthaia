// Tiny saved-work store (IndexedDB, stays on this computer). Every call fails soft: if storage is blocked, nothing breaks.
const DB = 'om-sai-raam', TABLE = 'work';
let dbp = null;
function open() {
  if (!dbp) dbp = new Promise((res, rej) => {
    try {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(TABLE);
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    } catch (e) { rej(e); }
  });
  return dbp;
}
const run = (mode, fn) => open().then(db => new Promise((res, rej) => { const tx = db.transaction(TABLE, mode); const q = fn(tx.objectStore(TABLE)); tx.oncomplete = () => res(q?.result); tx.onerror = () => rej(tx.error); })).catch(() => undefined);
export const saveWork = (key, value) => run('readwrite', s => s.put({ ...value, savedAt: Date.now() }, key));
export const loadWork = key => run('readonly', s => s.get(key));
export const dropWork = key => run('readwrite', s => s.delete(key));
export const workKey = (kind, file) => `${kind}:${file.name}:${file.size}`;
