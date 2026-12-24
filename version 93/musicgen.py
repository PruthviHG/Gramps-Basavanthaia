"""Background music: read a script like a listener would, then build a bed that suits it.

Two parts, both local, no downloads, no samples:
  analyse_script()  - words, punctuation, pace and the story's shape -> mood (valence, energy, tension, warmth),
                      a musical plan (key, tempo, instruments, density) and plain-language reasons.
  render_bed()      - plays that plan with the synth parts of the HumanSong project (your own code, humansong.py).

The mood-to-music mapping follows well-known findings: slow tempo and low register calm, major keys and brighter
timbre feel positive, minor keys and sparse low drones feel sad or tense, steady tempo with few notes in the
speech range keeps narration easy to follow, and a rising energy arc supports a story that builds.
"""
import base64
import io
import json
import math
import random
import re
import wave

import numpy as np
from flask import Blueprint, Response, jsonify, request

import humansong as hs

SR = hs.SR

# ------------------------------------------------------------------ what words feel like
# (valence, energy, tension, warmth), each -1..1.  Matched on word starts, so "inspir" covers inspire/inspiring.
LEX = [
    ("joy", (.8, .6, -.3, .5), "happy joy joyful celebrat cheer fun laugh smile delight wonderful amazing great awesome excit thrill party win won victory success enjoy love"),
    ("calm", (.4, -.7, -.6, .5), "calm peace quiet gentle softly slow relax rest still silent breath soothing serene tranquil sleep dream cozy comfort"),
    ("warm", (.6, -.2, -.4, .9), "family mother father grand home friend memor remember childhood together heart kind thank grateful care hug warm story tradition village"),
    ("hope", (.7, .3, -.2, .6), "hope inspire inspiring dream believe future begin new chance possib courage brave rise grow strong dawn sunrise light motivat purpose goal vision"),
    ("awe", (.4, .2, .1, .1), "universe space galaxy star cosmos planet vast infinite ocean mountain ancient history civiliz discover mystery wonder nature earth world million billion"),
    ("sad", (-.8, -.5, .1, .4), "sad cry tears lost loss grief die death dead alone lonely miss goodbye sorrow pain hurt broken sorry regret funeral pass away gone"),
    ("fear", (-.6, .4, .9, -.3), "fear scary afraid terror horror dark shadow danger threat dead murder blood ghost haunt nightmare scream panic trap secret hidden disappear"),
    ("anger", (-.6, .8, .6, -.5), "anger angry rage war fight attack kill enemy battle crush destroy hate fury violence weapon crisis disaster collapse"),
    ("urgent", (-.1, .9, .6, -.3), "urgent hurry fast quick now immediately breaking alert warning emergency race deadline rush speed explode"),
    ("tech", (.2, .4, .1, -.4), "technology tech digital data software computer code system network machine robot algorithm internet app online artificial intelligence future innovation startup science research"),
    ("business", (.3, .3, 0, -.1), "business money market growth profit sales customer company brand price invest strategy income save budget cost revenue product"),
    ("learn", (.3, -.1, -.2, .2), "learn lesson tutorial step first next then simply easy guide tip how understand explain example let's today welcome"),
    ("humor", (.7, .5, -.4, .3), "funny joke silly lol prank crazy weird ridiculous hilarious comedy"),
    ("mystery", (-.1, -.1, .7, -.2), "mystery strange unknown unexplained secret curious clue puzzle investigat theory truth conspiracy lie"),
    ("epic", (.3, .8, .5, -.1), "epic legend hero king empire conquer glory power mighty greatest immense massive revolution"),
]
NEG = {"not", "no", "never", "without", "nothing", "n't", "cannot", "hardly", "nobody", "none"}
INTENS = {"very", "really", "extremely", "so", "incredibly", "absolutely", "truly", "deeply"}

MOOD_NAMES = {  # for the explanation text
    "calm": "calm and reflective", "warm": "warm and personal", "hope": "hopeful and uplifting", "awe": "wondering and spacious",
    "sad": "sad and tender", "tense": "tense and suspenseful", "driven": "energetic and driving", "bright": "bright and upbeat",
    "tech": "modern and focused", "neutral": "neutral and clear", "epic": "grand and cinematic",
}

