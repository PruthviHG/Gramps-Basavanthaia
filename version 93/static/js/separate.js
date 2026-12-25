// Mixing of the two stems made by the Spleeter separator (vocalsep.py).
export const dbToGain = db => (db <= -60 ? 0 : Math.pow(10, db / 20));

/** Mix the two stems with separate gains; soft-limits so boosting never clips. */
export function remix(vocals, music, vDb, mDb) {
  const gv = dbToGain(vDb), gm = dbToGain(mDb), len = vocals[0].length;
  const out = vocals.map((_, c) => { const o = new Float32Array(len), v = vocals[c], m = music[c]; for (let i = 0; i < len; i++) o[i] = v[i] * gv + m[i] * gm; return o; });
  let peak = 0; for (const c of out) for (let i = 0; i < len; i++) { const a = Math.abs(c[i]); if (a > peak) peak = a; }
  if (peak > 0.98) { const g = 0.98 / peak; for (const c of out) for (let i = 0; i < len; i++) c[i] *= g; }
  return out;
}
