#!/usr/bin/env python3
"""
HumanSong core: a prompt/lyrics -> complete song engine.

Everything is generated from scratch with numpy math (oscillators, formant
"voice", drum synthesis, reverb). No samples, no pretrained models, no code
copied from third parties, so the output has no third-party audio in it.

Usage:
    python humansong.py "sad rainy night lofi"
    python humansong.py "summer road trip pop" --lyrics my_lyrics.txt --seed 7
    python humansong.py "chill study beats" --human 0      # rigid, for A/B comparison

Lyrics file format (optional):
    [Verse]
    line one
    line two
    [Chorus]
    ...
Outputs (in --out): song.wav, song.mid, lyrics.txt, song.json
"""
import argparse, json, math, os, random, re, struct, sys, wave
import numpy as np

SR = 44100

# ----------------------------------------------------------------- theory --
SCALES = {"major": [0, 2, 4, 5, 7, 9, 11],
          "minor": [0, 2, 3, 5, 7, 8, 10],
          "dorian": [0, 2, 3, 5, 7, 9, 10]}
PROGS = {"major": [[0, 4, 5, 3], [0, 5, 3, 4], [0, 3, 5, 4], [0, 3, 4, 3]],
         "minor": [[0, 5, 2, 6], [0, 3, 6, 4], [0, 6, 5, 4], [0, 3, 0, 4]],
         "dorian": [[0, 3, 6, 3], [0, 6, 3, 4], [0, 1, 3, 0], [0, 3, 0, 6]]}

MOODS = [(("sad", "rain", "lonely", "cry", "miss", "heartbreak", "melanc", "blue", "goodbye"), ("minor", 74, "sad")),
         (("dark", "storm", "shadow", "night"), ("minor", 96, "dark")),
         (("chill", "lofi", "lo-fi", "calm", "relax", "study", "coffee"), ("dorian", 82, "chill")),
         (("energetic", "rock", "run", "fight", "power", "fire"), ("major", 132, "energetic")),
         (("happy", "summer", "sun", "dance", "party", "joy", "love", "road"), ("major", 116, "happy"))]
GENRES = [(("lofi", "lo-fi", "chill", "study"), "lofi"),
          (("rock", "punk", "grunge"), "rock"),
          (("acoustic", "folk", "campfire"), "acoustic"),
          (("ambient", "cinematic", "dream"), "ambient")]

STYLES = {
    "lofi": dict(swing=.16, jitter=14, drums="lofi", comp=[(0, 1.5), (2.5, 1.5)], bass=[(0, 1.5), (2.5, 1.2)]),
    "pop": dict(swing=.03, jitter=9, drums="pop", comp=[(0, 1), (1.5, .5), (2, 1), (3.5, .5)],
                bass=[(0, .9), (1.5, .4), (2, .9), (3.5, .4)]),
    "rock": dict(swing=0, jitter=8, drums="rock", comp=[(0, .9), (1, .9), (2, .9), (3, .9)],
                 bass=[(i * .5, .45) for i in range(8)]),
    "acoustic": dict(swing=.05, jitter=15, drums=None, comp=[(0, 1), (1, 1), (2, 1), (3, 1)],
                     bass=[(0, 1.8), (2, 1.8)]),
    "ambient": dict(swing=0, jitter=18, drums=None, comp=[(0, 4)], bass=[(0, 4)]),
}
# 16th-step drum patterns: (kick, snare, hat)
DRUMS = {"lofi": ([0, 7, 10], [4, 12], [0, 2, 4, 6, 8, 10, 12, 14]),
         "pop": ([0, 8, 10], [4, 12], [0, 2, 4, 6, 8, 10, 12, 14]),
         "rock": ([0, 6, 8, 10], [4, 12], [0, 2, 4, 6, 8, 10, 12, 14])}

VOW = {'a': (800, 1150, 2900), 'e': (530, 1840, 2480), 'i': (300, 2200, 3000),
       'o': (570, 840, 2410), 'u': (320, 800, 2200)}

STOP = set("a an the and or of to in on for with my your our is are was be it this that at by from as i you we me "
           "song about make create write music piano guitar drums bass synth beat beats vibe style".split())


def analyse(prompt):
    p = prompt.lower()
    mode, bpm, mood = "major", 104, "neutral"
    for words, cfg in MOODS:
        if any(w in p for w in words):
            mode, bpm, mood = cfg
            break
    style = "pop"
    for words, s in GENRES:
        if any(w in p for w in words):
            style = s
            break
    if style == "lofi" and mood in ("neutral", "happy"):
        mode, bpm, mood = "dorian", 82, "chill"
    if style == "ambient":
        bpm = min(bpm, 70)
    m = re.search(r"(\d{2,3})\s*bpm", p)
    if m:
        bpm = max(50, min(190, int(m.group(1))))
    return mode, bpm, mood, style


