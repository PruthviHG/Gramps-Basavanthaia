// Scene splitting: turns timed words into meaningful scenes (pure functions, no DOM).
const STOP = new Set(`a an the and or but if of to in on at for with without from by as is are was were be been being am it its this that these those i you your we they he she them his her our their my me us not no so than then too very just even still also about into over under up down out off again here there when while what why how who which because do does did have has had will would can could should may might`.split(/\s+/));
const norm = w => w.toLowerCase().replace(/[^a-z0-9']/g, '').replace(/'(s|re|ve|ll|d|t)$/, '');
const stem = w => { w = norm(w); for (const suf of ['ing', 'ed', 'es', 's']) if (w.length > suf.length + 3 && w.endsWith(suf)) return w.slice(0, -suf.length); return w; };
const stemsOf = text => new Set(text.split(/\s+/).map(stem).filter(w => w.length > 2 && !STOP.has(w)));
const jaccard = (a, b) => { if (!a.size || !b.size) return 0; let i = 0; for (const x of a) if (b.has(x)) i++; return i / (a.size + b.size - i); };

const END = /[.!?…。！？।؟]["'”’)\]]*$/;
const ABBR = /^(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|no|fig|approx|inc|ltd|co)\.$/i;
const CLAUSE_END = /[,;:—–-]$/;
const CLAUSE_START = /^(but|because|and|which|that's|so|until|while|yet|instead)$/i;

export function estimateWords(text) {
  const words = []; let t = 0;
  for (const para of text.split(/\n\s*\n/)) {
    for (const raw of para.split(/\s+/).filter(Boolean)) {
      const d = 0.12 + 0.055 * norm(raw).length;
      words.push({ t: raw, s: t, e: t + d }); t += d;
      if (END.test(raw)) t += 0.4; else if (/[,;:]$/.test(raw)) t += 0.18;
    }
    t += 0.5;
  }
  return words;
}

function makeUnit(words, from, to, prevEnd) {
  const ws = words.slice(from, to);
  return { from, to, s: ws[0].s, e: ws[to - from - 1].e, text: ws.map(w => w.t).join(' '), gap: prevEnd == null ? 0 : ws[0].s - prevEnd };
}
function splitLong(words, from, to, maxDur) {
  const dur = words[to - 1].e - words[from].s;
  if (dur <= maxDur || to - from < 6) return [[from, to]];
  const mid = (words[from].s + words[to - 1].e) / 2;
  let best = -1, bestD = Infinity;
  for (let i = from + 2; i <= to - 2; i++) {
    if (CLAUSE_END.test(words[i - 1].t) || CLAUSE_START.test(norm(words[i].t))) {
      const t = words[i].s;
      if (t - words[from].s < 1.2 || words[to - 1].e - t < 1.2) continue;
      const d = Math.abs(t - mid); if (d < bestD) { bestD = d; best = i; }
    }
  }
  if (best < 0) return [[from, to]];
  return [...splitLong(words, from, best, maxDur), ...splitLong(words, best, to, maxDur)];
}

/** Sentences (long ones are cut at natural clauses). */
export function buildUnits(words, { maxUnit = 7 } = {}) {
  const units = []; let from = 0, prevEnd = null;
  const flush = to => {
    if (to <= from) return;
    for (const [a, b] of splitLong(words, from, to, maxUnit)) { units.push(makeUnit(words, a, b, prevEnd)); prevEnd = words[b - 1].e; }
    from = to;
  };
  words.forEach((w, i) => { if (END.test(w.t) && !ABBR.test(w.t)) flush(i + 1); });
  flush(words.length);
  return units;
}

const CUES = [[/^(but|yet|however|instead)\b/i, 0.6], [/^what if\b/i, 0.7], [/^(because|so|now|then|here'?s|imagine|until|that'?s why|the truth|the real|in fact)\b/i, 0.5], [/^(and|which)\b/i, 0.15]];
export const PACES = { fast: { min: 3.5, max: 7, thr: 0.5 }, balanced: { min: 5.5, max: 10, thr: 0.55 }, calm: { min: 8, max: 15, thr: 0.65 } };

export function segment(units, pace = 'balanced') {
  const P = PACES[pace] || PACES.balanced;
  if (!units.length) return [];
  const stems = units.map(u => stemsOf(u.text));
  const win = (i, d) => { const s = new Set(); for (let k = Math.min(i, i + d); k <= Math.max(i, i + d); k++) if (units[k]) for (const x of stems[k]) s.add(x); return s; };
  const first2 = u => u.text.toLowerCase().split(/\s+/).slice(0, 2).join(' ');
  const boundary = i => {
    let b = 1 - jaccard(win(i - 1, -1), win(i, 1)) * 1.6;
    b = Math.max(0, b) * 0.6;
    for (const [re, w] of CUES) if (re.test(units[i].text)) { b += w; break; }
    if (units[i].gap >= 0.55) b += 0.35;
    if (/\?["'”]?$/.test(units[i - 1].text)) b += 0.3;
    if (first2(units[i]) === first2(units[i - 1])) b += 0.35;   // parallel lines → quick cuts
    return b;
  };
  const scenes = []; let cur = [0];
  const dur = c => units[c[c.length - 1]].e - units[c[0]].s;
  for (let i = 1; i < units.length; i++) {
    const d = dur(cur), withNext = units[i].e - units[cur[0]].s;
    let cut = false;
    if (withNext > P.max && d >= P.min * 0.7) cut = true;
    else if (d >= P.min && boundary(i) >= P.thr) cut = true;
    else if (d >= (P.min + P.max) / 2 && boundary(i) >= P.thr * 0.5) cut = true;
    if (cut) { scenes.push(cur); cur = [i]; } else cur.push(i);
  }
  scenes.push(cur);
  // fold any too-short scene into a neighbour so every scene is a complete thought
  for (let i = 0; i < scenes.length && scenes.length > 1;) {
    if (dur(scenes[i]) >= P.min * 0.7) { i++; continue; }
    if (i > 0 && dur([...scenes[i - 1], ...scenes[i]]) <= P.max * 1.4) { scenes[i - 1].push(...scenes[i]); scenes.splice(i, 1); }
    else if (i < scenes.length - 1 && dur([...scenes[i], ...scenes[i + 1]]) <= P.max * 1.4) { scenes[i].push(...scenes[i + 1]); scenes.splice(i + 1, 1); }
    else i++;
  }
  return scenes.map((c, i) => annotate(units, c, i, scenes.length));
}

function label(text, i) {
  const t = text.toLowerCase();
  if (i === 0) return 'Opening';
  if (/\bwhat if\b|isn'?t|the real|the truth|actually/.test(t)) return 'Turning point';
  if (/\?/.test(t)) return 'Question';
  if (/percent|%|years|history|existence|norm\b|ancient|ancestor|research|study/.test(t)) return 'Key insight';
  if (/\b(but|tried|can'?t|never|broken|failure|problem|struggl)/.test(t)) return 'Conflict';
  return 'Development';
}
function annotate(units, idx, i, n) {
  const a = units[idx[0]], b = units[idx[idx.length - 1]];
  const text = idx.map(k => units[k].text).join(' ');
  const sc = { from: a.from, to: b.to, s: a.s, e: b.e, text, label: label(text, i) };
  if (i === n - 1 && i > 0 && sc.label === 'Development') sc.label = 'Closing';
  return sc;
}

/** Build scenes from a list of unit indexes where a new scene starts (used by the AI planner). */
export function scenesFromStarts(units, starts) {
  const st = [...new Set([0, ...starts])].filter(i => Number.isInteger(i) && i >= 0 && i < units.length).sort((a, b) => a - b);
  const groups = st.map((a, k) => { const out = []; for (let i = a; i < (st[k + 1] ?? units.length); i++) out.push(i); return out; });
  const dur = c => units[c[c.length - 1]].e - units[c[0]].s;
  for (let i = 0; i < groups.length && groups.length > 1;) {          // never leave a scene too short to be a shot
    if (dur(groups[i]) >= 1.8) { i++; continue; }
    if (i > 0) { groups[i - 1].push(...groups[i]); groups.splice(i, 1); } else { groups[0].push(...groups[1]); groups.splice(1, 1); }
  }
  return groups.map((c, i) => annotate(units, c, i, groups.length));
}