STYLE_NOTES = {
    "pad": "slow evolving pads (stays out of the way of speech)",
    "warm": "soft plucked chords with a gentle bass",
    "uplift": "soft rhythm, bright chords and a build",
    "cinema": "wide cinematic pads, deep bass and a slow swell",
    "suspense": "low drone with a quiet heartbeat pulse",
    "tech": "soft pulsing arpeggio and a clean bass",
    "lofi": "relaxed lo-fi chords and a loose beat",
    "tender": "slow minor chords with a single quiet bass note",
}


def _tokens(s):
    return re.findall(r"[a-z']+", s.lower())


_LEX_INDEX = []
for _name, _vec, _words in LEX:
    _LEX_INDEX.append((_name, _vec, tuple(_words.split())))


def _score_sentence(sentence):
    toks = _tokens(sentence)
    acc = np.zeros(4)
    hits = {}
    for i, tk in enumerate(toks):
        for name, vec, stems in _LEX_INDEX:
            if any(tk.startswith(st) if len(st) > 3 else tk == st for st in stems):
                w = 1.0
                if any(t in NEG for t in toks[max(0, i - 3):i]):
                    v = np.array(vec, float)
                    v[0] *= -.7
                    v[1] *= .5
                    acc += v
                else:
                    if i and toks[i - 1] in INTENS:
                        w = 1.4
                    acc += np.array(vec, float) * w
                hits[name] = hits.get(name, 0) + 1
                break
    n = max(1, len(toks))
    s = acc / math.sqrt(n)            # long sentences should not drown short ones
    ex = sentence.count("!")
    if ex:
        s[1] += .25 * min(ex, 3)
        s[0] += .1
    if "?" in sentence:
        s[2] += .15
    caps = len(re.findall(r"\b[A-Z]{3,}\b", sentence))
    if caps:
        s[1] += .1 * min(caps, 3)
    return np.clip(s, -1.5, 1.5), hits


def _sentences(text):
    parts = re.split(r"(?<=[.!?…।])\s+|\n+", text.strip())
    return [p.strip() for p in parts if p and len(re.findall(r"\w", p)) >= 2]