# ----------------------------------------------------------------- lyrics --
IMG = {"sad": ["the rain on the window", "an empty street", "fading light", "a quiet room", "your last goodbye", "cold coffee"],
       "dark": ["the shadows", "a flickering streetlight", "midnight air", "the storm", "broken glass"],
       "chill": ["warm coffee", "the morning light", "a slow record", "open windows", "soft sunlight"],
       "energetic": ["the open road", "a burning sky", "the city lights", "every heartbeat", "the thunder"],
       "happy": ["the summer sun", "your laughter", "golden light", "the open road", "a thousand colors"],
       "neutral": ["the evening light", "an open door", "our old song", "a distant sky", "the way you smile"]}
DEFAULT_THEME = {"sad": ["rain", "silence", "memory"], "dark": ["night", "shadow", "storm"],
                 "chill": ["morning", "coffee", "daydream"], "energetic": ["fire", "thunder", "highway"],
                 "happy": ["sunshine", "summer", "music"], "neutral": ["tonight", "dream", "light"]}
VERBS = {"sad": ["fade", "fall", "let go", "break"], "dark": ["hide", "run", "fall", "burn"],
         "chill": ["breathe", "drift", "stay", "float"], "energetic": ["run", "fight", "rise", "burn"],
         "happy": ["dance", "shine", "stay", "fly"], "neutral": ["stay", "rise", "fly", "dream"]}
VERSE_T = ["I was walking through the {t}", "Holding on to {i}", "Every little {t2} reminds me",
           "Of {i2} and the way you were", "Counting {i} one by one", "Nobody knows the {t} like I do",
           "Something in the {t} is calling", "I can still see {i}", "Underneath {i} we wait",
           "Tell me where the {t} goes", "Trying not to think of {i2}", "Softly now the {t2} is falling"]
CHORUS_T = ["Oh {t}, carry me home", "We were never meant to {a}", "Sing it out like it's the last {t2}",
            "Hold on, hold on to {i}", "And I will remember {i}", "Let the {t} take us higher",
            "Don't you let it {a} away", "This is where the {t} begins"]


def gen_lyrics(prompt, mood, rng):
    kw = {w for words, _ in MOODS + GENRES for w in words}
    toks = [w for w in re.findall(r"[a-zA-Z]{3,}", prompt.lower())
            if w not in STOP and w not in kw and not w.endswith(("y", "ing", "ly", "ful", "ous"))]
    theme = (toks + DEFAULT_THEME[mood])[:3]
    imgs = IMG[mood]

    def fill(tpl):
        return tpl.format(t=rng.choice(theme), t2=rng.choice(theme), i=rng.choice(imgs),
                          i2=rng.choice(imgs), a=rng.choice(VERBS[mood]))
    hook = fill(rng.choice(CHORUS_T))
    chorus = [hook, fill(rng.choice(CHORUS_T)), hook, fill(rng.choice(CHORUS_T))]
    v1 = [fill(t) for t in rng.sample(VERSE_T, 4)]
    v2 = [fill(t) for t in rng.sample(VERSE_T, 4)]
    return [("Verse 1", "verse", v1), ("Chorus", "chorus", chorus), ("Verse 2", "verse", v2), ("Chorus", "chorus", chorus)]


def parse_lyrics(text):
    blocks, name, cur = [], None, []

    def flush():
        nonlocal name, cur
        if cur:
            blocks.append((name, cur))
        name, cur = None, []
    for raw in text.splitlines():
        line = raw.strip()
        m = re.fullmatch(r"\[(.+)\]", line)
        if m:
            flush()
            name = m.group(1)
        elif not line:
            if cur:
                flush()
        else:
            cur.append(line)
    flush()
    secs = []
    for i, (n, lines) in enumerate(blocks):
        if n:
            low = n.lower()
            kind = "chorus" if ("chorus" in low or "hook" in low) else ("bridge" if "bridge" in low else "verse")
        else:
            kind = "verse" if i % 2 == 0 else "chorus"
            n = "Verse" if kind == "verse" else "Chorus"
        secs.append((n, kind, lines))
    if 0 < len(secs) <= 2:
        secs = secs + secs
    return secs


