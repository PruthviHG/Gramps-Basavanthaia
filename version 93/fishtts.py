"""Fish Audio S3 Pro studio voices with natural Auto-Tagging and audio cleanup.
The API key is read from fish_key.txt (or FISH_API_KEY) on this computer and is only ever sent to api.fish.audio."""
import io
import json
import os
import random
import re
import threading
import time
import wave
from pathlib import Path

import numpy as np
from concurrent.futures import ThreadPoolExecutor

import requests

import prosody
import speechprep

_SESSION = requests.Session()
_SESSION.mount("https://", requests.adapters.HTTPAdapter(pool_connections=4, pool_maxsize=8))

BASE = Path(__file__).resolve().parent
KEY_FILE = BASE / "fish_key.txt"
CACHE = BASE / "models" / "fish_voices.json"
API = "https://api.fish.audio"
MODEL = os.environ.get("FISH_MODEL", "s3-pro-free").strip() or "s3-pro-free"

LIST_FILE = BASE / "fish_voices.txt"
DEFAULT_IDS = """e59577d4780e4e2ea0b737a60270f180 6e1f2da28fbd430fade32964b57609cc b78489dbaa124671bacbc6de9f9df06d
88b18e0d81474a0ca08e2ea6f9df5ff4 13533a60000342348698dda798564e72 ac0777a071c24ce58866983912d6f9fb
22d4f9243101493a82ad8d27694a2038 933563129e564b19a115bedd57b7406a fb43143e46f44cc6ad7d06230215bab6
73204a3854c145dbaed3fd860ed14865 2b0dd841a68c4187834c7becc56e87e4 0118a35dcb604837abe7961a43e13ba8
09ec7ce1e36349049f18115192e6282a a2e2bed323bd4a3a88e9b05117a4ba73 1f7c937ef3534107aea722e20934ca47""".split()

_HEX = re.compile(r"[0-9a-f]{32}")

# Speaking styles exposed in the UI and mapped to Fish Audio S3 inline [bracket] cues.
STYLES = [
    {"id": "natural",     "label": "Natural (conversational)", "cue": ""},
    {"id": "storyteller", "label": "Storyteller",              "cue": "[warm, expressive storytelling tone]"},
    {"id": "documentary", "label": "Documentary narrator",     "cue": "[clear, engaging documentary narrator]"},
    {"id": "warm",        "label": "Warm & friendly",          "cue": "[warmly]"},
    {"id": "cheerful",    "label": "Cheerful & upbeat",        "cue": "[cheerfully]"},
    {"id": "excited",     "label": "Excited & energetic",      "cue": "[enthusiastically]"},
    {"id": "dramatic",    "label": "Dramatic & cinematic",     "cue": "[dramatic, measured pace]"},
    {"id": "calm",        "label": "Calm & soothing",          "cue": "[calmly, relaxed]"},
    {"id": "serious",     "label": "Serious & authoritative",  "cue": "[serious, composed]"},
    {"id": "sad",         "label": "Emotional / somber",       "cue": "[softly, somber]"},
    {"id": "whisper",     "label": "Intimate / whisper",       "cue": "[whispers softly]"},
]
_STYLE_CUE = {s["id"]: s["cue"] for s in STYLES}

# Legacy Fish S1 (parenthesis) tags that S2/S3 ignore unless converted to [bracket] syntax.
_LEGACY_TAGS = (
    "angry|sad|excited|surprised|satisfied|delighted|scared|worried|upset|nervous|frustrated|depressed|"
    "empathetic|embarrassed|disgusted|moved|proud|relaxed|grateful|confident|interested|curious|confused|"
    "joyful|serious|sarcastic|sincere|hesitating|amused|whispering|shouting|screaming|soft tone|"
    "in a hurry tone|laughing|chuckling|sobbing|crying loudly|sighing|panting|groaning"
)
_LEGACY_RE = re.compile(rf"\(\s*({_LEGACY_TAGS})\s*\)", re.I)

