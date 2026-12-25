/* Finds who says what in a script, so each character can get a voice.
 *
 * 1. Labelled scripts ("Ollie: Best day ever!") are read exactly.
 * 2. Scripts with "quoted speech" use the quotes.
 * 3. Story scripts with [emotion] cues (no labels) are read by their wording: first-person narration vs dialogue, names
 *    that are addressed ("Ollie, no!"), and narration that introduces a speaker ("Derek scoffed.").
 * The result is a first guess: every line can be changed by hand on the page. */

const NARRATOR = 'Narrator';
let FREQ = new Map();    // how often each capitalised word occurs: a name that is addressed must be a real name
let NAR = NARRATOR;     // the narrator's own name once it is known (the person addressed most, who never acts in third person)
const TITLES = /\b(Mr|Mrs|Ms|Dr|St)\./g;

const NOT_NAMES = new Set(('The A An And But So Then Now Well Okay Oh Yes No Yeah Wait Look Just Plus Maybe Please Sorry Thanks Thank Hey Hi Hello ' +
  'Right Fine Sure Stop Come Let Do Does Did Is Are Was Were Have Has Had I We You He She They It My Our Your His Her Their ' +
  'That This These Those There Here What Why How When Where Who Which If At In On Of For To With Without From By As After Before ' +
  'Suddenly Meanwhile Later Finally Actually Literally Bro Man Dude Kid Sir Miss Ten Two Three One Four Five Six Seven Eight Nine ' +
  'Click Mayday Nobody Everybody Somebody Nothing Everything').split(' '));
