"""
Delivery shaping for the local voice engine.

The neural model reads text in a fairly even way. Real speakers vary their pace, pause between
thoughts, slow down for questions and drama, and speed up when excited. This module turns text
into a list of small segments, each with its own speed and the silence that follows it, so the
result sounds less like a machine reading a page.

Pure Python (no numpy), so it is easy to test.
"""
import re
import zlib
from dataclasses import dataclass

# speed: base pace.  sentence/para: silence after a sentence / paragraph (seconds).
# comma: extra silence after a clause break.  q/excl/ell: pace multipliers for ? ! ...
# jitter: tiny deterministic pace variation per sentence, so no two sentences sound identical.
# pitch (semitones, applied by the engine): base = level for ordinary sentences, q/excl/ell/stmt = where the sentence END
# ends up (question rises, statement falls ...), var = deterministic per-sentence variation. gain = loudness multiplier.
PROFILES = {
    "natural":     dict(label="Natural",     speed=1.00, sentence=0.30, para=0.80, comma=0.00, q=0.97, excl=1.03, ell=0.92, jitter=0.030, base=0.0,  stmt=-0.7, qp=1.6, ep=0.8, ellp=-0.6, var=0.35, gain=1.00),
    "warm":        dict(label="Warm",        speed=0.95, sentence=0.38, para=0.90, comma=0.05, q=0.96, excl=1.02, ell=0.90, jitter=0.035, base=-0.3, stmt=-0.8, qp=1.2, ep=0.6, ellp=-0.8, var=0.30, gain=0.97),
    "cheerful":    dict(label="Cheerful",    speed=1.06, sentence=0.22, para=0.65, comma=0.00, q=1.02, excl=1.08, ell=0.95, jitter=0.040, base=0.6,  stmt=-0.2, qp=2.0, ep=1.2, ellp=-0.2, var=0.50, gain=1.05),
    "excited":     dict(label="Excited",     speed=1.12, sentence=0.18, para=0.55, comma=0.00, q=1.04, excl=1.10, ell=0.95, jitter=0.040, base=0.8,  stmt=0.2,  qp=2.2, ep=1.5, ellp=0.0,  var=0.60, gain=1.10),
    "dramatic":    dict(label="Dramatic",    speed=0.90, sentence=0.60, para=1.30, comma=0.10, q=0.94, excl=1.12, ell=0.82, jitter=0.050, base=-0.2, stmt=-1.0, qp=1.8, ep=1.4, ellp=-1.2, var=0.80, gain=1.05),
    "angry":       dict(label="Intense / angry", speed=1.08, sentence=0.20, para=0.60, comma=0.00, q=1.05, excl=1.12, ell=0.95, jitter=0.045, base=-0.4, stmt=-0.2, qp=1.2, ep=1.4, ellp=-0.4, var=0.60, gain=1.15),
    "calm":        dict(label="Calm",        speed=0.88, sentence=0.55, para=1.20, comma=0.08, q=0.96, excl=0.98, ell=0.88, jitter=0.020, base=-0.5, stmt=-0.9, qp=1.0, ep=0.3, ellp=-0.8, var=0.20, gain=0.93),
    "gentle":      dict(label="Gentle / soft", speed=0.90, sentence=0.50, para=1.10, comma=0.08, q=0.96, excl=0.96, ell=0.88, jitter=0.025, base=-0.4, stmt=-0.8, qp=0.9, ep=0.2, ellp=-0.8, var=0.25, gain=0.78),
    "serious":     dict(label="Serious",     speed=0.92, sentence=0.50, para=1.10, comma=0.06, q=0.95, excl=0.98, ell=0.85, jitter=0.020, base=-0.8, stmt=-1.0, qp=0.8, ep=0.2, ellp=-0.8, var=0.15, gain=1.00),
    "sad":         dict(label="Sad",         speed=0.84, sentence=0.60, para=1.30, comma=0.10, q=0.95, excl=0.95, ell=0.82, jitter=0.020, base=-1.2, stmt=-1.8, qp=0.6, ep=-0.2, ellp=-1.4, var=0.20, gain=0.88),
    "storyteller": dict(label="Storyteller", speed=0.96, sentence=0.42, para=1.10, comma=0.06, q=0.94, excl=1.08, ell=0.85, jitter=0.050, base=0.0,  stmt=-0.8, qp=1.8, ep=1.2, ellp=-0.8, var=0.70, gain=1.00),
}
DEFAULT = "natural"

# Tag names people also use (Fish Audio / ElevenLabs style) mapped to the delivery styles above.
ALIAS = {"whisper": "gentle", "whispering": "gentle", "soft": "gentle", "happy": "cheerful", "laughing": "cheerful", "joyful": "cheerful",
         "shouting": "angry", "shout": "angry", "furious": "angry", "intense": "angry", "sadly": "sad", "crying": "sad", "sorrowful": "sad",
         "thrilled": "excited", "energetic": "excited", "relaxed": "calm", "soothing": "calm", "story": "storyteller", "narrator": "storyteller",
         "emphasis": "dramatic", "suspense": "dramatic", "formal": "serious", "professional": "serious", "tender": "warm", "friendly": "warm"}
# Sounds a text-only voice cannot make: they become a short breath of silence instead of being read aloud.
BREATH = {"sigh": 0.5, "breath": 0.4, "inhale": 0.4, "exhale": 0.5, "laugh": 0.4, "chuckle": 0.3, "cough": 0.4, "gasp": 0.3, "clearthroat": 0.4}