# Auto-tagger pattern rules (ordered from most specific to general).
_SECRET_RE = re.compile(r"\b(secret|whisper|whispered|quietly|shh|between us|listen closely|nobody knew|no one knew|don't tell)\b", re.I)
_HUMOR_RE = re.compile(r"\b(haha|hehe|hilarious|ridiculous|laugh|laughed|funny|spoiler alert|believe it or not|plot twist)\b", re.I)
_SAD_RE = re.compile(r"\b(sadly|unfortunately|heartbreaking|tragedy|tragic|tears|crying|grief|grieved|painful|sorry|lonely|never came back|passed away|goodbye)\b", re.I)
_URGENT_RE = re.compile(r"\b(warning|danger|stop|watch out|hurry|emergency|never do this|don't ever|immediately|critical|run)\b", re.I)
_EXCITED_RE = re.compile(r"\b(amazing|incredible|unbelievable|awesome|finally|brilliant|wow|boom|welcome back|let's go|game changer|mind-blowing|extraordinary)\b", re.I)
_SUSPENSE_RE = re.compile(r"\b(suddenly|but then|and then|until one day|little did|the truth is|turns out|what happened next|wait for it|here's the catch|everything changed|deep down)\b", re.I)
_CURIOUS_RE = re.compile(r"\b(ever wonder|have you ever|what if|imagine|how could|why would|why does|did you know|think about it)\b", re.I)
_EMPHASIS_RE = re.compile(r"\b(remember|most importantly|the key is|here's why|bottom line|make no mistake|listen|truth be told|above all)\b", re.I)
_WARM_RE = re.compile(r"\b(thank you|thanks|grateful|welcome|friends|together|beautiful|heart|kindness|home|hope)\b", re.I)

_SENT_SPLIT = re.compile(r"(?<=[.!?…।。！？])(?:[\"'”’)\]]*)(?=\s+|$)")
_HAS_TAG = re.compile(r"\[[^\]]{2,60}\]")


def convert_legacy_tags(text):
    """Convert Fish S1 (parenthesis) emotion cues into S3 [bracket] cues."""
    return _LEGACY_RE.sub(lambda m: f"[{m.group(1).lower()}]", text)


def _pick_sentence_tag(sent, style, idx, total):
    """Choose a natural Fish Audio S3 [bracket] cue for a sentence, or '' if no shift is needed."""
    s = sent.strip()
    if not s or _HAS_TAG.search(s):
        return ""

    tail = s.rstrip("\"'”’)]").rstrip()
    is_q = tail.endswith(("?", "？"))
    is_ex = tail.endswith(("!", "！"))
    is_ell = tail.endswith(("...", "…"))

    if _SECRET_RE.search(s):
        return "[whispers softly]"
    if _HUMOR_RE.search(s):
        return "[chuckles]" if is_ex else "[amused]"
    if _SAD_RE.search(s):
        return "[sighs, softly]" if len(s) > 45 else "[softly, empathetic]"
    if _URGENT_RE.search(s) and (is_ex or style in ("dramatic", "storyteller", "serious")):
        return "[urgently]"
    if _SUSPENSE_RE.search(s):
        return "[suspenseful]" if style in ("storyteller", "dramatic", "documentary") else "[thoughtful]"
    if is_ex and _EXCITED_RE.search(s):
        return "[excited]"
    if is_q and _CURIOUS_RE.search(s):
        return "[curious]"
    if is_ell:
        return "[thoughtful]"
    if _EMPHASIS_RE.search(s):
        return "[confident]"
    if is_ex and len(s) <= 90:
        return "[enthusiastically]" if style not in ("serious", "sad", "calm", "whisper") else "[emphatic]"
    if is_q and len(s) <= 110:
        return "[curious]"
    if idx == 0 and _WARM_RE.search(s) and style in ("natural", "warm", "storyteller"):
        return "[warmly]"
    return ""


_TITLES = {"Mr": "Mister", "Mrs": "Missus", "Ms": "Miz", "Dr": "Doctor"}


def expand_titles(text):
    """'Mr. Vance' / 'Mr.Vance' -> 'Mister Vance': no stray full stop, so no pause and no sentence cut after the title."""
    return re.sub(r"\b(Mr|Mrs|Ms|Dr)\.[ \t]*(?=[^\W\d_a-z])", lambda m: _TITLES[m.group(1)] + " ", str(text or ""))