def analyse_script(text, duration=None, voiced_ratio=None, loud_var=None, hint=None, style=None):
    """Return a plan dict. `text` may be empty (pace/voice only); `hint` forces a mood family; `style` forces an arrangement."""
    text = (text or "").strip()
    sents = _sentences(text) if text else []
    words = len(_tokens(text))
    wpm = None
    if duration and words >= 8 and duration > 3:
        wpm = round(words / (duration / 60.0))
    reasons = []
    hits_total = {}
    arc_raw = []
    for s in sents:
        v, hits = _score_sentence(s)
        arc_raw.append(v)
        for k, c in hits.items():
            hits_total[k] = hits_total.get(k, 0) + c
    if arc_raw:
        A = np.array(arc_raw)
        # smooth the story's shape over neighbouring sentences so one word cannot flip the music
        k = np.array([.25, .5, .25])
        pad = np.pad(A, ((1, 1), (0, 0)), mode="edge")
        S = np.stack([np.convolve(pad[:, j], k, "valid") for j in range(4)], 1)
        mean = A.mean(0)
    else:
        S = np.zeros((1, 4))
        mean = np.zeros(4)
    val, en, ten, warm = [float(x) for x in np.clip(mean * 1.4, -1, 1)]

    # pace / delivery adjust energy a little (they describe the voiceover, not only the words)
    if wpm:
        pace = (wpm - 150) / 60.0
        en += max(-.25, min(.25, pace * .2))
        reasons.append(f"Narration pace is about {wpm} words per minute"
                       + (": quick, so the music stays simple and steady" if wpm > 165 else ": slow and spacious, so the music can breathe" if wpm < 125 else ": a comfortable pace"))
    if voiced_ratio is not None:
        if voiced_ratio < .6:
            en -= .08
        elif voiced_ratio > .9:
            en += .05
    if loud_var is not None and loud_var > 7:
        en += .1
        ten += .05

    # theme: which word family dominated
    top = sorted(hits_total.items(), key=lambda kv: -kv[1])[:3]
    top_names = [k for k, _ in top]

    if hint and hint in ("calm", "warm", "hope", "awe", "sad", "tense", "driven", "bright", "tech", "epic", "neutral"):
        mood = hint
        reasons.insert(0, f"You chose a {MOOD_NAMES[mood]} mood, so the script reading was used only for the story's shape.")
    else:
        mood = _pick_mood(val, en, ten, warm, top_names)
    en = float(np.clip(en, -1, 1))
    # mood-defining anchors when forced by user
    anchors = {"calm": (.3, -.7, -.5), "warm": (.5, -.3, -.4), "hope": (.6, .25, -.2), "awe": (.3, .1, .1), "sad": (-.7, -.5, .1),
               "tense": (-.4, .3, .8), "driven": (.1, .8, .4), "bright": (.8, .55, -.3), "tech": (.2, .35, .1), "epic": (.3, .75, .45), "neutral": (0, 0, 0)}
    if hint in anchors:
        val, en, ten = anchors[hint]

    plan = _plan(mood, val, en, ten, warm, wpm)
    if style in STYLE_NOTES:
        plan["style"] = style
    plan["wpm"] = wpm
    plan["words"] = words

    # shape of the story -> energy per position (0..1)
    base_e = float(np.clip(.5 + .45 * en, .05, .95))
    if len(sents) >= 3:
        e_arc = np.clip(.5 + .45 * (S[:, 1] * 1.1 + .35 * S[:, 2]) + (base_e - .5) * .8, .05, 1.0)
        trend = float(np.polyfit(np.linspace(0, 1, len(e_arc)), e_arc, 1)[0])
    else:
        e_arc = np.full(max(1, len(sents)), base_e)
        trend = 0.0
    # gentle built-in shape when the script is flat: quiet start, lift in the middle, settle at the end
    if trend < .08 and len(sents) >= 3 or not sents:
        shape = lambda p: .75 + .25 * math.sin(math.pi * min(1, max(0, p)))
        e_arc = np.array([base_e * shape(i / max(1, len(e_arc) - 1)) for i in range(len(e_arc))]) if sents else np.array([base_e])
    arc = [round(float(x), 3) for x in e_arc]
    plan["arc"] = arc
    plan["mood"] = mood
    plan["mood_name"] = MOOD_NAMES[mood]
    plan["valence"], plan["energy"], plan["tension"], plan["warmth"] = [round(x, 2) for x in (val, en, ten, warm)]
    plan["themes"] = top_names

    # reasons, in plain language
    if text:
        reasons.insert(0, f"The script reads {MOOD_NAMES[mood]}" + (f" (themes: {', '.join(top_names)})." if top_names else "."))
    else:
        reasons.insert(0, "No script was given, so the mood comes from how the voiceover sounds and your choices.")
    mode_txt = {"major": "a major key (feels positive and open)", "minor": "a minor key (feels reflective or serious)",
                "dorian": "a dorian mode (soft and modern, neither happy nor sad)", "lydian": "a lydian mode (dreamy and wide)"}[plan["mode"]]
    reasons.append(f"{mode_txt}, {plan['bpm']} beats per minute: {'slow tempo lowers the listener’s arousal' if plan['bpm'] < 80 else 'a steady, moderate tempo supports attention' if plan['bpm'] < 105 else 'a livelier tempo raises energy without crowding the words'}.")
    reasons.append(f"Arrangement: {STYLE_NOTES[plan['style']]}.")
    reasons.append("No lead melody and a gentle dip around 1–4 kHz, the range where consonants carry meaning, so the words stay clear.")
    if len(arc) >= 3 and max(arc) - min(arc) > .2:
        i = int(np.argmax(arc))
        where = "near the end" if i > .66 * (len(arc) - 1) else "in the middle" if i > .33 * (len(arc) - 1) else "at the start"
        reasons.append(f"The story's energy peaks {where}, so the music builds there and eases off elsewhere.")
    plan["reasons"] = reasons
    return plan


def _pick_mood(val, en, ten, warm, themes):
    if ten > .35 and val < .1:
        return "tense"
    if val < -.3 or (themes[:1] == ["sad"] and val < -.1):
        return "sad"
    if en > .45 and ten > .2:
        return "epic" if "epic" in themes or "awe" in themes else "driven"
    if "tech" in themes[:2] and en > -.2 and val > -.2:
        return "tech"
    if "awe" in themes[:1]:
        return "awe"
    if val > .45 and en > .3:
        return "bright"
    if val > .25 and en > -.05:
        return "hope"
    if warm > .45 and val > .1:
        return "warm"
    if en < -.35:
        return "calm"
    if en > .35:
        return "driven"
    return "neutral" if abs(val) < .15 and abs(en) < .2 else ("warm" if val > 0 else "calm")


