"""
Prepares text for an expressive voice model and cleans up its audio.
Models like Chatterbox mispronounce digits, years, symbols and abbreviations, and sometimes leave long silent gaps
or ramble: so we spell things out before speaking, and trim / check the result afterwards.
"""
import re

import numpy as np

ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split()
TENS = "_ _ twenty thirty forty fifty sixty seventy eighty ninety".split()
SCALES = [(10 ** 12, "trillion"), (10 ** 9, "billion"), (10 ** 6, "million"), (10 ** 3, "thousand")]
ORD_IRREG = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth", "nine": "ninth", "twelve": "twelfth"}


def _below_1000(n):
    out = []
    if n >= 100:
        out.append(ONES[n // 100] + " hundred")
        n %= 100
        if n:
            out.append("and" if False else "")
    if n >= 20:
        out.append(TENS[n // 10] + (("-" + ONES[n % 10]) if n % 10 else ""))
    elif n > 0 or not out:
        out.append(ONES[n])
    return " ".join(x for x in out if x)


def cardinal(n):
    if n < 0:
        return "minus " + cardinal(-n)
    if n < 1000:
        return _below_1000(n)
    parts = []
    for size, name in SCALES:
        if n >= size:
            parts.append(_below_1000(n // size) + " " + name)
            n %= size
    if n:
        parts.append(_below_1000(n))
    return " ".join(parts)


def ordinal(n):
    w = cardinal(n)
    head, sep, last = w.rpartition(" ")
    last2 = last.split("-")
    base = last2[-1]
    if base in ORD_IRREG:
        base = ORD_IRREG[base]
    elif base.endswith("y"):
        base = base[:-1] + "ieth"
    else:
        base += "th"
    last2[-1] = base
    return (head + sep + "-".join(last2)).strip()


def year(n):
    if 2000 <= n <= 2009:
        return cardinal(n)
    a, b = divmod(n, 100)
    if b == 0:
        return cardinal(a) + " hundred" if n % 1000 else cardinal(n)
    return cardinal(a) + " " + ("oh " + ONES[b] if b < 10 else cardinal(b))


ABBR = [
    (r"\bMr\.", "Mister"), (r"\bMrs\.", "Missus"), (r"\bMs\.", "Miz"), (r"\bDr\.", "Doctor"), (r"\bProf\.", "Professor"),
    (r"\bSt\.(?=\s+[A-Z])", "Saint"), (r"\bvs\.?", "versus"), (r"\betc\.", "et cetera"), (r"\be\.g\.", "for example"),
    (r"\bi\.e\.", "that is"), (r"\bapprox\.", "approximately"), (r"\bNo\.\s*(?=\d)", "Number "), (r"\bInc\.", "Incorporated"),
    (r"\bLtd\.", "Limited"), (r"\bJr\.", "Junior"), (r"\bSr\.", "Senior"), (r"\ba\.m\.", "A M"), (r"\bp\.m\.", "P M"),
    (r"\bOK\b", "okay"), (r"\b(\d+)G\b", r"\1 jee"), (r"\bAM\b", "A M"), (r"\bPM\b", "P M"),
]
UNITS = {"km": "kilometers", "kg": "kilograms", "cm": "centimeters", "mm": "millimeters", "ml": "milliliters", "mph": "miles per hour",
         "kmh": "kilometers per hour", "gb": "gigabytes", "mb": "megabytes", "kb": "kilobytes", "tb": "terabytes", "hz": "hertz", "khz": "kilohertz",
         "ghz": "gigahertz", "ms": "milliseconds", "m": "meters", "g": "grams", "l": "liters", "lb": "pounds", "lbs": "pounds", "ft": "feet", "mi": "miles"}
MONEY = {"$": ("dollar", "dollars"), "€": ("euro", "euros"), "£": ("pound", "pounds"), "₹": ("rupee", "rupees")}
EMOJI = re.compile("[\U0001F300-\U0001FAFF☀-➿️]")


LETTER = dict(zip("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "ay bee see dee ee ef jee aitch eye jay kay el em en oh pee cue ar ess tee you vee double-you ex why zee".split()))
# capital-letter words that people say as words, not letter by letter
SAY_AS_WORD = set("""NASA NATO UNESCO UNICEF OPEC ASEAN FIFA ISRO DRDO NITI AIIMS COVID SARS LASER RADAR SONAR SCUBA AIDS OK OKAY WIFI
BRICS NAFTA OSHA ASAP PIN SIM JPEG GIF TASER SWAT PEP IKEA LEGO ZOOM YOLO FOMO NASDAQ MENSA INTERPOL UNESCO UEFA IRDAI SEBI NEET JEE CBSE
MOOC GAIL ONGC BHEL WHO""".split())
SPELL_ALWAYS = {"WHO": False}                                    # "WHO" alone is ambiguous; read it as a word


COMMON = set("""AN AS AT BE BY DO GO HE IF IN IS IT ME MY NO OF OH ON OR SO TO UP US WE AM ALL AND ANY ARE BUT CAN DID FOR GET GOT HAD HAS HER HIM HIS HOW ITS LET
MAY NEW NOT NOW OLD ONE OUR OUT SAY SEE SHE THE TOO TWO USE WAS WAY WHO WHY YES YET YOU""".split())


def _spell(word):
    """DNA -> 'D N A'. Single capital letters are read by name; the phonetic spelling 'dee en ay' got blended into 'dini'."""
    return " ".join(c for c in word if c.isalpha())


def _acronyms(t):
    """DNA -> 'dee en ay'. Skips words people pronounce as words and shouted sentences (several capitals in a row)."""
    def fix(m):
        w, plural = m.group(1), m.group(2) or ""
        if w in SAY_AS_WORD or w in COMMON:
            return m.group(0)
        if len(w) >= 4 and re.search(r"[AEIOU]", w) and w not in ("HTTP", "HTML", "UNHCR"):      # 4+ letters with vowels: a shouted word
            return m.group(0)
        before = t[max(0, m.start() - 12):m.start()]
        after = t[m.end():m.end() + 12]
        if re.search(r"\b[A-Z]{2,}\s+$", before) or re.match(r"\s+[A-Z]{2,}\b", after):      # next to another all-caps word: shouting, leave
            return m.group(0)
        return _spell(w) + ("'s" if plural else "")
    return re.sub(r"\b([A-Z]{2,6})(s?)\b(?![-'])", fix, t)


def _num_token(tok):
    tok = tok.replace(",", "")
    if "." in tok:
        whole, frac = tok.split(".", 1)
        return cardinal(int(whole or 0)) + " point " + " ".join(ONES[int(d)] for d in frac)
    return cardinal(int(tok))


def normalize(text):
    t = text.replace("\r", "")
    t = EMOJI.sub("", t)
    t = re.sub(r"https?://\S+|www\.\S+", " link ", t)
    t = re.sub(r"[*_`#>]+", "", t)                                 # markdown marks
    t = t.replace("“", '"').replace("”", '"').replace("‘", "'").replace("’", "'")
    t = re.sub(r"\s*[—–]\s*|\s+-\s+", ", ", t)                      # dashes become a soft pause
    t = t.replace("…", ", ").replace("...", ", ")
    for pat, rep in ABBR:
        t = re.sub(pat, rep, t)
    t = re.sub(r"\b(?:[A-Z]\.){2,}", lambda m: m.group(0).replace(".", "") + ("." if False else " "), t)   # U.S.A. -> USA
    t = re.sub(r"(\d)\s?[°º˚]\s?([CFcf])\b", lambda m: m.group(1) + (" degrees Celsius" if m.group(2).upper() == "C" else " degrees Fahrenheit"), t)
    t = re.sub(r"(?<![\w)])[-−–]\s?(?=\d)", "minus ", t)
    t = re.sub(r"(?<=\d)\s?([ap])\.?m\.?\b", lambda m: " " + m.group(1).upper() + " M", t, flags=re.I)
    # money: $5.50, ₹1,200, $3 million
    def money(m):
        sym, num, scale = m.group(1), m.group(2).replace(",", ""), (m.group(3) or "")
        one, many = MONEY[sym]
        if scale:
            return f"{_num_token(num)} {scale.lower()} {many}"
        if "." in num:
            w, c = num.split(".", 1)
            c = (c + "0")[:2]
            s = f"{cardinal(int(w or 0))} {one if int(w or 0) == 1 else many}"
            return s + (f" and {cardinal(int(c))} cents" if int(c) else "")
        return f"{cardinal(int(num))} {one if int(num) == 1 else many}"
    t = re.sub(r"([$€£₹])\s?(\d[\d,]*(?:\.\d+)?)(?:\s(million|billion|trillion|thousand|lakh|crore)\b)?", money, t, flags=re.I)
    t = re.sub(r"(\d[\d,]*(?:\.\d+)?)\s?%", lambda m: _num_token(m.group(1)) + " percent", t)
    t = re.sub(r"\b(\d{1,2}):(\d{2})\b(?!:)", lambda m: (cardinal(int(m.group(1))) + (" oh " + ONES[int(m.group(2))] if int(m.group(2)) < 10 and m.group(2) != "00" else (" " + cardinal(int(m.group(2))) if m.group(2) != "00" else " o'clock"))), t)
    t = re.sub(r"\b(\d+)(st|nd|rd|th)\b", lambda m: ordinal(int(m.group(1))), t)
    t = re.sub(r"\b(\d[\d,]*(?:\.\d+)?)\s?(" + "|".join(sorted(UNITS, key=len, reverse=True)) + r")\b", lambda m: _num_token(m.group(1)) + " " + UNITS[m.group(2).lower()], t, flags=re.I)
    t = re.sub(r"\b(1[0-9]{3}|20[0-9]{2})s\b", lambda m: re.sub(r"y$", "ie", year(int(m.group(1)))) + "s", t)
    t = re.sub(r"\b(1[0-9]{3}|20[0-9]{2})\b(?![,.]\d)", lambda m: year(int(m.group(1))), t)     # standalone 4-digit numbers 1000-2099 read as years
    t = re.sub(r"\d[\d,]*(?:\.\d+)?", lambda m: _num_token(m.group(0).rstrip(",")), t)
    t = _acronyms(t)
    t = t.replace("&", " and ").replace("+", " plus ").replace("=", " equals ").replace("@", " at ").replace("°C", " degrees Celsius").replace("°F", " degrees Fahrenheit").replace("°", " degrees ")
    t = re.sub(r"\s*/\s*", " slash ", t) if False else t
    t = re.sub(r"[ \t]+", " ", t)
    t = re.sub(r"\s+([,.;:!?])", r"\1", t)
    t = re.sub(r",\s*,+", ",", t)
    return t.strip()


def finish_sentence(t):
    """Models babble or trail off when a chunk has no end mark."""
    t = t.strip()
    if t and not re.search(r"[.!?।。！？][\"')\]]*$", t):
        t = re.sub(r"[,;:]+$", "", t) + "."
    return t


# ----------------------------------------------------------------------------- audio

def trim_and_tighten(a, sr, head=0.05, tail=0.12, floor_db=-46.0, max_gap=0.95, keep_gap=0.55):
    """Cut the silence at both ends and shrink long silent gaps in the middle (the 'stops' these models sometimes make).
    Returns (audio, longest_internal_gap_before_fix_seconds)."""
    if len(a) < sr // 10:
        return a, 0.0
    win = max(1, int(0.02 * sr))
    n = len(a) // win
    if n < 3:
        return a, 0.0
    rms = np.sqrt(np.mean(a[: n * win].reshape(n, win) ** 2, axis=1) + 1e-12)
    peak = max(1e-4, float(np.max(np.abs(a))))
    loud = rms > peak * 10 ** (floor_db / 20)
    if not loud.any():
        return a, 0.0
    first, last = int(np.argmax(loud)), int(n - 1 - np.argmax(loud[::-1]))
    s0 = max(0, first * win - int(head * sr))
    s1 = min(len(a), (last + 1) * win + int(tail * sr))
    seg, lseg = a[s0:s1], loud[first:last + 1]
    # find silent runs inside
    out, i, longest = [], 0, 0.0
    m = len(lseg)
    base = first * win - s0
    cur = 0
    while i < m:
        if lseg[i]:
            j = i
            while j < m and lseg[j]:
                j += 1
            i = j
            continue
        j = i
        while j < m and not lseg[j]:
            j += 1
        gap = (j - i) * win / sr
        longest = max(longest, gap)
        if gap > max_gap:
            keep = int(keep_gap * sr)
            cut_from = base + i * win + keep // 2
            cut_to = base + j * win - keep // 2
            if cut_to > cut_from:
                out.append(seg[cur:cut_from])
                cur = cut_to
        i = j
    out.append(seg[cur:])
    res = np.concatenate(out) if out else seg
    return res.astype(np.float32), longest


def clip_to_speech(a, sr, t0, t1, lead=0.15, tail=0.30, min_cut=0.3):
    """Keep only the part of a take where the recogniser heard words (plus a small margin). Sounds outside it are not speech."""
    n = len(a)
    s0 = int((t0 - lead) * sr) if t0 is not None else 0
    s1 = int((t1 + tail) * sr) if t1 is not None else n
    if s0 < int(min_cut * sr):                     # only cut when a real stretch (a quarter second or more) is removed
        s0 = 0
    if n - s1 < int(min_cut * sr):
        s1 = n
    s1 = min(n, s1)
    if s1 - s0 < int(0.3 * sr) or (s0 == 0 and s1 == n):
        return a
    out = a[s0:s1].copy()
    f = min(len(out) // 4, int(0.012 * sr))
    if f > 1:
        r = np.linspace(0, 1, f, dtype=np.float32)
        if s0 > 0:
            out[:f] *= r
        if s1 < n:
            out[-f:] *= r[::-1]
    return out


def looks_bad(text, audio_seconds, longest_gap, sr_chars_per_sec=13.0):
    """True when a take is probably a failed generation: far too long/short for the text, or a huge silent hole."""
    est = max(0.8, len(text) / sr_chars_per_sec)
    if audio_seconds > est * 2.3 + 2.0:
        return True
    if audio_seconds < est * 0.35 and len(text) > 25:
        return True
    return longest_gap > 2.0


def gate(a, sr, floor_db=-42.0, ratio=3.0):
    """Quiet extras that are not speech (breaths, mouth clicks, faint noise, tails) are pushed down by a fast downward expander."""
    if len(a) < sr // 20:
        return a
    peak = max(1e-4, float(np.percentile(np.abs(a), 99.5)))
    thr = peak * 10 ** (floor_db / 20)
    win = max(1, int(0.008 * sr))
    n = len(a) // win
    env = np.sqrt(np.mean(a[: n * win].reshape(n, win) ** 2, axis=1) + 1e-12)
    # smooth: fast open, slower close so word endings are not chopped
    sm = np.empty_like(env)
    cur = 0.0
    for i, e in enumerate(env):
        cur = e if e > cur else cur * 0.8 + e * 0.2
        sm[i] = cur
    g = np.where(sm >= thr, 1.0, (np.maximum(sm, 1e-9) / thr) ** (ratio - 1.0)).astype(np.float32)
    gain = np.interp(np.arange(len(a)), (np.arange(n) + 0.5) * win, g).astype(np.float32)
    return (a * gain).astype(np.float32)


def words_of(t):
    return re.sub(r"[^a-z0-9' ]+", " ", t.lower()).split()


def similarity(expected, heard):
    """0..1 word-level similarity between what we asked the voice to say and what a recogniser heard."""
    import difflib
    a, b = words_of(expected), words_of(normalize(heard))          # the recogniser writes "DNA" and "40"; the text we sent says "dee en ay" and "forty"
    if not a:
        return 1.0
    return difflib.SequenceMatcher(None, a, b).ratio()