def autotag_text(text, style="natural"):
    """Insert natural, ElevenLabs-style Fish Audio S3 [bracket] emotion & pacing cues without over-tagging."""
    raw = convert_legacy_tags(str(text or "").replace("\r", "")).strip()
    if not raw:
        return ""
    style = style if style in _STYLE_CUE else "natural"
    base_cue = _STYLE_CUE.get(style, "")

    out_paras = []
    style_applied = False
    for p_idx, para in enumerate(raw.split("\n")):
        p = para.strip()
        if not p:
            continue
        sents = [s.strip() for s in _SENT_SPLIT.split(p) if s.strip()]
        if not sents:
            continue

        tagged = []
        last_tag = ""
        since_tag = 2  # allow tagging on sentence 0 if appropriate
        for i, sent in enumerate(sents):
            if _HAS_TAG.search(sent):
                tagged.append(sent)
                since_tag = 0
                last_tag = ""
                continue

            cue = ""
            # Apply the user's chosen overall speaking style on the opening sentence if not natural
            if not style_applied and base_cue:
                cue = base_cue
                style_applied = True
            else:
                cand = _pick_sentence_tag(sent, style, i, len(sents))
                # Throttle tags so we never spam back-to-back identical cues (keeps delivery natural)
                if cand and (cand != last_tag) and (since_tag >= 1 or cand in ("[whispers softly]", "[chuckles]", "[sighs, softly]", "[excited]")):
                    cue = cand
                elif i == 0 and p_idx > 0 and base_cue and since_tag >= 3:
                    # Gentle style anchor at new paragraph transitions in long scripts
                    cue = base_cue

            if cue:
                tagged.append(f"{cue} {sent}")
                last_tag = cue
                since_tag = 0
            else:
                tagged.append(sent)
                since_tag += 1

        out_paras.append(" ".join(tagged))
    return "\n\n".join(out_paras)


def _looks_english(text):
    """True when text is predominantly Latin letters (so Fish normalizer uses 'en' instead of guessing per short chunk)."""
    clean = _HAS_TAG.sub("", text)
    letters = [c for c in clean if c.isalpha()]
    if not letters:
        return False
    latin = sum(1 for c in letters if "a" <= c.lower() <= "z")
    return (latin / len(letters)) >= 0.85


def voice_ids():
    """Voice ids from fish_voices.txt (one fish.audio link or id per line); the file is created from the built-in list."""
    if not LIST_FILE.exists():
        try:
            LIST_FILE.write_text("# One fish.audio voice link or id per line. Add as many as you like.\n" + "\n".join(f"https://fish.audio/m/{i}" for i in DEFAULT_IDS) + "\n", encoding="utf-8")
        except OSError:
            return list(DEFAULT_IDS)
    ids = []
    for line in LIST_FILE.read_text(encoding="utf-8", errors="ignore").splitlines():
        if line.lstrip().startswith("#"):
            continue
        m = _HEX.search(line.lower())
        if m and m.group(0) not in ids:
            ids.append(m.group(0))
    return ids


_UNIT = {"h": "hour", "hr": "hour", "s": "second", "sec": "second", "min": "minute", "m": "meter", "kg": "kilogram", "l": "liter", "day": "day", "d": "day"}
_UNIT_FIRST = {"km": "kilometers", "m": "meters", "mi": "miles", "kg": "kilograms", "g": "grams", "mg": "milligrams", "l": "liters", "ml": "milliliters", "cm": "centimeters", "ft": "feet", "b": "bytes", "kb": "kilobytes", "mb": "megabytes", "gb": "gigabytes", "w": "watts", "kw": "kilowatts", "kwh": "kilowatt hours", "gal": "gallons", "lb": "pounds"}


def smart(text):
    """Reads a slash the way a person would: up/down -> up or down, km/h -> kilometers per hour. Numbers, dates, links and tags are left alone."""
    def unit(m):
        a, b = m.group(1).lower(), m.group(2).lower()
        if a in _UNIT_FIRST and b in _UNIT:
            return f"{_UNIT_FIRST[a]} per {_UNIT[b]}"
        return m.group(0)
    text = re.sub(r"(?<![\w/])([A-Za-z]{1,3})/(h|hr|s|sec|min|day|d|m|l)(?![\w/])", unit, text)

    def words(m):
        a, b = m.group(1), m.group(2)
        if a.isupper() and b.isupper():
            return f"{a} {b}"                                   # TCP/IP, AM/PM
        return f"{a} {b}" if (a.lower(), b.lower()) == ("and", "or") else f"{a} or {b}"
    return re.sub(r"(?<![\w/:.@\[(])([A-Za-z]{2,})/([A-Za-z]{2,})(?![\w/@:\])]|\.[A-Za-z])", words, text)