def _plan(mood, val, en, ten, warm, wpm):
    table = {  # mode, bpm, style
        "calm": ("major", 66, "pad"), "warm": ("major", 76, "warm"), "hope": ("major", 92, "uplift"), "awe": ("lydian", 70, "cinema"),
        "sad": ("minor", 66, "tender"), "tense": ("minor", 78, "suspense"), "driven": ("minor", 112, "tech"), "bright": ("major", 108, "uplift"),
        "tech": ("dorian", 104, "tech"), "epic": ("minor", 90, "cinema"), "neutral": ("dorian", 84, "lofi"),
    }
    mode, bpm, style = table[mood]
    bpm = int(round(bpm + 8 * max(-1, min(1, en))))
    if wpm and wpm > 175:
        bpm = min(bpm, 96)
    density = float(np.clip(.5 + .3 * en - (.25 if wpm and wpm > 165 else 0), .15, .9))
    bright = float(np.clip(.5 + .3 * val + .2 * warm - .2 * ten, .15, .95))
    return {"mode": mode, "bpm": bpm, "style": style, "density": round(density, 2), "brightness": round(bright, 2)}


# ------------------------------------------------------------------ playing the plan
SC = dict(hs.SCALES)
SC["lydian"] = [0, 2, 4, 6, 7, 9, 11]
PROG = dict(hs.PROGS)
PROG["lydian"] = [[0, 1, 4, 0], [0, 4, 1, 5], [0, 1, 0, 4]]


def tone_pad(f, dur, vel, bright, rng):
    n = int((dur + 1.6) * SR)
    t = np.arange(n, dtype=np.float32) / SR
    sig = np.zeros(n, np.float32)
    weights = (1.0, .45 * bright + .1, .22 * bright, .1 * bright)
    for det in (-rng.uniform(3, 7), rng.uniform(3, 7)):
        ff = f * 2 ** (det / 1200)
        ph = rng.uniform(0, 6.28)
        for k, a in enumerate(weights, 1):
            sig += a * np.sin(2 * np.pi * ff * k * t + ph * k).astype(np.float32)
    att = np.clip(t / .7, 0, 1)
    env = att * att * (3 - 2 * att) * np.where(t < dur, 1.0, np.exp(-(t - dur) / .55))
    return (sig / 3 * env * vel).astype(np.float32)


def _rev_blocks(x, wet=.28):
    """Reverb in 20-second blocks, so long music never needs one huge FFT."""
    L = int(1.5 * SR)
    t = np.arange(L) / SR
    g = np.random.default_rng(3)
    ir = g.standard_normal((2, L)) * np.exp(-t / .45)
    ir[:, :int(.015 * SR)] = 0
    ir = np.stack([np.convolve(c, np.ones(5) / 5, "same") for c in ir]).astype(np.float32)
    B = 20 * SR
    out = np.zeros_like(x)
    nfft = 1 << int(math.ceil(math.log2(B + L)))
    IR = [np.fft.rfft(ir[c], nfft) for c in range(2)]
    for s in range(0, x.shape[1], B):
        seg = x[:, s:s + B]
        for c in range(2):
            y = np.fft.irfft(np.fft.rfft(seg[c], nfft) * IR[c], nfft)[:len(seg[c]) + L]
            e = min(s + len(y), x.shape[1])
            out[c, s:e] += y[:e - s].astype(np.float32)
    return out * wet