const ROLES = 'guard conductor man woman porter worker officer grandpa grandma grandfather grandmother boy girl teacher doctor captain driver clerk waiter nurse king queen announcer soldier stranger lady vendor shopkeeper cop police principal coach mom dad mother father uncle aunt'.split(' ');
const PAST = /\b(was|were|had|did|said|ran|went|got|gave|took|saw|stood|held|sat|came|made|felt|told|knew|thought|threw|slid|shot|began|dove|swung|flew|fell|left|kept|met|paid|led|spoke|woke|wrote|rode|drove|ate|heard|found|lost|won|bought|brought|caught|taught|sank|sang|swam|\w{3,}ed)\b/i;
const SAYV = /\b(said|asked|replied|answered|shouted|yelled|whispered|muttered|sighed|scoffed|smiled|laughed|cried|called|added|snapped|screamed|groaned|grinned|nodded|saluted|announced|boomed)\b/i;
const CONTR = /\b(I'm|I’m|you're|you’re|we're|we’re|they're|let's|let’s|I'll|I’ll|I've|I’ve|we'll|we’ll|don't|don’t|can't|can’t|won't|won’t|isn't|isn’t|aren't|it's|it’s|that's|that’s|what's|what’s|there's|there’s|gonna|wanna|ain't)\b/i;
const SECOND = /\b(you|your|yours|yourself|y'all)\b/i;
const THIRD_START = /^(?:then|suddenly|that morning|at the|at|right then|later|meanwhile|without|the|a|an|he|she|they|it|his|her|their|my|our|two minutes later|ten minutes later|\p{Lu}\p{Ll}+)\b/u;

const clean = s => s.replace(/\s+/g, ' ').trim();
const titleCase = s => clean(s).replace(/\b\p{L}/gu, c => c.toUpperCase());

/** Cut one run of text into sentences without breaking "Mr. Vance" or "4.4". */
function sentences(text) {
  const t = text.replace(TITLES, '$1\u0001');
  const out = [];
  let start = 0;
  const re = /[.!?…]+["”’)\]]*(?=\s+[\p{Lu}\p{N}"“‘(\[]|\s*$)/gu;
  let m;
  while ((m = re.exec(t))) {
    const end = m.index + m[0].length;
    out.push(t.slice(start, end)); start = end;
  }
  if (start < t.length) out.push(t.slice(start));
  return out.map(s => clean(s.replace(/\u0001/g, '.'))).filter(s => /[\p{L}\p{N}]/u.test(s));
}

/** How much a sentence reads like narration (higher) rather than something a character says (lower). */
function narrScore(s) {
  const w = s.replace(/["“”]/g, '').trim();
  let n = 0;
  if (PAST.test(w)) n += 3;
  if (THIRD_START.test(w) && !/^(?:I|We)\b/.test(w)) n += 1;
  if (/^(?:\p{Lu}\p{Ll}+|He|She|They|I|We)\s+(?:\w+\s+)?(?:said|asked|replied|whispered|shouted|yelled|sighed|scoffed|smiled|laughed|snapped|added|muttered|nodded|saluted)\b/u.test(w)) n += 2;
  if (SECOND.test(w)) n -= 3;
  if (CONTR.test(w)) n -= 2;
  if (/\?["”’)]*$/.test(w)) n -= 2;
  else if (/!["”’)]*$/.test(w)) n -= 1;
  if (w.split(/\s+/).length < 4) n -= 1;
  return n;
}

/** The speaker an introducing narration sentence points at ("Derek scoffed." -> Derek), or null. */
function subjectOf(s, lastNamed) {
  const w = s.replace(/^["“]/, '').replace(/^(?:then|suddenly|right then|later|meanwhile|(?:two|ten|five) (?:minutes|seconds) later,?)\s+/i, '');
  let m = w.match(/^(\p{Lu}\p{Ll}+)\b/u);
  if (m && !NOT_NAMES.has(m[1])) return m[1];
  if (/^(?:He|She)\b/.test(w) && lastNamed) return lastNamed;
  if (/^(?:I|We|My)\b/.test(w)) return NAR;
  m = w.match(/^(?:The|A|An|Our|That)\s+((?:[a-z-]+\s+){0,2}?)([a-z-]+)\b/);
  if (m && ROLES.includes(m[2])) return titleCase(m[2]);
  if (m && /\bold man\b/.test(w)) return 'Old man';
  // a name later in the sentence ("my best friend Ollie stopped ...") is the most likely next speaker
  const later = [...w.matchAll(/\s(\p{Lu}\p{Ll}+)\b/gu)].map(x => x[1]).filter(n => !NOT_NAMES.has(n));
  return later.length ? later[later.length - 1] : null;
}

function vocatives(s) {
  const out = [];
  const re = /(?:^|[\s,"“])(\p{Lu}\p{Ll}+|[Gg]rand(?:pa|ma)|[Cc]onductor|[Oo]fficer|[Ss]ir)\s*(?=[,!?]|$)|^(\p{Lu}\p{Ll}+)\s*[,!?]/gu;
  let m;
  while ((m = re.exec(s))) { const n = m[1] || m[2]; if (n && !NOT_NAMES.has(n) && ((FREQ.get(n) || 0) >= 2 || ROLES.includes(n.toLowerCase()))) out.push(titleCase(n)); }
  return out;
}

/** "TOBY" -> "Toby", "ALL" -> "Everyone"; "(V.O.)" is dropped (narration and dialogue of one person share one voice). */
export function niceName(n) {
  n = clean(n).replace(/\s*\(\s*(?:V\.?O\.?|O\.?S\.?|O\.?C\.?)\s*\)\s*$/i, '');
  if (/^(?:all|everyone|everybody|chorus|crowd|group)$/i.test(n)) return 'Everyone';
  if (/^narrator$/i.test(n)) return NARRATOR;
  if (n === n.toUpperCase()) n = n.toLowerCase();
  return titleCase(n);
}

/** An AI's answer often has scene headings, code fences, bold marks and notes after the script: keep only the speaker lines. */
function cleanAnswer(raw) {
  const out = [];
  for (let l of String(raw).replace(/\r/g, '').split('\n')) {
    if (/^\s*(?:#+\s*)?(?:\**\s*)?(?:ROSTER|AMBIGUITY LOG|ROUND-?TRIP|VOICE MAPPING|CAST)\b/i.test(l) && out.length) break;
    if (/^\s*```/.test(l) || /^\s*(?:#+\s*)?(?:\**\s*)?SCENE\s+\d+/i.test(l) || /^\s*[-=*_]{3,}\s*$/.test(l)) continue;
    l = l.replace(/\*\*/g, '').replace(/^\s*[-*•]\s+(?=\S+\s*(?:\([^)]*\))?\s*:)/, '').replace(/^\s*\d+[.)]\s+(?=\S+\s*(?:\([^)]*\))?\s*:)/, '');
    out.push(l);
  }
  return out.join('\n');
}

function labelled(raw0, strictShare = 0.5) {
  const raw = cleanAnswer(raw0);
  const rows = raw.split('\n').map(l => l.trim()).filter(Boolean);
  const re = /^([\p{Lu}][\p{L}\p{N} .'’-]{0,28}?)\s*((?:\([^)]{1,30}\)\s*)?)\s*:\s+(\S.*)$/u;
  const hits = rows.map(r => r.match(re));
  const names = hits.filter(Boolean).map(m => niceName(m[1]));
  const distinct = new Set(names);
  if (names.length < 2 || distinct.size < 2 || names.length < rows.length * strictShare) return null;
  const lines = []; let who = NARRATOR;
  rows.forEach((r, i) => {
    const m = hits[i];
    if (m) {
      who = niceName(m[1]);
      let cue = (m[2] || '').replace(/[()\s]+/g, ' ').trim();
      if (/^(?:V\.?O\.?|O\.?S\.?|O\.?C\.?)$/i.test(cue)) cue = '';
      let body = m[3];
      if (/^\(?[^)\p{L}]*\)?$/u.test(body.replace(/\[[^\]]*\]/g, '').trim()) || /^\([^)]*\)$/.test(body.replace(/\[[^\]]*\]/g, '').trim())) return;   // "(cheering)": not speech
      lines.push(...splitLines(who, (cue ? `[${cue}] ` : '') + body));
    } else lines.push(...splitLines(who, r));
  });
  return lines;
}

/** The text a reader would hear, for comparing a labelled answer with the original script. */
const words = t => String(t).replace(/\[[^\]]*\]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase();

/** Reads the answer of an AI that was given buildPrompt(); also reports whether it changed any wording. */
export function parseAnswer(answer, original) {
  const lines = labelled(answer, 0.3);
  if (!lines || !lines.length) return null;
  const same = words(lines.map(l => l.text).join(' ')) === words(original);
  const count = new Map(); lines.forEach(l => count.set(l.who, (count.get(l.who) || 0) + 1));
  const chars = [...count].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  return { lines, chars, same };
}

/** The request to paste into any AI chat. The answer comes back in the one format this page reads exactly. */
export function buildPrompt(script) {
  return `Turn this plain voice-over script into a speaker-labelled script for text-to-speech.

How to decide who speaks:
1. Find the narrator first. If the story is told in the first person ("my best friend Ollie stopped", "I grabbed a handrail"), the narrator is a character: use the name other characters call them (for example Toby), and use that one name for both their narration and their spoken lines.
2. Split every paragraph into sentences and decide for each one: narration (past-tense action, scene-setting, "I said,") or dialogue (names used to address someone, "you", commands, questions, exclamations).
3. For dialogue, decide the speaker in this order: (a) a lead-in right before it ("Derek scoffed.", "I said,"); (b) the person addressed in a line is never its speaker ("Ollie, no!" is not Ollie); (c) the person who was just addressed usually answers next; (d) role words ("Kid," said by an adult, orders about the train from the conductor); (e) the person who just acted, as the weakest hint; (f) what each character is like. Cheers and shouted-together lines are EVERYONE.
4. Animals and objects never speak unless the script gives them real words.
5. Create a role label for unnamed speakers (GUARD, CONDUCTOR, GRANDPA).

Output rules:
- One speaker per line, in this exact form: NAME: [emotion tag] text
- Narration lines use the narrator's name too.
- Put the emotion tag from the script at the start of the line that it belongs to; split a line wherever narration and dialogue meet, or the speaker changes.
- Never change, add or remove any word of the script, and keep the original order. Only add the labels and split the lines.
- Output ONLY the labelled script: no scene headings, no notes, no lists, no code block.

SCRIPT:
${script.trim()}`;
}

/** The script cut into numbered pieces for the AI: one per sentence, spoken quotes kept apart from the narration.
 *  `t` is what the AI reads; `text` is what the voice says. */
export function pieces(raw) {
  const out = [];
  String(raw || '').replace(/\r/g, '').split('\n').filter(l => l.trim()).forEach((para, p) => {
    let pending = '';                        // a [direction] belongs to the sentence after it
    const plain = run => {
      for (const seg of run.split(/(\[[^\]]{1,80}\])/)) {
        if (/^\[[^\]]{1,80}\]$/.test(seg)) { pending += (pending ? ' ' : '') + seg; continue; }
        for (const s of sentences(seg)) { const text = pending ? `${pending} ${s}` : s; out.push({ p, t: text, text }); pending = ''; }
      }
    };
    let buf = '';
    for (const seg of para.split(/(“[^“”]{1,1500}”|"[^"]{1,1500}")/)) {
      const quoted = /^(“[^“”]+”|"[^"]+")$/.test(seg);
      // a quoted word used for emphasis stays inside its sentence; real speech ends with a mark or follows a comma or colon
      if (quoted && (/[.!?,…—-]\s*["”]$/.test(seg) || /[,:]\s*$/.test(buf) || !buf.trim())) {
        plain(buf); buf = '';
        for (const s of sentences(seg.slice(1, -1))) {
          const text = pending ? `${pending} ${s}` : s;
          out.push({ p, t: pending ? `${pending} “${s}”` : `“${s}”`, text }); pending = '';
        }
      } else buf += seg;
    }
    plain(buf);
    if (pending && out.length) { const last = out[out.length - 1]; last.t += ` ${pending}`; last.text += ` ${pending}`; }
  });
  return out;
}

function splitLines(who, text) {
  const parts = [], tagRe = /(\[[^\]]{1,80}\])/;
  let pending = '';
  for (const seg of text.split(tagRe)) {
    if (tagRe.test(seg) && /^\[/.test(seg)) { pending += (pending ? ' ' : '') + seg; continue; }
    const ss = sentences(seg);
    ss.forEach((s, i) => { parts.push({ who, conf: 'high', text: i === 0 && pending ? `${pending} ${s}` : s }); if (i === 0) pending = ''; });
  }
  if (pending && parts.length) parts[parts.length - 1].text += ` ${pending}`;
  return parts;
}

/** Story scripts: one item per sentence, with a guess at who says it. */
function story(raw, known) {
  NAR = known || NARRATOR;
  FREQ = new Map(); for (const w of raw.match(/\p{Lu}\p{Ll}+/gu) || []) FREQ.set(w, (FREQ.get(w) || 0) + 1);
  const items = [];        // { kind: 'N'|'D', text, tag }
  const hasQuotes = (raw.match(/[“”"]/g) || []).length >= 6;
  for (const para of raw.split('\n')) {
    if (!para.trim()) continue;
    if (hasQuotes) {
      para.split(/([“"][^”"]{1,600}[”"])/).forEach(seg => {
        if (!seg.trim()) return;
        const quoted = /^[“"].*[”"]$/.test(seg);
        if (quoted) items.push({ kind: 'D', text: seg.slice(1, -1).trim(), firstOfTag: true });
        else sentences(seg).forEach(s => items.push({ kind: 'N', text: s }));
      });
      continue;
    }
    let pending = '', prev = null;       // prev: kind of the previous sentence of this paragraph
    let pendingTag = false;
    for (const seg of para.split(/(\[[^\]]{1,80}\])/)) {
      if (!seg.trim()) continue;
      if (/^\[[^\]]{1,80}\]$/.test(seg)) { pending += (pending ? ' ' : '') + seg; pendingTag = true; continue; }
      let first = pendingTag; pendingTag = false; let afterD = first;
      for (const s of sentences(seg)) {
        const sc = narrScore(s);
        const T = (first || prev === 'D') ? 4 : 2;
        const kind = sc >= T ? 'N' : 'D';
        // text before any cue that has no mark of speech stays narration
        const k = (!first && prev === null && sc >= 1) ? 'N' : kind;
        items.push({ kind: k, text: pending && first ? `${pending} ${s}` : s, firstOfTag: first });
        pending = first ? '' : pending; first = false; prev = k; afterD = k === 'D';
      }
    }
    if (pending && items.length) items[items.length - 1].text += ` ${pending}`;
    items.push({ kind: 'BR' });
  }

  // who speaks: the rules of the method, in priority order
  //   R1 a speech lead-in right before ("Derek scoffed.", "I said,")      -> HIGH
  //   R2 a person who is addressed ("Ollie, no!") is not the speaker
  //   R3 turn-taking: the person just addressed answers                  -> MED (HIGH when R5 agrees)
  //   R5 the person who just acted (weakest hint)                         -> MED
  //   R8 group cues in the tag (chorus, cheering, everyone)               -> "Everyone"
  //   otherwise the other side of the last exchange                       -> LOW (shown for checking)
  const animals = new Set();
  for (const m of raw.matchAll(/\b(\p{Lu}\p{Ll}+)\s+(?:sneezed|squawked|barked|meowed|purred|chirped|hissed|growled|woofed|quacked|oinked|neighed)\b/gu)) animals.add(m[1]);
  for (const m of raw.matchAll(/\b(?:cat|dog|parrot|bird|hamster|horse|puppy|kitten|rabbit|monkey|pet)\s+(?:named|called)\s+(\p{Lu}\p{Ll}+)|\b(\p{Lu}\p{Ll}+)\s+the\s+(?:cat|dog|parrot|bird|hamster|horse|puppy|kitten|rabbit|monkey)\b/gu)) animals.add(m[1] || m[2]);
  const lines = []; let recent = [], lastNamed = null, intro = null, curSpeaker = null, curConf = 'low', turn = 0; const when = new Map();
  let lastD = null, sinceNarr = 99;
  const addressed = new Map(), subjects = new Set(), strict = new Set();
  const isKnown = n => n === NAR || strict.has(n) || addressed.has(n);
  const pick = (voc, tag) => {
    const no = n => !n || voc.includes(n) || animals.has(n);
    if (/\b(?:chorus|cheers?|cheering|everyone|everybody|crowd|in unison|all together)\b/i.test(tag || '')) return { who: 'Everyone', conf: 'med' };
    const r1 = intro && intro.said && !no(intro.name) ? intro.name : null;
    const r5 = intro && !intro.said && intro.name !== NAR && !no(intro.name) ? intro.name : null;
    let r3 = null;
    if (lastD && sinceNarr === 0) { const x = lastD.voc.find(v => v !== lastD.who && isKnown(v) && !no(v)); if (x) r3 = x; }
    if (r1) return { who: r1, conf: 'high' };
    if (r3) return { who: r3, conf: r5 === r3 ? 'high' : 'med' };
    if (r5) return { who: r5, conf: 'med' };
    const others = recent.filter(r => !no(r));
    if (!others.length) return { who: NAR, conf: 'low' };
    if (voc.length) return { who: others[0], conf: 'low' };
    const back = recent[1];
    return { who: back && !no(back) && turn - (when.get(back) || 0) <= 3 ? back : (recent[0] === NAR ? others[0] : NAR), conf: 'low' };
  };
  for (const it of items) {
    if (it.kind === 'BR') { lines.push({ br: true }); continue; }
    if (it.kind === 'N') {
      const body = it.text.replace(/^(?:\[[^\]]*\]\s*)+/, '');
      const sub = subjectOf(body, lastNamed);
      if (sub && sub !== NAR) { lastNamed = sub; subjects.add(sub); }
      const st = body.match(/^(?:(?:then|suddenly|right then|later) )?(\p{Lu}\p{Ll}+)\b/iu);
      if (st) strict.add(st[1]);
      if (sub) intro = { name: sub, said: SAYV.test(body) };
      else if (/\b(?:my|me|I)\b/i.test(body)) intro = { name: NAR, said: false };
      lines.push({ who: NAR, text: it.text, narration: true, conf: 'high' });
      curSpeaker = null; sinceNarr++;
      continue;
    }
    const voc = vocatives(it.text);
    voc.forEach(v => addressed.set(v, (addressed.get(v) || 0) + 1));
    let who, conf;
    if (it.firstOfTag || !curSpeaker) {
      ({ who, conf } = pick(voc, it.text.match(/^\[[^\]]*\]/)?.[0]));
      curSpeaker = who; curConf = conf; lastD = { who, voc: [...voc] };
    } else { who = curSpeaker; conf = curConf; lastD.voc.push(...voc); }
    turn++; when.set(who, turn); sinceNarr = 0;
    recent = [who, ...recent.filter(r => r !== who)].slice(0, 4);
    lines.push({ who, text: it.text, conf });
    if (it.firstOfTag) intro = null;
  }

  // the narrator's own name: someone who is addressed often but never appears as a subject of the narration
    let narrName = null, best = 1;      // needs to be addressed at least twice
  for (const [n, c] of addressed) if (c > best && !strict.has(n) && n !== NAR && !ROLES.includes(n.toLowerCase())) { narrName = n; best = c; }
  return { lines, narrName };
}

export function parseScript(raw) {
  const text = String(raw || '').replace(/\r/g, '').trim();
  if (!text) return { lines: [], chars: [], labelled: false };
  let lines = labelled(text), isLabelled = !!lines, narrName = null;
  if (!lines) {
    let r = story(text);
    narrName = r.narrName;
    if (narrName) r = story(text, narrName);          // second pass, now that the narrator's name is known
    lines = r.lines; NAR = NARRATOR;
  }
  lines = lines.filter(l => !l.br && l.text && /[\p{L}\p{N}]/u.test(l.text.replace(/\[[^\]]*\]/g, '')));
  const count = new Map();
  lines.forEach(l => count.set(l.who, (count.get(l.who) || 0) + 1));
  const chars = [...count].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n);
  const nar = narrName || NARRATOR;
  const i = chars.findIndex(c => c.name === nar);
  if (i > 0) chars.unshift(...chars.splice(i, 1));
  return { lines, chars, labelled: isLabelled, narrator: count.has(nar) ? nar : null };
}

/** Lines of the same speaker that follow each other are spoken as one piece (better flow, fewer requests). */
export function castChunks(lines, voiceOf, { max = 900 } = {}) {
  const out = [];
  for (const l of lines) {
    const voice = voiceOf(l.who);
    const last = out[out.length - 1];
    if (last && last.voice === voice && last.who === l.who && last.text.length + l.text.length + 1 <= max) last.text += ` ${l.text}`;
    else out.push({ who: l.who, voice, text: l.text });
  }
  return out;
}