_MONTHS = {"jan": "January", "feb": "February", "mar": "March", "apr": "April", "jun": "June", "jul": "July", "aug": "August",
           "sep": "September", "sept": "September", "oct": "October", "nov": "November", "dec": "December"}
PRON_FILE = BASE / "fish_pronunciation.txt"
PRON_DEFAULT = """# Pronunciation dictionary, sent to Fish Audio with every request. One rule per line:  written = spoken
#   Nginx = Engine-X                         (a plain respelling)
#   Kubernetes = K UW2 B ER0 N EH1 T IY0 Z   (English sounds in CMU Arpabet: capital letters, stress digits)
# A word matches wherever it appears, so avoid very short keys. Add your own lines whenever you like, then restart run.bat.
6ix9ine = six nine
Nginx = Engine-X
Kubernetes = K UW2 B ER0 N EH1 T IY0 Z
"""
_ARPA = re.compile(r"^[A-Z]{1,3}[0-2]?(?: [A-Z]{1,3}[0-2]?)+$")

BUILTIN = {"Israel": "IH1 Z R IY0 AH0 L"}


def _pls_items():
    """Pronunciation Lexicon (W3C PLS) files dropped next to run.bat as *.pls: <grapheme> with <alias> or <phoneme>."""
    import xml.etree.ElementTree as ET
    out = []
    for f in sorted(BASE.glob("*.pls")):
        try:
            root = ET.parse(f).getroot()
        except Exception:
            continue
        for lx in root.iter():
            if not lx.tag.endswith("lexeme"):
                continue
            g = [e.text.strip() for e in lx if e.tag.endswith("grapheme") and e.text]
            al = [e.text.strip() for e in lx if e.tag.endswith("alias") and e.text]
            ph = [e.text.strip() for e in lx if e.tag.endswith("phoneme") and e.text]
            if g and al:
                out.append({"key": g[0], "value": al[0], "type": "alias"})
            elif g and ph and _ARPA.match(ph[0]):
                out.append({"key": g[0], "value": ph[0], "type": "phoneme"})
    return out


def pron_items():
    items = []
    have = set()
    for line in _pron():
        if "=" not in line or line.lstrip().startswith("#"):
            continue
        k, v = (x.strip() for x in line.split("=", 1))
        if not k or not v or any(c in k for c in "()[]"):
            continue
        if v.startswith("/") and v.endswith("/"):
            continue
        items.append({"key": k, "value": v, "type": "phoneme" if _ARPA.match(v) else "alias"})
        have.add(k.lower())
    for it in _pls_items():
        if it["key"].lower() not in have:
            items.append(it)
            have.add(it["key"].lower())
    items += [{"key": k, "value": v, "type": "phoneme"} for k, v in BUILTIN.items() if k.lower() not in have]
    return items


def _pron():
    if not PRON_FILE.exists():
        try:
            PRON_FILE.write_text(PRON_DEFAULT, encoding="utf-8")
        except OSError:
            return PRON_DEFAULT.splitlines()
    return PRON_FILE.read_text(encoding="utf-8", errors="ignore").splitlines()


def smart_more(text):
    # temperatures: 0440°C -> 440 degrees Celsius
    text = re.sub(r"(?<![\w.])0+(\d+(?:\.\d+)?)\s*°\s*([CF])\b", r"\1°\2", text)
    text = re.sub(r"(\d)\s*°\s*C\b", r"\1 degrees Celsius", text)
    text = re.sub(r"(\d)\s*°\s*F\b", r"\1 degrees Fahrenheit", text)
    text = re.sub(r"(\d)\s*°", r"\1 degrees", text)
    # gold purity: 22k gold -> 22 karat gold
    text = re.sub(r"\b(\d{1,2})\s?[kK]\b(?=\s+(?:gold|ring|rings|chain|chains|jewel|jewelry|jewellery|bangle|necklace))", r"\1 karat", text)
    # dates: 4th oct, 1993 -> 4th October, 1993
    mon = "|".join(_MONTHS)
    text = re.sub(rf"\b(\d{{1,2}}(?:st|nd|rd|th)?)(\s+(?:of\s+)?)({mon})\b\.?", lambda m: f"{m.group(1)}{m.group(2)}{_MONTHS[m.group(3).lower()]}", text, flags=re.I)
    text = re.sub(rf"\b({mon})\b\.?(\s+\d{{1,2}}(?:st|nd|rd|th)?\b)", lambda m: f"{_MONTHS[m.group(1).lower()]}{m.group(2)}", text, flags=re.I)
    return text


