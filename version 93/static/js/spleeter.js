// Client for the Spleeter separator running on this computer (vocalsep.py).
import { sleep, abortError } from './dom.js';

/** Reads the 32-bit float stereo WAV the server writes, keeping it at 44.1 kHz (no resampling). */
function readStem(buffer) {
  const data = new Float32Array(buffer, 44);
  const n = data.length >> 1, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = data[2 * i]; R[i] = data[2 * i + 1]; }
  return [L, R];
}

async function fail(res) {
  let message = `Server error ${res.status}`;
  try { message = (await res.json()).error || message; } catch { /* not json */ }
  throw new Error(message);
}

/**
 * @param {Blob} file any audio or video file
 * @returns {Promise<{vocals:Float32Array[], music:Float32Array[], sampleRate:number}>}
 */
export async function spleeter(file, { onProgress, signal } = {}) {
  const form = new FormData();
  form.append('file', file, 'input');
  onProgress?.(0, 'Sending…');
  const started = await fetch('/separate', { method: 'POST', body: form, signal });
  if (!started.ok) await fail(started);
  const { id } = await started.json();
  const drop = () => { fetch(`/separate/${id}`, { method: 'DELETE', keepalive: true }).catch(() => {}); };
  signal?.addEventListener('abort', drop, { once: true });
  try {
    for (;;) {
      await sleep(400, signal);
      const res = await fetch(`/separate/${id}`, { signal });
      if (!res.ok) await fail(res);
      const job = await res.json();
      if (job.state === 'done') break;
      if (job.state === 'error') throw new Error(job.error);
      if (job.state === 'cancelled') throw abortError();
      const pct = Math.round(job.progress * 100);
      if (job.state === 'model') onProgress?.(job.progress, `Getting the model (first time only)… ${pct}%`);
      else if (job.state === 'running') onProgress?.(job.progress, `Separating… ${pct}%`);
      else onProgress?.(0, 'Waiting…');
    }
    const get = async stem => { const r = await fetch(`/separate/${id}/${stem}`, { signal }); if (!r.ok) await fail(r); return readStem(await r.arrayBuffer()); };
    const vocals = await get('vocals'), music = await get('music');
    return { vocals, music, sampleRate: 44100 };
  } finally {
    signal?.removeEventListener('abort', drop);
    drop();
  }
}
