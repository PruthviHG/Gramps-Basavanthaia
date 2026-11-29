"""Fish Audio studio voices (cloud, personal use). The API key is read from fish_key.txt (or FISH_API_KEY) on this computer
and is only ever sent to api.fish.audio. It is never sent to the browser and is not part of the download."""
import json
import os
import threading
import time
from pathlib import Path

import requests

_SESSION = requests.Session()          # one kept-open connection: the next sentence starts without a new handshake
_SESSION.mount("https://", requests.adapters.HTTPAdapter(pool_connections=4, pool_maxsize=8))

BASE = Path(__file__).resolve().parent
KEY_FILE = BASE / "fish_key.txt"
CACHE = BASE / "models" / "fish_voices.json"
API = "https://api.fish.audio"
MODEL = "s2.1-pro-free"

LIST_FILE = BASE / "fish_voices.txt"
DEFAULT_IDS = """e59577d4780e4e2ea0b737a60270f180 6e1f2da28fbd430fade32964b57609cc b78489dbaa124671bacbc6de9f9df06d
88b18e0d81474a0ca08e2ea6f9df5ff4 13533a60000342348698dda798564e72 ac0777a071c24ce58866983912d6f9fb
22d4f9243101493a82ad8d27694a2038 933563129e564b19a115bedd57b7406a fb43143e46f44cc6ad7d06230215bab6
73204a3854c145dbaed3fd860ed14865 2b0dd841a68c4187834c7becc56e87e4 0118a35dcb604837abe7961a43e13ba8
09ec7ce1e36349049f18115192e6282a a2e2bed323bd4a3a88e9b05117a4ba73 1f7c937ef3534107aea722e20934ca47""".split()


import re
_HEX = re.compile(r"[0-9a-f]{32}")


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
            continue                                            # IPA is not supported by the current model; use Arpabet or a respelling
        items.append({"key": k, "value": v, "type": "phoneme" if _ARPA.match(v) else "alias"})
        have.add(k.lower())
    for it in _pls_items():
        if it["key"].lower() not in have:
            items.append(it); have.add(it["key"].lower())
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


def _key():
    k = os.environ.get("FISH_API_KEY", "").strip()
    if not k and KEY_FILE.exists():
        lines = KEY_FILE.read_text(encoding="utf-8", errors="ignore").strip().splitlines()
        k = lines[0].strip() if lines else ""
    return k


class Fish:
    def __init__(self):
        self.lock = threading.Lock()
        self._voices = None
        self.error = ""

    def enabled(self):
        return bool(_key())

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
        for vid in ids:
            if vid in names:
                continue
            try:
                r = _SESSION.get(f"{API}/model/{vid}", headers=self._hdr(), timeout=15)
                if r.ok:
                    j = r.json()
                    tags = [str(t).lower() for t in (j.get("tags") or [])]
                    g = "Female" if "female" in tags else "Male" if "male" in tags else "Studio"
                    names[vid] = {"name": str(j.get("title") or "").strip()[:28] or None, "gender": g}
                    changed = True
                elif r.status_code in (401, 402):
                    self.error = "Fish Audio did not accept the key in fish_key.txt."
                    break
            except requests.RequestException:
                break
        if changed:
            try:
                CACHE.parent.mkdir(parents=True, exist_ok=True)
                CACHE.write_text(json.dumps(names), encoding="utf-8")
            except OSError:
                pass
        out = []
        for i, vid in enumerate(ids, 1):
            n = names.get(vid) or {}
            out.append({"id": f"fish_{vid}", "name": n.get("name") or f"Studio voice {i}", "accent": "Studio", "gender": n.get("gender") or "Studio",
                        "natural": True, "locale": "multi"})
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

    def synth(self, text, voice, speed=1.0):
        if not self.enabled():
            raise RuntimeError("Add your Fish Audio key to fish_key.txt.")
        body = {"text": smart_more(smart(text)), "reference_id": voice.removeprefix("fish_"), "format": "wav"}      # everything else stays at Fish Audio's own defaults
        items = pron_items()
        if items:
            body["pronunciation_dictionary"] = [{"items": items}]
        sp = max(0.5, min(2.0, float(speed)))
        if abs(sp - 1.0) > 0.01:
            body["prosody"] = {"speed": sp}
        last = None
        for attempt in range(3):
            try:
                r = _SESSION.post(f"{API}/v1/tts", json=body, headers={**self._hdr(), "model": MODEL}, timeout=120)
            except requests.RequestException as e:
                last = RuntimeError(f"Fish Audio is not reachable: {type(e).__name__}")
                time.sleep(0.8)
                continue
            if r.status_code == 200 and len(r.content) > 200:
                return r.content
            msg = ""
            try:
                msg = r.json().get("message", "")
            except Exception:
                pass
            if r.status_code in (401, 402):
                raise RuntimeError(f"Fish Audio refused the request ({r.status_code}). {msg}".strip())
            last = RuntimeError(f"Fish Audio error {r.status_code}. {msg}".strip())
            if r.status_code in (429, 500, 502, 503):
                time.sleep(1.0 + attempt)
                continue
            break
        raise last or RuntimeError("Fish Audio failed.")