def _clean_wav(raw_bytes, plain_text):
    """Trim dead padding, apply click-free micro-fades, level loudness gently, and flag obviously broken takes."""
    try:
        with wave.open(io.BytesIO(raw_bytes), "rb") as w:
            ch, sw, sr, nf = w.getnchannels(), w.getsampwidth(), w.getframerate(), w.getnframes()
            if sw != 2 or nf < int(sr * 0.05):
                return raw_bytes, False
            pcm = np.frombuffer(w.readframes(nf), dtype=np.int16).astype(np.float32) / 32768.0
    except Exception:
        return raw_bytes, False

    if ch > 1:
        pcm = pcm.reshape(-1, ch).mean(axis=1)

    pcm = prosody.trim_edges(pcm, sr, keep=0.045, thr_db=-48.0)
    secs = len(pcm) / max(1, sr)
    bad = speechprep.looks_bad(plain_text, secs, 0.0) if len(plain_text) > 25 else False

    # Gentle loudness leveling so multi-chunk outputs stay cohesive (target ~-17 dBFS RMS, peak <= -1 dBFS)
    rms = float(np.sqrt(np.mean(pcm ** 2) + 1e-12))
    if rms > 1e-4:
        gain = min(0.14 / rms, 0.89 / max(1e-4, float(np.max(np.abs(pcm)))))
        gain = max(0.5, min(2.2, gain))
        pcm = np.clip(pcm * gain, -0.98, 0.98)

    # 8 ms micro-fade at both ends so concatenated chunks never click
    f = min(len(pcm) // 4, int(0.008 * sr))
    if f > 1:
        ramp = np.linspace(0.0, 1.0, f, dtype=np.float32)
        pcm[:f] *= ramp
        pcm[-f:] *= ramp[::-1]

    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes((np.clip(pcm, -1.0, 1.0) * 32767.0).astype(np.int16).tobytes())
    return out.getvalue(), bad


_BAD = set()        # keys Fish Audio refused during this run


def _keys():
    ks = [os.environ.get("FISH_API_KEY", "").strip()]
    if KEY_FILE.exists():
        ks += [l.strip() for l in KEY_FILE.read_text(encoding="utf-8", errors="ignore").splitlines() if l.strip() and not l.strip().startswith("#")]
    return [k for k in dict.fromkeys(ks) if k]


def _key():
    """The first key Fish Audio has not refused. fish_key.txt may list more than one, one per line."""
    ks = _keys()
    return next((k for k in ks if k not in _BAD), ks[0] if ks else "")


def _refuse(key):
    """Remember a refused key; True when another one is left to try."""
    _BAD.add(key)
    return any(k not in _BAD for k in _keys())


class Fish:
    def __init__(self):
        self.lock = threading.Lock()
        self._voices = None
        self.error = ""

    def enabled(self):
        return bool(_key())

    def info(self):
        return {
            "engine": "fish",
            "model": MODEL,
            "status": "ready" if self.enabled() else "error",
            "detail": "" if self.enabled() else "Add your Fish Audio API key to fish_key.txt.",
            "pitchNative": False,
            "autotag": True,
            "emotions": [{"id": s["id"], "label": s["label"]} for s in STYLES],
        }

    def _hdr(self):
        return {"Authorization": f"Bearer {_key()}"}

    def voices(self):
        if not self.enabled():
            return []
        if self._voices is None:
            with self.lock:
                if self._voices is None:
                    self._voices = self._load()
        return self._voices

    def _load(self):
        names = {}
        try:
            names = json.loads(CACHE.read_text(encoding="utf-8"))
        except Exception:
            pass
        changed = False
        ids = voice_ids()
        def fetch(vid):
            try:
                return vid, _SESSION.get(f"{API}/model/{vid}", headers=self._hdr(), timeout=6)
            except requests.RequestException:
                return vid, None

        missing = [v for v in ids if v not in names]
        with ThreadPoolExecutor(max_workers=8) as pool:       # all names at once, not one by one
            for vid, r in pool.map(fetch, missing):
                if r is None:
                    continue
                if r.ok:
                    j = r.json()
                    tags = [str(t).lower() for t in (j.get("tags") or [])]
                    g = "Female" if "female" in tags else "Male" if "male" in tags else "Studio"
                    names[vid] = {"name": str(j.get("title") or "").strip()[:28] or None, "gender": g}
                    changed = True
                elif r.status_code in (401, 402):
                    self.error = "Fish Audio did not accept the key in fish_key.txt."
        if changed:
            try:
                CACHE.parent.mkdir(parents=True, exist_ok=True)
                CACHE.write_text(json.dumps(names), encoding="utf-8")
            except OSError:
                pass
        out = []
        for i, vid in enumerate(ids, 1):
            n = names.get(vid) or {}
            out.append({
                "id": f"fish_{vid}",
                "name": n.get("name") or f"Studio voice {i}",
                "accent": "Fish S3 Pro",
                "gender": n.get("gender") or "Studio",
                "natural": True,
                "locale": "multi",
            })
        return out

    def add(self, link):
        m = _HEX.search(str(link).lower())
        if not m:
            raise ValueError("That is not a fish.audio voice link.")
        vid = m.group(0)
        if vid not in voice_ids():
            with LIST_FILE.open("a", encoding="utf-8") as f:
                f.write(f"https://fish.audio/m/{vid}\n")
        with self.lock:
            self._voices = None
        self.voices()
        return f"fish_{vid}"

    def has_voice(self, vid):
        return any(v["id"] == vid for v in self.voices())

    def default_voice(self):
        vs = self.voices()
        return vs[0]["id"] if vs else f"fish_{DEFAULT_IDS[0]}"

    def prepare_text(self, text, emotion="natural", autotag=False):
        t = expand_titles(text).strip()          # your text exactly as typed (only Mr./Dr. titles are spelled out)
        if autotag:
            t = autotag_text(t, style=emotion)
        else:
            t = convert_legacy_tags(t)
            cue = _STYLE_CUE.get(emotion, "")
            if cue and not _HAS_TAG.match(t):
                t = f"{cue} {t}"
        return t

    def synth(self, text, voice=None, speed=1.0, emotion="natural", autotag=False):
        if not self.enabled():
            raise RuntimeError("Add your Fish Audio key to fish_key.txt.")
        if not voice or not isinstance(voice, str) or not voice.startswith("fish_") or not self.has_voice(voice):
            voice = self.default_voice()

        prepared = self.prepare_text(text, emotion=emotion, autotag=autotag)

        body = {
            "text": prepared,
            "reference_id": voice.removeprefix("fish_"),
            "format": "wav",
            "sample_rate": 44100,
            "latency": "normal",
            "normalize": True,
        }
        items = pron_items()
        if items:
            body["pronunciation_dictionary"] = [{"items": items}]
        sp = max(0.5, min(2.0, float(speed)))
        if abs(sp - 1.0) > 0.01:
            body["prosody"] = {"speed": sp}

        last = None
        best_wav = None
        attempt, busy, give_up = -1, 0, time.monotonic() + 180
        while attempt < 2:
            attempt += 1
            try:
                used = _key()
                r = _SESSION.post(f"{API}/v1/tts", json=body, headers={**self._hdr(), "model": MODEL}, timeout=120)
            except requests.RequestException as e:
                last = RuntimeError(f"Fish Audio is not reachable: {type(e).__name__}")
                time.sleep(0.8)
                continue
            if r.status_code == 200 and len(r.content) > 200:
                return r.content                  # exactly what Fish Audio made: no trimming, levelling or fades
            if r.status_code == 429 and time.monotonic() < give_up:
                attempt -= 1                      # waiting in line must not use up a quality retry
                busy += 1
                time.sleep(min(8.0, 0.5 * 2 ** min(busy, 4)) + random.random() * 0.5)
                continue
            msg = ""
            try:
                msg = r.json().get("message", "")
            except Exception:
                pass
            if r.status_code in (401, 402) and _refuse(used):
                attempt -= 1                      # try the next key in fish_key.txt
                continue
            if r.status_code in (401, 402):
                raise RuntimeError(f"Fish Audio refused the request ({r.status_code}). {msg}".strip())
            last = RuntimeError(f"Fish Audio error {r.status_code}. {msg}".strip())
            if r.status_code in (429, 500, 502, 503):
                time.sleep(1.0 + attempt)
                continue
            break
        if best_wav is not None:
            return best_wav
        raise last or RuntimeError("Fish Audio failed.")
