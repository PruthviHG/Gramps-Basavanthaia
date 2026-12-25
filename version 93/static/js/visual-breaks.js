// "Visual breaks": cut a timed transcript wherever a person editing it would want a NEW picture —
// a new subject, place, time, object, number, angle, thought or voice. Three sizes:
//   smallest — a new visual for almost every phrase (quick cuts)
//   smaller  — one visual per short idea
//   small    — one visual per complete thought
// Pure functions (no DOM): input is [{t, s, e}] words, output is [{from, to, s, e, text}] segments.

const STOP = new Set(`a an the and or but if of to in on at for with without from by as is are was were be been being am it its this that these those i you your we they he she them his her our their my me us not no so than then too very just even still also about into over under up down out off again here there when while what why how who which because do does did have has had will would can could should may might get got like`.split(/\s+/));
const norm = w => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '').replace(/'(s|re|ve|ll|d|t)$/, '');
const stem = w => { w = norm(w); for (const suf of ['ing', 'ed', 'es', 's']) if (w.length > suf.length + 3 && w.endsWith(suf)) return w.slice(0, -suf.length); return w; };
const content = w => { const s = stem(w); return s.length > 2 && !STOP.has(s) ? s : ''; };

const END = /[.!?…。！？।؟]["'”’)\]]*$/;
const ABBR = /^(mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|no|fig|approx|inc|ltd|co)\.$/i;
const SOFT = /[,;:—–]$/;

// words that should never END a shot (the phrase is not finished)
const OPEN_END = new Set(`a an the of to in on at for with from by as and or but that which who whom whose his her their its your my our this these those some any each every no than into onto over under about like is are was were be been am will would can could should may might do does did have has had not very more most`.split(/\s+/));
// words that open a fresh shot
const NEW_SHOT = [
  [/^(suddenly|meanwhile|later|afterwards?|finally|eventually|instead|however|yet|still|otherwise)$/i, 0.55],
  [/^(but|then|now|so|until|before|after|once|whenever|while|when|as soon)$/i, 0.4],
  [/^(imagine|picture|look|see|watch|notice|remember|think|consider|listen|feel|hear|meet|enter|open|close|turn|walk|run|sit|stand)$/i, 0.4],
  [/^(first|second|third|next|last|another|other|every|each|one|two|three|four|five|six|seven|eight|nine|ten)$/i, 0.3],
  [/^(what|why|how|who|where|which)$/i, 0.3],
  [/^(because|that's|here's|there's|this is|it's)$/i, 0.15],
];
const TIME_PLACE = /^(at|in|on|inside|outside|under|behind|above|across|through|near|around|during|by|from|toward|towards|into|onto)$/i;
const TIMEWORDS = /^(morning|night|noon|midnight|today|tonight|tomorrow|yesterday|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|year|years|month|months|week|weeks|day|days|hour|hours|minute|minutes|second|seconds|century|decade|ago|dawn|dusk|evening|afternoon)$/i;
const PERCEPT = /^(see|saw|look|looked|watch|watched|notice|noticed|hear|heard|feel|felt|stare|staring|staring|imagine|picture|remember)\w*$/i;
// concrete, drawable things (a small lexicon; unknown nouns still count through novelty)
const CONCRETE = new RegExp(`^(ceiling|room|house|door|window|bed|pillow|phone|screen|clock|lamp|light|dark|night|moon|sun|sky|star|stars|street|city|road|car|train|plane|ship|sea|ocean|river|mountain|forest|tree|garden|field|desert|beach|kitchen|office|school|hospital|church|temple|market|shop|table|chair|cup|coffee|tea|food|bread|water|fire|smoke|rain|snow|wind|storm|cloud|hand|hands|eye|eyes|face|brain|heart|head|body|blood|bone|skin|hair|baby|child|children|man|woman|mother|father|doctor|teacher|soldier|king|queen|dog|cat|bird|horse|fish|book|paper|letter|map|key|money|coin|gold|stone|knife|sword|gun|robot|computer|laptop|camera|machine|factory|bridge|wall|floor|roof|stairs|mirror|photo|picture|painting|ancestor|ancestors|tribe|village|cave|campfire|supplements|bedroom|caffeine)s?$`, 'i');

const clean = t => t.replace(/[^\p{L}\p{N}']/gu, '');

export const LEVELS = {
  smallest: { label: 'Smallest', min: 0.75, max: 2.1, thr: 0.32, cap: 1.0 },
  smaller:  { label: 'Smaller',  min: 1.3,  max: 3.6, thr: 0.5,  cap: 2.3 },
  small:    { label: 'Small',    min: 2.8,  max: 6.5, thr: 0.62, cap: 4.2 },
};

const glue = ws => ws.map(w => w.t).reduce((a, t) => (a && /^[.\-–%:,;'’][\p{L}\p{N}.]*$/u.test(t) && !/[.!?]$/.test(a) ? a + t : (a ? a + ' ' : '') + t), '');

/** Score (0..~2) for starting a new shot just BEFORE word i. */
function scoreAt(words, i, ctx) {
  const prev = words[i - 1], w = words[i];
  const wc = clean(w.t).toLowerCase(), pc = clean(prev.t).toLowerCase();
  let sc = 0;
  if (END.test(prev.t) && !ABBR.test(prev.t)) sc += 0.65;
  else if (SOFT.test(prev.t)) sc += 0.3;
  const gap = w.s - prev.e;
  if (gap >= 0.8) sc += 0.55; else if (gap >= 0.45) sc += 0.35; else if (gap >= 0.25) sc += 0.15;
  for (const [re, v] of NEW_SHOT) if (re.test(wc)) { sc += v; break; }
  if (TIME_PLACE.test(wc)) { const nxt = words[i + 1]?.t || '', n2 = words[i + 2]?.t || ''; if (TIMEWORDS.test(clean(nxt)) || TIMEWORDS.test(clean(n2)) || /^\d/.test(clean(nxt))) sc += 0.35; else sc += 0.15; }
  if (/^\d/.test(wc) && !/^\d/.test(pc)) sc += 0.3;                               // a number / time / date appears
  if (/^["“‘'(]/.test(w.t)) sc += 0.3;                                              // a quotation begins
  if (i > 0 && /^[A-Z]/.test(w.t.replace(/^[^\p{L}]+/u, '')) && !END.test(prev.t) && !/^(I|I'm|I've|I'll|I'd)$/.test(clean(w.t))) sc += 0.2;   // proper name in mid-sentence
  if (PERCEPT.test(wc)) sc += 0.2;
  // novelty: do the next few content words bring things the last ones did not?
  const ahead = [], back = new Set();
  for (let k = i; k < Math.min(words.length, i + 7) && ahead.length < 4; k++) { const c = content(words[k].t); if (c) ahead.push(c); }
  for (let k = Math.max(0, i - 12); k < i; k++) { const c = content(words[k].t); if (c) back.add(c); }
  if (ahead.length >= 2) {
    const fresh = ahead.filter(c => !back.has(c) && !ctx.recent.has(c));
    let nov = fresh.length / ahead.length;
    const conc = fresh.filter(c => CONCRETE.test(c)).length;
    sc += nov * 0.35 + Math.min(2, conc) * 0.15;
    const repeated = ahead.filter(c => back.has(c)).length / ahead.length;           // same subject carries on → stay on the same picture
    sc -= repeated * 0.25;
  }
  // keep a subject with its verb; prefer cutting where a new phrase begins
  if (/^(is|are|was|were|be|been|am|has|have|had|do|does|did|will|would|can|could|should|may|might|isn't|aren't|wasn't|weren't|don't|doesn't|didn't|won't|can't)$/i.test(wc) && !END.test(prev.t) && !SOFT.test(prev.t)) sc -= 0.4;
  else if (/^(the|a|an|my|your|his|her|our|their|this|that|these|those|you|you've|you're|i|i'm|i've|we|we've|they|he|she|it|it's|there|what|but|and|or|because|if|when|where|while|for|of|in|on|at|from|to|with|without|like|about)$/i.test(wc)) sc += 0.25;
  // do not cut an unfinished phrase
  if (OPEN_END.has(pc) && !END.test(prev.t)) sc -= 0.8;
  if (/^(out|up|off|down|away|back|over|on|in)$/i.test(wc) && !END.test(prev.t) && !SOFT.test(prev.t)) sc -= 0.5;   // verb particle belongs to the verb
  if (/^(and|or|to|of|that|which|than|the|a|an)$/i.test(wc) && !SOFT.test(prev.t) && !END.test(prev.t)) sc -= 0.25;
  if (!END.test(prev.t) && (END.test(w.t) || (words[i + 1] && END.test(words[i + 1].t)))) sc -= 0.6;   // don't strand one or two words from the end of a sentence
  return sc;
}

export function visualBreaks(words, level = 'smaller') {
  const P = LEVELS[level] || LEVELS.smaller;
  const n = words.length;
  if (!n) return [];
  const ctx = { recent: new Set() };
  const score = new Float32Array(n);
  for (let i = 1; i < n; i++) {
    score[i] = scoreAt(words, i, ctx);
    const c = content(words[i - 1].t); if (c) { ctx.recent.add(c); if (ctx.recent.size > 40) ctx.recent.delete(ctx.recent.values().next().value); }
  }
  const starts = [0];
  let from = 0;
  while (true) {
    const t0 = words[from].s;
    let pick = -1, bestInWindow = -1, bestScore = -Infinity;
    for (let i = from + 1; i < n; i++) {
      const el = words[i].s - t0, left = words[n - 1].e - words[i].s;
      if (el < P.min) continue;
      if (left < P.min * 0.7) break;                                               // never leave a stub at the end
      if (score[i] >= P.thr) { pick = i; break; }
      if (el >= P.cap && score[i] > bestScore) { bestScore = score[i]; bestInWindow = i; }
      if (el >= P.max) break;
    }
    if (pick < 0 && bestInWindow >= 0) pick = bestInWindow;     // too long: cut at the best spot we saw
    if (pick < 0) break;
    starts.push(pick); from = pick;
  }
  return starts.map((a, k) => { const b = starts[k + 1] ?? n; return { from: a, to: b, s: words[a].s, e: words[b - 1].e, text: glue(words.slice(a, b)) }; });
}

export const clock = t => { t = Math.max(0, Math.floor(t + 0.001)); const hh = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = t % 60; return hh ? `${hh}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`; };