SYL = re.compile(r"[^aeiouy]*[aeiouy]+(?:[^aeiouy]*$|[^aeiouy](?=[^aeiouy]))?")


def syllables(line):
    out = []
    for w in re.findall(r"[A-Za-z']+", line):
        s = SYL.findall(w.lower()) or [w.lower()]
        if len(s) > 1 and re.fullmatch(r"[^aeiouy]+e", s[-1]):
            last = s.pop()
            s[-1] += last
        out += s
    return out


# --------------------------------------------------------------- composer --
def pick_slots(n, rng):
    n = min(n, 14)
    w = {i: (4 if i % 4 == 0 else 2.5 if i % 2 == 0 else 1) for i in range(14)}
    chosen = []
    for _ in range(n):
        k = rng.choices(list(w), weights=list(w.values()))[0]
        chosen.append(k)
        del w[k]
    return sorted(chosen)


def build(prompt, secs, rng, mode, bpm, style):
    sc = SCALES[mode]
    pc = rng.randrange(12)
    tonic = 55 + ((pc - 55) % 12)            # vocal tonic, G3..F#4
    kbase, bbase = tonic - 12, tonic - 24

    def dn(base, d):
        return base + sc[d % 7] + 12 * (d // 7)

    def snap(d, cd):
        tg = {(cd + k) % 7 for k in (0, 2, 4)}
        for off in (0, -1, 1, -2, 2):
            if (d + off) % 7 in tg:
                return d + off
        return d
    st = STYLES[style]
    pv, pc2 = rng.sample(PROGS[mode], 2)
    ev = {"vocal": [], "harm": [], "keys": [], "bass": [], "drums": []}
    cache, beat = {}, 0.0
    layout = []
    for name, kind, lines in secs:
        nb = 4 if kind in ("intro", "outro") else 2 * len(lines)
        energy = {"intro": 0, "outro": 0, "verse": 1, "bridge": 1, "chorus": 2}[kind]
        prog = pc2 if kind == "chorus" else pv
        beat0 = beat
        layout.append((name, kind, beat0, nb))
        degs = [prog[b % 4] for b in range(nb)]
        for b, d in enumerate(degs):
            bb = beat0 + 4 * b
            notes = [dn(kbase, d), dn(kbase, d + 2), dn(kbase, d + 4)]
            for off, dur in st["comp"]:
                for i, m in enumerate(notes):
                    ev["keys"].append((bb + off, dur, m, 62 + (8 if off == 0 else 0) - 8 * (energy == 0) * 0, i))
            if energy >= 1:
                bm = dn(bbase, d)
                while bm < 36:
                    bm += 12
                for off, dur in st["bass"]:
                    ev["bass"].append((bb + off, dur, bm, 84 if off == 0 else 70, 0))
            if energy >= 1 and st["drums"]:
                k, s, h = DRUMS[st["drums"]]
                if energy == 1:
                    k, s, h = k[:2], s[1:], [x for x in h if x % 4 == 0]
                for x in k:
                    ev["drums"].append((bb + x / 4, 0.2, 36, 100 if x == 0 else 85, 0))
                for x in s:
                    ev["drums"].append((bb + x / 4, 0.2, 38, 98, 0))
                for x in h:
                    ev["drums"].append((bb + x / 4, 0.1, 42, 70 if x % 4 == 0 else 50, 0))
                if st["drums"] == "lofi":
                    for x in (3, 11, 15):
                        if rng.random() < .35:
                            ev["drums"].append((bb + x / 4, 0.1, 38, 34, 0))
        for li, line in enumerate(lines):
            syl = syllables(line)
            if len(syl) > 14:
                print(f"  note: line truncated to 14 syllables: '{line}'", file=sys.stderr)
                syl = syl[:14]
            if not syl:
                continue
            n = len(syl)
            lb = beat0 + li * 8
            key = (kind, li)
            if key in cache and len(cache[key][0]) == n:
                slots, raw = cache[key]
            else:
                slots = pick_slots(n, rng)
                d, raw = rng.choice([2, 3, 4]), []
                for _ in range(n):
                    d = max(-1, min(7, d + rng.choice([-2, -1, -1, 0, 1, 1, 2])))
                    raw.append(d)
                cache[key] = (slots, raw)
            for i, (sl, s) in enumerate(zip(slots, syl)):
                nb_ = lb + sl * .5
                cd = degs[min(int((nb_ - beat0) // 4), nb - 1)]
                d = snap(raw[i], cd) if nb_ % 1 == 0 else raw[i]
                if i == n - 1 and li == len(lines) - 1:
                    d = (0 if d < 4 else 7) if kind == "chorus" else snap(d, cd)
                nxt = lb + (slots[i + 1] * .5 if i + 1 < n else 7.0)
                dur = min(2.5, nxt - nb_) * (0.93 if i + 1 < n else 1.0)
                vel = 92 if nb_ % 1 == 0 else 80
                ev["vocal"].append((nb_, max(dur, .3), dn(tonic, d), vel, s))
                if kind == "chorus":
                    ev["harm"].append((nb_, max(dur, .3), dn(tonic, d + 2), vel - 22, s))
        beat += 4 * nb
    return ev, beat, layout, tonic, pc


# -------------------------------------------------------------- synthesis --
def hz(m):
    return 440.0 * 2 ** ((m - 69) / 12)


def voice(f0, dur, vel, syl, rng, h):
    n = int((dur + .3) * SR)
    t = np.arange(n) / SR
    cents = -70 * h * np.exp(-t / .05)                                     # scoop up into the note
    cents += 22 * h * np.clip((t - .18) / .3, 0, 1) * (.7 + .6 * rng.random()) * \
        np.sin(2 * np.pi * (5.3 + rng.uniform(-.5, .5)) * t + rng.uniform(0, 6.28))   # delayed vibrato
    cents += h * np.interp(t, np.linspace(0, t[-1], 4), [rng.gauss(0, 7) for _ in range(4)])  # pitch drift
    f = f0 * 2 ** (cents / 1200)
    ph = 2 * np.pi * np.cumsum(f) / SR
    m = re.search(r"[aeiouy]", syl)
    vow = m.group(0) if m else 'a'
    vow = 'i' if vow == 'y' else vow
    F = [x * rng.uniform(.97, 1.03) for x in VOW[vow]]
    H = max(4, min(30, int(6000 / f0)))
    ks = np.arange(1, H + 1)
    fh = ks * f0
    env_f = sum(w * np.exp(-((fh - Fi) / (.12 * Fi + 60)) ** 2) for w, Fi in zip((1, .6, .3), F)) + .04
    amp = env_f / ks ** 1.1
    sig = np.zeros(n)
    for k, a in zip(ks, amp):
        sig += a * np.sin(k * ph)
    sig /= amp.sum()
    env = np.clip(t / .03, 0, 1) * np.where(t < dur, 1.0, np.exp(-(t - dur) / .07))
    env *= 1 + .05 * h * np.sin(2 * np.pi * rng.uniform(3, 6) * t)
    noise = np.random.default_rng(rng.randrange(1 << 30)).standard_normal(n)
    sig = sig * env + .03 * noise * env                                     # breath
    c = re.match(r"[^aeiouy]+", syl)
    if c:
        hiss = c.group(0)[0] in "sfhtkpcz"
        burst = np.diff(noise, prepend=0) * np.exp(-t / .02) * (.18 if hiss else .05)
        sig += burst
    return (sig * vel / 127 * .55).astype(np.float32)


def tone_keys(f, dur, vel, rng):
    n = int((dur + .7) * SR)
    t = np.arange(n) / SR
    sig = np.zeros(n)
    for det in (-rng.uniform(2, 6), rng.uniform(2, 6)):
        ff = f * 2 ** (det / 1200)
        for k, a in enumerate((1, .5, .3, .14, .07), 1):
            sig += a * np.sin(2 * np.pi * ff * k * t) * np.exp(-t * (k - 1) * 1.2)
    env = np.clip(t / .012, 0, 1) * np.exp(-t / (1.1 if dur > 1 else .7)) * np.where(t < dur, 1, np.exp(-(t - dur) / .25))
    return (sig / 2 * env * vel / 127 * .5).astype(np.float32)


def tone_bass(f, dur, vel, rng):
    n = int((dur + .2) * SR)
    t = np.arange(n) / SR
    sig = np.sin(2 * np.pi * f * t) + .35 * np.sin(4 * np.pi * f * t) + .12 * np.sin(6 * np.pi * f * t)
    env = np.clip(t / .006, 0, 1) * np.exp(-t / .6) * np.where(t < dur, 1, np.exp(-(t - dur) / .06))
    return (np.tanh(sig * 1.3 * env) * vel / 127 * .6).astype(np.float32)


def drum(kind, vel, rng):
    r = np.random.default_rng(rng.randrange(1 << 30))
    if kind == 36:
        t = np.arange(int(.35 * SR)) / SR
        fr = 45 + 80 * np.exp(-t / .03)
        s = np.sin(2 * np.pi * np.cumsum(fr) / SR) * np.exp(-t / .13)
    elif kind == 38:
        t = np.arange(int(.28 * SR)) / SR
        s = r.standard_normal(len(t)) * np.exp(-t / .08) * .7 + np.sin(2 * np.pi * 185 * t) * np.exp(-t / .05) * .5
    else:
        t = np.arange(int(.1 * SR)) / SR
        nz = np.diff(np.diff(r.standard_normal(len(t) + 2)))
        s = nz * np.exp(-t / .022) * .35
    return (s * vel / 127 * .8).astype(np.float32)


def place(bus, sig, t0, pan):
    i = int(t0 * SR)
    j = min(i + len(sig), bus.shape[1])
    if i >= j:
        return
    l, r = math.cos((pan + 1) * math.pi / 4), math.sin((pan + 1) * math.pi / 4)
    bus[0, i:j] += sig[:j - i] * l
    bus[1, i:j] += sig[:j - i] * r


def reverb(x):
    L = int(1.6 * SR)
    t = np.arange(L) / SR
    g = np.random.default_rng(1)
    ir = g.standard_normal((2, L)) * np.exp(-t / .38)
    ir[:, :int(.012 * SR)] = 0
    ir = np.stack([np.convolve(c, np.ones(4) / 4, "same") for c in ir])
    n = 1 << int(np.ceil(np.log2(x.shape[1] + L)))
    return np.stack([np.fft.irfft(np.fft.rfft(x[c], n) * np.fft.rfft(ir[c], n), n)[:x.shape[1]] for c in range(2)]).astype(np.float32)


def render(ev, total_beats, bpm, style, human, rng):
    spb = 60.0 / bpm
    st = STYLES[style]

    def b2s(b):                       # tempo drifts slightly, like a real player
        return spb * (b + .15 * human * math.sin(2 * math.pi * b / 48))

    def T(b, sd, bias=0.0):
        if abs(b % 1 - .5) < 1e-6:
            b += st["swing"] * .5 * human
        return max(0.0, b2s(b) + bias * human + rng.gauss(0, sd * st["jitter"] / 9 / 1000 * human))
    N = int((b2s(total_beats) + 4) * SR)
    bus = {k: np.zeros((2, N), np.float32) for k in ("vocal", "harm", "keys", "bass", "drums")}
    send = np.zeros((2, N), np.float32)
    line_off = {}
    for b, d, m, v, s in ev["vocal"]:
        lo = line_off.setdefault(int(b // 8), rng.gauss(0, .018 * human))
        t0 = T(b, 14, .012) + lo
        sig = voice(hz(m), d * spb, v * (1 + rng.gauss(0, .07 * human)), s, rng, human)
        place(bus["vocal"], sig, t0, rng.uniform(-.05, .05))
        place(send, sig * .5, t0, 0)
    for b, d, m, v, s in ev["harm"]:
        lo = line_off.setdefault(int(b // 8), 0)
        t0 = T(b, 16, .02) + lo
        sig = voice(hz(m) * 2 ** (rng.uniform(-8, 8) / 1200), d * spb, v, s, rng, human)
        place(bus["harm"], sig, t0, rng.choice([-.5, .5]))
        place(send, sig * .5, t0, 0)
    for b, d, m, v, i in ev["keys"]:
        t0 = T(b, 10) + i * .011 * human
        sig = tone_keys(hz(m), d * spb, v * (1 + rng.gauss(0, .08 * human)), rng)
        place(bus["keys"], sig, t0, -.25 + .25 * i)
        place(send, sig * .5, t0, 0)
    for b, d, m, v, _ in ev["bass"]:
        place(bus["bass"], tone_bass(hz(m), d * spb, v * (1 + rng.gauss(0, .06 * human)), rng), T(b, 8), 0)
    for b, d, m, v, _ in ev["drums"]:
        sig = drum(m, v * (1 + rng.gauss(0, .08 * human)), rng)
        place(bus["drums"], sig, T(b, 6), {36: 0, 38: .05, 42: .3}[m])
        if m == 38:
            place(send, sig * .3, T(b, 0), 0)
    wet = reverb(send)
    gains = dict(vocal=1.0, harm=.45, keys=.7, bass=.8, drums=.85)
    mix = sum(bus[k] * g for k, g in gains.items()) + wet * .3
    rms = float(np.sqrt(np.mean(mix.astype(np.float64) ** 2))) + 1e-9
    mix = np.tanh(mix * (0.16 / rms))          # gain-stage to a sane level, then gentle tape-style soft limit
    fade = int(1.5 * SR)
    mix[:, -fade:] *= np.linspace(1, 0, fade)
    return (mix * (.9 / max(np.abs(mix).max(), 1e-9))).astype(np.float32)


def write_wav(path, x):
    pcm = (np.clip(x, -1, 1) * 32767).astype("<i2").T.copy()
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


# ------------------------------------------------------------------- midi --
def vlq(n):
    out = [n & 0x7F]
    n >>= 7
    while n:
        out.append((n & 0x7F) | 0x80)
        n >>= 7
    return bytes(reversed(out))


def mtrk(evts):
    evts.sort(key=lambda e: (e[0], e[1]))
    data, last = b"", 0
    for tick, _, b in evts:
        data += vlq(tick - last) + b
        last = tick
    data += vlq(0) + b"\xFF\x2F\x00"
    return b"MTrk" + struct.pack(">I", len(data)) + data


def write_midi(path, bpm, ev):
    ppq = 480
    chunks = [mtrk([(0, 0, b"\xFF\x51\x03" + int(60_000_000 / bpm).to_bytes(3, "big"))])]
    spec = {"vocal": (0, 54), "harm": (1, 54), "keys": (2, 4), "bass": (3, 33), "drums": (9, 0)}
    for name, (ch, prog) in spec.items():
        e = [(0, 0, b"\xFF\x03" + bytes([len(name)]) + name.encode())]
        if ch != 9:
            e.append((0, 1, bytes([0xC0 | ch, prog])))
        for b, d, m, v, _ in ev[name]:
            on = int(round(b * ppq))
            e.append((on, 3, bytes([0x90 | ch, int(m), max(1, min(127, int(v)))])))
            e.append((on + max(1, int(d * ppq)), 2, bytes([0x80 | ch, int(m), 0])))
        chunks.append(mtrk(e))
    with open(path, "wb") as f:
        f.write(b"MThd" + struct.pack(">IHHH", 6, 1, len(chunks), ppq) + b"".join(chunks))


# ------------------------------------------------------------------- main --
def make_song(prompt, lyrics_text=None, seed=None, bpm=None, human=1.0, out="song_out"):
    seed = seed if seed is not None else random.Random(prompt).randrange(1 << 30)
    rng = random.Random(seed)
    mode, bpm0, mood, style = analyse(prompt)
    bpm = bpm or bpm0
    secs = parse_lyrics(lyrics_text) if lyrics_text and lyrics_text.strip() else gen_lyrics(prompt, mood, rng)
    arr = [("Intro", "intro", [])] + secs + [("Outro", "outro", [])]
    ev, total, layout, tonic, pc = build(prompt, arr, rng, mode, bpm, style)
    audio = render(ev, total, bpm, style, human, rng)
    os.makedirs(out, exist_ok=True)
    write_wav(os.path.join(out, "song.wav"), audio)
    write_midi(os.path.join(out, "song.mid"), bpm, ev)
    names = "C C# D D# E F F# G G# A A# B".split()
    with open(os.path.join(out, "lyrics.txt"), "w") as f:
        for name, kind, lines in secs:
            f.write(f"[{name}]\n" + "\n".join(lines) + "\n\n")
    meta = dict(prompt=prompt, seed=seed, bpm=bpm, key=f"{names[tonic % 12]} {mode}", mood=mood, style=style,
                humanization=human, duration_sec=round(audio.shape[1] / SR, 1),
                provenance="All audio and MIDI synthesized procedurally from math. No samples, no pretrained models, "
                           "no third-party audio. Lyrics are generated from templates or supplied by you.")
    json.dump(meta, open(os.path.join(out, "song.json"), "w"), indent=2)
    return meta, audio


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description="HumanSong: prompt/lyrics -> humanized song")
    ap.add_argument("prompt")
    ap.add_argument("--lyrics", help="path to a lyrics text file")
    ap.add_argument("--seed", type=int)
    ap.add_argument("--bpm", type=int)
    ap.add_argument("--human", type=float, default=1.0, help="humanization 0 (rigid) to 1 (full), default 1")
    ap.add_argument("--out", default="song_out")
    a = ap.parse_args()
    txt = open(a.lyrics).read() if a.lyrics else None
    meta, audio = make_song(a.prompt, txt, a.seed, a.bpm, max(0.0, min(1.5, a.human)), a.out)
    print(json.dumps(meta, indent=2))