def render_bed(plan, duration, seed=None):
    rng = random.Random(seed if seed is not None else random.randrange(1 << 30))
    duration = float(max(5.0, min(duration, 900.0)))
    mode, bpm, style = plan["mode"], plan["bpm"], plan["style"]
    bright, density = plan["brightness"], plan["density"]
    sc = SC[mode]
    tonic = 48 + rng.randrange(12) - (3 if style in ("cinema", "suspense") else 0)    # C3-ish, low enough to clear the voice
    spb = 60.0 / bpm
    bar = 4 * spb
    n_bars = int(math.ceil(duration / bar)) + 1
    N = int((n_bars * bar + 3) * SR)
    ptag = rng.choice(PROG[mode])
    prog2 = rng.choice(PROG[mode])
    arc = plan.get("arc") or [.5]

    def energy_at(b):
        p = b / max(1, n_bars - 1)
        x = p * (len(arc) - 1)
        i = int(x)
        j = min(i + 1, len(arc) - 1)
        return arc[i] + (arc[j] - arc[i]) * (x - i)

    def note(deg, base, octv=0):
        return base + sc[deg % 7] + 12 * (deg // 7) + 12 * octv

    pad, keys, bass, drum, shim = (np.zeros((2, N), np.float32) for _ in range(5))
    send = np.zeros((2, N), np.float32)
    padv = {"pad": .9, "warm": .55, "uplift": .6, "cinema": 1.0, "suspense": .8, "tech": .5, "lofi": .55, "tender": .8}[style]
    for b in range(n_bars):
        e = energy_at(b)
        t0 = b * bar
        prog = ptag if (b // 4) % 3 != 2 else prog2
        deg = prog[b % 4]
        sus = style in ("suspense", "cinema") and (b % 8 in (3, 7))
        triad = [deg, deg + (3 if sus else 2), deg + 4]
        if style in ("pad", "uplift", "warm") and e > .45:
            triad.append(deg + 8)                                      # add-9 colour when the story lifts
        # pad: long chord, one per bar (two bars when slow)
        if style in ("pad", "tender", "cinema", "suspense") and b % 2:
            pass
        else:
            span = bar * (2 if style in ("pad", "tender", "cinema", "suspense") else 1)
            for k, d in enumerate(triad):
                m = note(d, tonic + 12, 0) if k else note(d, tonic + 12, 0)
                sig = tone_pad(hs.hz(m), span - .2, padv * (.5 + .5 * e) * .35, bright, rng)
                hs.place(pad, sig, t0, -.3 + .2 * k)
                hs.place(send, sig * .5, t0, 0)
        # bass: roots on beat 1 (soft); more at higher energy
        if e > .22 or style in ("cinema", "suspense", "tender"):
            bm = note(deg, tonic - 12)
            while bm < 33:
                bm += 12
            hits = [(0, bar * .9)] if (e < .6 or style in ("suspense", "tender", "cinema")) else [(0, spb * 1.4), (2 * spb, spb * 1.4)]
            for off, du in hits:
                hs.place(bass, hs.tone_bass(hs.hz(bm), du, 70 * (.5 + .5 * e), rng) * .5, t0 + off, 0)
        # plucked layer, kept in a fairly low register
        if style in ("warm", "uplift", "tech", "lofi") and e > .18:
            notes = [note(d, tonic + 12) for d in triad[:3]]
            if style == "tech":
                steps = [(i * spb / 2, notes[(i * 2 + i // 3) % 3]) for i in range(8)]
                if density < .5:
                    steps = steps[::2]
            elif style == "lofi":
                steps = [(0, notes[0]), (spb * 1.5, notes[1]), (spb * 2.5, notes[2])]
            else:
                steps = [(i * spb, notes[i % 3]) for i in range(4)] if density > .45 else [(0, notes[0]), (2 * spb, notes[1])]
            for off, m in steps:
                off += rng.gauss(0, .006)
                sig = hs.tone_keys(hs.hz(m), spb * .8, 52 * (.45 + .55 * e) * (.8 if style == "tech" else 1), rng)
                hs.place(keys, sig, max(0, t0 + off), rng.uniform(-.3, .3))
                hs.place(send, sig * .6, max(0, t0 + off), 0)
        # distant shimmer for wonder / hope: sparse high notes, far from the voice's range, mostly reverb
        if style in ("cinema", "uplift", "pad") and rng.random() < .35 * density + .1:
            m = note(rng.choice([2, 4, 6, 7, 9]), tonic + 24)
            sig = tone_pad(hs.hz(m), spb * 2, .12, bright, rng)
            hs.place(shim, sig, t0 + rng.choice([0, spb, 2 * spb]), rng.uniform(-.7, .7))
            hs.place(send, sig, t0, 0)
        # soft rhythm
        if style == "suspense":
            for off in (0, spb * .5 if e > .5 else None):
                if off is None:
                    continue
                hs.place(drum, hs.drum(36, 60 * (.5 + .5 * e), rng) * .8, t0 + off, 0)
                hs.place(drum, hs.drum(36, 45 * (.5 + .5 * e), rng) * .6, t0 + off + spb * .35, 0)
        elif style in ("uplift", "tech", "lofi") and e > .5 and density > .35:
            for beat in range(4):
                if beat in (0, 2) or (style == "lofi" and beat == 3 and rng.random() < .4):
                    hs.place(drum, hs.drum(36, 58, rng) * .7, t0 + beat * spb, 0)
                hs.place(drum, hs.drum(42, 32 + 12 * (beat % 2 == 0), rng) * .6, t0 + beat * spb + (spb * .5 if style == "lofi" else 0), .25)
            if e > .65:
                hs.place(drum, hs.drum(38, 40, rng) * .6, t0 + spb, 0)
                hs.place(drum, hs.drum(38, 44, rng) * .6, t0 + 3 * spb, 0)
    wet = _rev_blocks(send)
    mix = pad * 1.0 + keys * .8 + bass * .9 + drum * .6 + shim * .6 + wet
    # one smooth overall loudness arc so a "build" is also felt as level, not only as extra notes
    env = np.interp(np.arange(N) / SR, np.arange(n_bars) * bar, [.8 + .25 * energy_at(b) for b in range(n_bars)]).astype(np.float32)
    mix *= env
    rms = float(np.sqrt(np.mean(mix.astype(np.float64) ** 2))) + 1e-9
    mix = np.tanh(mix * (.12 / rms)) * .9                             # about -18 dBFS RMS, soft limiter
    mix = _speech_pocket(mix)
    keep = int(duration * SR)
    mix = mix[:, :keep]
    fi, fo = int(.5 * SR), int(min(3.0, duration / 4) * SR)
    mix[:, :fi] *= np.linspace(0, 1, fi, dtype=np.float32)
    mix[:, -fo:] *= np.linspace(1, 0, fo, dtype=np.float32)
    return mix.astype(np.float32)


def _speech_pocket(x):
    """Gentle -4 dB dip around 1-4 kHz and a high-pass at 60 Hz, applied with FFT in blocks."""
    n = x.shape[1]
    B = 1 << 20
    out = np.zeros_like(x)
    f = np.fft.rfftfreq(B, 1 / SR)
    g = np.ones_like(f)
    dip = np.exp(-((np.log2(np.maximum(f, 1) / 2200.0)) / .9) ** 2)
    g *= 10 ** (-4.0 * dip / 20)
    g *= np.clip(f / 60.0, 0, 1) ** 2
    for s in range(0, n, B):
        seg = x[:, s:s + B]
        m = seg.shape[1]
        for c in range(2):
            buf = np.zeros(B, np.float32)
            buf[:m] = seg[c]
            out[c, s:s + m] = np.fft.irfft(np.fft.rfft(buf) * g, B)[:m]
    return out


def to_wav_bytes(x):
    pcm = (np.clip(x, -1, 1) * 32767).astype("<i2").T.copy()
    bio = io.BytesIO()
    with wave.open(bio, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())
    return bio.getvalue()


# ------------------------------------------------------------------ web routes
bp = Blueprint("music", __name__)


def _args(j):
    return dict(text=str(j.get("text") or "")[:60000],
                duration=float(j["duration"]) if j.get("duration") else None,
                voiced_ratio=float(j["voiced_ratio"]) if j.get("voiced_ratio") is not None else None,
                loud_var=float(j["loud_var"]) if j.get("loud_var") is not None else None,
                hint=(j.get("mood") or None), style=(j.get("style") or None))


@bp.post("/music/analyse")
def analyse_route():
    j = request.get_json(silent=True) or {}
    try:
        return jsonify(analyse_script(**_args(j)))
    except Exception as e:                                   # never let a odd script take the page down
        return jsonify({"error": f"Could not read the script: {e}"}), 400


@bp.post("/music/generate")
def generate_route():
    j = request.get_json(silent=True) or {}
    try:
        dur = float(j.get("length") or j.get("duration") or 60)
        plan = analyse_script(**_args(j))
        seed = j.get("seed")
        wav = to_wav_bytes(render_bed(plan, dur, int(seed) if seed is not None else None))
    except Exception as e:
        return jsonify({"error": f"Could not make the music: {e}"}), 500
    small = dict(plan)
    a = small.get("arc") or []
    if len(a) > 48:
        small["arc"] = [a[int(i * (len(a) - 1) / 47)] for i in range(48)]
    info = base64.b64encode(json.dumps(small).encode()).decode()
    return Response(wav, mimetype="audio/wav", headers={"X-Music-Info": info, "Cache-Control": "no-store"})