MIN_SPEED, MAX_SPEED = 0.5, 2.0
TAG = re.compile(r"\[\s*(/?)\s*([a-zA-Z]+)(?:\s+([0-9]*\.?[0-9]+)\s*(?:s|sec|seconds?)?)?\s*\]")
SENT = re.compile(r"[^.!?…।。！？\n]+(?:[.!?…।。！？]+[\"'”’)\]]*|(?=\n)|$)")


@dataclass
class Segment:
    text: str
    speed: float      # multiplier on the user's speed setting
    pause: float      # seconds of silence after this segment
    pitch: float = 0.0   # semitones at the start of the sentence
    end: float = 0.0     # semitones at the end of the sentence (a question rises, a statement falls)
    gain: float = 1.0    # loudness multiplier
    kind: str = "sent"    # what follows: a sentence ("sent") or the end of a paragraph ("para")


def profile_ids():
    return list(PROFILES)


def profile_info():
    return [{"id": k, "label": v["label"]} for k, v in PROFILES.items()]


def _jitter(text, amount):
    h = zlib.crc32(text.encode("utf-8")) % 2001          # 0..2000, deterministic
    return 1.0 + amount * ((h / 1000.0) - 1.0)


def shape(text, emotion=DEFAULT):
    """Return a list of Segment for `text`.

    Inline controls (all optional):
        [pause]  [pause 1.5s]      silence
        [slow]...[/slow]  [fast]...[/fast]
        [calm]...[/calm]  (or any style name: excited, warm, serious, sad, storyteller, natural)
    """
    base = emotion if emotion in PROFILES else DEFAULT
    style_stack = [base]
    speed_mult = 1.0
    segments = []
    buf = []                                   # (text, style, mult) pieces of the current paragraph

    def flush_paragraph():
        if not buf:
            return
        # split each piece into sentences, keep its style
        sents = []
        for piece, style, mult in buf:
            for m in SENT.finditer(piece):
                s = m.group(0).strip()
                if s and re.search(r"\w", s):
                    sents.append((s, style, mult))
        for i, (s, style, mult) in enumerate(sents):
            p = PROFILES[style]
            sp = p["speed"] * mult * _jitter(s, p["jitter"])
            start_st = p["base"] + p["var"] * (_jitter(s[::-1], 1.0) - 1.0) * 1.2     # small, repeatable ups and downs
            end_st = p["base"] + p["stmt"]
            tail = s.rstrip("\"'”’)]").rstrip()
            if tail.endswith(("...", "…")):
                sp *= p["ell"]
                end_st = start_st + p["ellp"]
                pause = p["sentence"] * 1.6
            elif tail.endswith(("?", "？")):
                sp *= p["q"]
                end_st = start_st + p["qp"]
                pause = p["sentence"] * 1.1
            elif tail.endswith(("!", "！")):
                sp *= p["excl"]
                end_st = start_st + p["ep"]
                pause = p["sentence"]
            elif tail.endswith((",", ";", ":")):
                pause = p["comma"] + 0.12
            else:
                pause = p["sentence"]
            # long sentences are read a touch quicker, short punchy ones a touch slower
            n = len(s.split())
            if n > 28:
                sp *= 1.03
            elif n <= 4:
                sp *= 0.96
            n_words = len(s.split())
            if i != len(sents) - 1:
                # people do not pause the same length every time: shorter after short lines, longer after long ones, never identical
                pause *= 0.8 * _jitter(s + "|p", 0.32) * (0.85 if n_words <= 5 else 1.15 if n_words >= 20 else 1.0)
            if i == len(sents) - 1:
                pause = max(pause, p["para"])      # the end of a paragraph breathes longer
            if end_st == p["base"] + p["stmt"]:
                end_st = start_st + p["stmt"]
            segments.append(Segment(s, sp, pause, round(start_st, 2), round(end_st, 2), p["gain"], "para" if i == len(sents) - 1 else "sent"))
        buf.clear()

    pos = 0
    pending_para = False
    for m in TAG.finditer(text):
        chunk = text[pos:m.start()]
        pos = m.end()
        closing, name, num = m.group(1) == "/", m.group(2).lower(), m.group(3)
        name = ALIAS.get(name, name)
        if name in BREATH and not closing:
            if chunk:
                _add_text(chunk, buf, style_stack[-1], speed_mult, flush_paragraph)
            chunk = ""
            flush_paragraph()
            if segments:
                segments[-1].pause += BREATH[name]
            continue
        if chunk:
            _add_text(chunk, buf, style_stack[-1], speed_mult, flush_paragraph)
        if name == "pause" and not closing:
            flush_paragraph()
            secs = min(10.0, float(num)) if num else 0.6
            if segments:
                segments[-1].pause += secs
            else:
                segments.append(Segment("", 1.0, secs))
        elif name in ("slow", "fast"):
            flush_paragraph()
            speed_mult = 1.0 if closing else (0.85 if name == "slow" else 1.15)
        elif name in PROFILES:
            flush_paragraph()
            if closing:
                if len(style_stack) > 1:
                    style_stack.pop()
            else:
                style_stack.append(name)
        else:                                  # unknown tag: keep it as plain text
            _add_text(m.group(0), buf, style_stack[-1], speed_mult, flush_paragraph)
    if pos < len(text):
        _add_text(text[pos:], buf, style_stack[-1], speed_mult, flush_paragraph)
    flush_paragraph()
    return segments


def _add_text(chunk, buf, style, mult, flush_paragraph):
    """Add text to the current paragraph; a blank line / newline ends a paragraph."""
    parts = chunk.split("\n")
    for i, part in enumerate(parts):
        if part.strip():
            buf.append((part, style, mult))
        if i < len(parts) - 1:
            flush_paragraph()
