// Turns an analysed song (or the built-in demo) into the rounds the marble scene plays.
import { SHAPES } from './scene.js';
const NAMES = 'C C# D D# E F F# G G# A A# B'.split(' ');
export const noteName = (m) => NAMES[((m % 12) + 12) % 12] + (Math.floor(m / 12) - 1);
export const COLOURS = { gold: ['#ffd23f', 'Gold'], cyan: ['#35e6ff', 'Cyan'], pink: ['#ff5ecb', 'Pink'], violet: ['#7c8cff', 'Violet'], rainbow: ['rainbow', 'Rainbow'] };
const CYCLE_SHAPES = Object.keys(SHAPES), CYCLE_COLOURS = ['gold', 'cyan', 'pink', 'violet', 'rainbow', 'rainbow'];

/** The melody notes, thinned so no two are closer than `gap` seconds (the stronger one stays). */
export function pickNotes(tl, gap = 0.11) {
  const src = (tl.notes || []).filter((n) => n.enabled !== false).sort((a, b) => a.t - b.t), out = [];
  for (const n of src) { const last = out[out.length - 1]; if (last && n.t - last.t < gap) { if ((n.strength || 0) > (last.strength || 0)) out[out.length - 1] = n; } else out.push(n); }
  return out;
}
/** Split into `count` parts, cutting at the longest pause near each even division of the song. */
export function splitParts(notes, count) {
  if (count <= 1 || notes.length < count * 3) return [notes];
  const T0 = notes[0].t, T1 = notes[notes.length - 1].t, seg = (T1 - T0) / count, cuts = [0];
  for (let k = 1; k < count; k++) {
    const target = T0 + seg * k; let best = -1, gap = -1;
    for (let i = cuts[cuts.length - 1] + 3; i < notes.length - 2; i++) { if (Math.abs(notes[i].t - target) > seg * 0.3) continue; const g = notes[i].t - notes[i - 1].t; if (g > gap) { gap = g; best = i; } }
    if (best > 0) cuts.push(best);
  }
  cuts.push(notes.length);
  return cuts.slice(0, -1).map((c, i) => notes.slice(c, cuts[i + 1])).filter((p) => p.length);
}
export const defaultCount = (tl) => Math.max(1, Math.min(8, Math.round(tl.duration / 12)));
export function defaultPart(i, versus) { return { name: '', shape: CYCLE_SHAPES[i % 6], colour: CYCLE_COLOURS[i % 6], side: versus ? (i % 2 ? 'B' : 'A') : 'A' }; }

/** base = [{notes:[[t,name]...]}] groups; parts = per-group look. Returns the song the scene plays. */
export function buildSong(base, parts, seconds) {
  const rounds = base.map((g, i) => {
    const p = parts[i] || defaultPart(i), notes = g.notes, gaps = notes.slice(1).map((n, k) => n[0] - notes[k][0]).sort((a, b) => a - b), med = gaps.length ? gaps[gaps.length >> 1] : 1;
    return { side: p.side || 'A', label: p.name || '', shape: p.shape, colour: COLOURS[p.colour]?.[0] || p.colour || '#ffd23f', balls: med < 0.3 ? 2 : 1, start: notes[0][0], notes };
  });
  const last = rounds.length ? rounds[rounds.length - 1].notes.at(-1)[0] : 0;
  return { seconds: Math.max(seconds || 0, last + 0.6), rounds };
}
export function groupsFromTimeline(tl, count) {
  return splitParts(pickNotes(tl), count).map((p) => ({ notes: p.map((n) => [Math.round(n.t * 1000) / 1000, noteName(n.midi || 60)]) }));
}
/** The demo ships in the marble maker's own file format. */
export function fromMarbleFile(j) {
  const parts = j.rounds.map((r) => ({ name: r.label, shape: r.shape, colour: Object.keys(COLOURS).find((k) => COLOURS[k][0] === r.colour) || r.colour, side: r.side }));
  return { base: j.rounds.map((r) => ({ notes: r.notes })), parts, seconds: j.seconds, title: j.title, versus: { on: true, A: j.sides.A, B: j.sides.B } };
}
