"""
Local voice engine: Kokoro (open-source, Apache-2.0) running on your own computer through ONNX.
No account, no per-character fee, nothing leaves your machine.

First start downloads a small model (about 120 MB) once into ./models.
"""
import io
import os
import threading
import urllib.request
import wave
from pathlib import Path

import emotion
import speechprep
import prosody

BASE_URL = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"
SAMPLE_RATE = 24000

LANGS = {
    "a": ("en-us", "American"), "b": ("en-gb", "British"), "e": ("es", "Spanish"), "f": ("fr-fr", "French"),
    "h": ("hi", "Hindi"), "i": ("it", "Italian"), "j": ("ja", "Japanese"), "p": ("pt-br", "Portuguese"),
    "z": ("cmn", "Chinese"),
}
# Best-rated voices in Kokoro's own quality table (these sound the most human).
NATURAL = {"af_heart", "af_bella", "af_nicole", "bf_emma", "am_fenrir", "am_michael", "am_puck"}
FIRST = ["af_heart", "af_bella", "af_nicole", "am_michael", "am_fenrir", "am_puck", "bf_emma", "af_sarah", "af_sky",
         "am_adam", "bf_isabella", "bm_george", "bm_lewis", "bm_fable", "af_aoede", "af_kore", "af_alloy"]

SAMPLE_TEXT = "Hello! This is a short sample, so you can hear how this voice sounds."


def describe_voice(vid):
    prefix, _, rest = vid.partition("_")
    lang_key = prefix[:1]
    gender = "Female" if prefix[1:2] == "f" else "Male"
    code, accent = LANGS.get(lang_key, ("en-us", "Other"))
    return {"id": vid, "name": rest.replace("_", " ").title(), "accent": accent, "gender": gender,
            "natural": vid in NATURAL, "locale": code}


def _rank(v):
    vid = v["id"]
    eng = v["locale"].startswith("en")
    return (0 if eng else 1, FIRST.index(vid) if vid in FIRST else 99, vid)


def _room(n, sr, level_db=-68.0):
    """Very quiet, steady room tone (soft-filtered noise)."""
    import numpy as np
    rng = np.random.default_rng(7)
    x = rng.standard_normal(n + 64).astype(np.float32)
    x = np.convolve(x, np.ones(6, dtype=np.float32) / 6, "same")[:n]            # soften the top
    x -= np.convolve(x, np.ones(480, dtype=np.float32) / 480, "same")           # drop the rumble
    return x * np.float32(10 ** (level_db / 20) / (float(np.sqrt(np.mean(x * x))) + 1e-9))


def _ramp(m, st0, st1):
    """Semitone curve over one sentence: holds the start level, then glides to the end level over the last 40%."""
    import numpy as np
    u = np.linspace(0.0, 1.0, m, dtype=np.float32)
    k = np.clip((u - 0.6) / 0.4, 0.0, 1.0)
    k = k * k * (3 - 2 * k)                       # smoothstep
    return st0 + (st1 - st0) * k


def _mean_rate(st0, st1, m=400):
    import numpy as np
    return float(np.mean(2.0 ** (_ramp(m, st0, st1) / 12.0)))


def _contour(x, st0, st1):
    """Change the pitch along a sentence by variable-rate resampling. The caller already asked the model for a matching
    speed, so the sentence keeps its length."""
    import numpy as np
    n = len(x)
    if n < 64:
        return x
    r = _mean_rate(st0, st1)
    m = max(8, int(round(n / r)))
    rate = 2.0 ** (_ramp(m, st0, st1) / 12.0)
    pos = np.cumsum(rate)
    pos = (pos - pos[0]) * ((n - 1) / max(1e-9, pos[-1] - pos[0]))
    return np.interp(pos, np.arange(n), x).astype(np.float32)


def _eq(x, sr, warm_db, bright_db):
    """Tone shaping in the frequency domain: warmth lifts/cuts the low-mids (below ~300 Hz), brightness the highs (above ~3 kHz)."""
    import numpy as np
    if abs(warm_db) < 0.1 and abs(bright_db) < 0.1:
        return x
    n = len(x)
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1.0 / sr)
    warm = 1.0 / (1.0 + (f / 320.0) ** 4)                    # low shelf shape
    bright = 1.0 - 1.0 / (1.0 + (f / 3200.0) ** 2)           # high shelf shape
    g = 10 ** ((warm_db * warm + bright_db * bright) / 20.0)
    return np.fft.irfft(X * g, n).astype(np.float32)


class LocalEngine:
    """Two quality levels share one voices file:
         fast = int8 model (about 92 MB, roughly 2x quicker) - downloaded at first start
         best = full model (about 325 MB, a little richer) - downloaded only if you ask for it
    """
    name = "kokoro"
    mime = "audio/wav"

    FILES = {"fast": "kokoro-v1.0.int8.onnx", "best": "kokoro-v1.0.onnx"}
    VOICES_FILE = "voices-v1.0.bin"

    def __init__(self, models_dir):
        self.dir = Path(models_dir)
        self.dir.mkdir(parents=True, exist_ok=True)
        self.status = "starting"          # starting | downloading | ready | error   (the fast model)
        self.detail = ""
        self.progress = 0.0
        self.best = {"status": "idle", "progress": 0.0, "detail": ""}    # idle | downloading | loading | ready | error
        self._models = {}
        self._voices = None
        self._lock = threading.Lock()      # one synthesis at a time keeps the CPU focused and results in order
        self._best_lock = threading.Lock()
        threading.Thread(target=self._boot, daemon=True).start()

    # ----- downloads / loading
    def _download(self, name, report):
        dest = self.dir / name
        if dest.exists() and dest.stat().st_size > 1000:
            return
        tmp = dest.with_suffix(dest.suffix + ".part")
        report(0.0, f"Downloading {name} (first time only)…")
        print(f"  Downloading {name} (first time only) …")
        req = urllib.request.Request(BASE_URL + name, headers={"User-Agent": "om-sai-raam"})
        with urllib.request.urlopen(req, timeout=60) as r, open(tmp, "wb") as f:
            total = int(r.headers.get("Content-Length") or 0)
            got, last = 0, -1
            while True:
                block = r.read(1 << 20)
                if not block:
                    break
                f.write(block)
                got += len(block)
                if total:
                    report(got / total, f"Downloading {name} (first time only)…")
                    pct = int(got * 100 / total)
                    if pct != last and pct % 10 == 0:
                        print(f"    {pct}%")
                        last = pct
        tmp.replace(dest)

    def _load(self, quality):
        from kokoro_onnx import Kokoro
        model = str(self.dir / self.FILES[quality])
        voices = str(self.dir / self.VOICES_FILE)
        try:                                           # use every CPU core when the installed version allows it
            import onnxruntime as ort
            so = ort.SessionOptions()
            so.intra_op_num_threads = max(1, (os.cpu_count() or 4))
            so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
            sess = ort.InferenceSession(model, sess_options=so, providers=["CPUExecutionProvider"])
            k = Kokoro.from_session(sess, voices)
        except Exception:                              # noqa: BLE001  (older versions / stand-ins)
            k = Kokoro(model, voices)
        self._models[quality] = k
        return k

    def _warm(self, quality):
        try:                                           # the first call is slow; do it before anyone is waiting
            vid = self._voices[0]["id"] if self._voices else "af_heart"
            with self._lock:
                self._models[quality].create("Hello.", voice=vid, speed=1.0, lang="en-us")
        except Exception:                              # noqa: BLE001
            pass

    def _boot(self):
        def rep(frac, msg):
            self.status, self.detail, self.progress = "downloading", msg, frac
        try:
            self._download(self.VOICES_FILE, rep)
            self._download(self.FILES["fast"], rep)
            self.status, self.detail = "starting", "Loading the voice engine…"
            k = self._load("fast")
            self._voices = sorted((describe_voice(v) for v in k.get_voices()), key=_rank)
            self.status, self.detail, self.progress = "ready", "", 1.0
            print("  Voice engine ready.")
            threading.Thread(target=self._warm, args=("fast",), daemon=True).start()
            threading.Thread(target=self.prepare_best, daemon=True).start()   # the full-quality model is the only one that matters: fetch/load it quietly now
        except Exception as e:             # noqa: BLE001
            self.status = "error"
            self.detail = (f"{type(e).__name__}: {e}. If you are offline, download {self.FILES['fast']} and "
                           f"{self.VOICES_FILE} from {BASE_URL} into the 'models' folder, then restart.")
            print("  Voice engine failed:", self.detail)

    def prepare_best(self):
        """Download (if needed) and load the full-quality model in the background."""
        if self.status != "ready":
            return False
        with self._best_lock:
            if self.best["status"] in ("downloading", "loading", "ready"):
                return True
            self.best = {"status": "downloading", "progress": 0.0, "detail": ""}
        def rep(frac, msg):
            self.best.update(status="downloading", progress=frac, detail=msg)
        try:
            self._download(self.FILES["best"], rep)
            self.best.update(status="loading", progress=1.0, detail="Loading the full-quality model…")
            self._load("best")
            self.best.update(status="ready", progress=1.0, detail="")
            threading.Thread(target=self._warm, args=("best",), daemon=True).start()
        except Exception as e:             # noqa: BLE001
            self.best.update(status="error", detail=f"{type(e).__name__}: {e}")
            print("  Full-quality model failed:", e)
        return True

    # ----- public
    def info(self):
        return {"engine": self.name, "status": self.status, "detail": self.detail, "progress": round(self.progress, 3),
                "mime": self.mime, "pitchNative": False, "emotions": emotion.profile_info(),
                "best": {**self.best, "progress": round(self.best["progress"], 3)}}

    def voices(self):
        return self._voices or []

    def has_voice(self, vid):
        return any(v["id"] == vid for v in self.voices())

    def design(self, a, b, mix, pitch, warm, bright, speed, text):
        """A brand-new voice: blend two Kokoro voices, shift the pitch (and with it the 'size' of the voice), shape the tone.
        Returns WAV bytes. The result also serves as the reference recording for the expressive voice."""
        if self.status != "ready":
            raise RuntimeError(self.detail or "The voice engine is still starting.")
        import numpy as np
        model = self._models.get("best") or self._models.get("fast")
        if not (self.has_voice(a) and self.has_voice(b)):
            raise RuntimeError("Unknown base voice.")
        mix = max(0.0, min(1.0, float(mix)))
        pitch = max(-6.0, min(6.0, float(pitch)))
        speed = max(0.6, min(1.5, float(speed)))
        va, vb = model.get_voice_style(a), model.get_voice_style(b)
        v = (np.asarray(va, dtype=np.float32) * (1 - mix) + np.asarray(vb, dtype=np.float32) * mix).astype(np.float32)
        rate = 2.0 ** (pitch / 12.0)
        with self._lock:
            samples, sr = model.create(text, voice=v, speed=max(0.5, min(2.0, speed / rate)), lang="en-us")
        x = np.asarray(samples, dtype=np.float32).reshape(-1)
        if abs(pitch) > 0.05:
            n = len(x)
            m = max(8, int(n / rate))
            x = np.interp(np.linspace(0, n - 1, m), np.arange(n), x).astype(np.float32)
        x = _eq(x, sr, float(warm), float(bright))
        pk = float(np.max(np.abs(x))) or 1.0
        x = x * min(1.0, 0.89 / pk)
        pcm = (np.clip(x, -1.0, 1.0) * 32767).astype("<i2")
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(pcm.tobytes())
        return buf.getvalue()

    def synth(self, text, voice, speed=1.0, emotion_id="natural", quality="fast", sentence=None, paragraph=None):
        """Return WAV bytes (mono, 24 kHz, 16-bit)."""
        if self.status != "ready":
            raise RuntimeError(self.detail or "The voice engine is still starting. Try again in a moment.")
        model = self._models.get("best" if quality == "best" else "fast")
        if model is None:
            raise RuntimeError("The full-quality model is not ready yet. Use Fast for now.")
        import numpy as np
        lang = LANGS.get(voice[:1], ("en-us", ""))[0]
        segs = emotion.shape(text, emotion_id)
        if not segs:
            raise RuntimeError("There is nothing readable in that text.")
        parts = []
        sr = SAMPLE_RATE
        manual = sentence is not None or paragraph is not None
        # Natural reading: a whole paragraph is spoken in one go, so the voice carries its intonation and its small breaths from
        # one sentence to the next, like a person reading aloud. Only when the pauses are set by hand does each sentence stand alone.
        groups, cur = [], []
        for s_ in segs:
            cur.append(s_)
            if not s_.text:
                continue
            if manual or s_.kind == "para" or s_.pause >= 0.6:
                groups.append(cur); cur = []
        if cur:
            groups.append(cur)
        with self._lock:
            for g in groups:
                texts = [x for x in g if x.text]
                if texts:
                    for x in texts:
                        x.text = speechprep.normalize(x.text) or x.text          # numbers, units, acronyms spoken properly
                    txt = " ".join(x.text for x in texts)
                    sp = sum(x.speed for x in texts) / len(texts) * speed
                    sp = max(emotion.MIN_SPEED, min(emotion.MAX_SPEED, sp))
                    samples, sr = model.create(txt, voice=voice, speed=sp, lang=lang)
                    a = prosody.trim_edges(np.asarray(samples, dtype=np.float32).reshape(-1), sr)
                    gain = sum(x.gain for x in texts) / len(texts)
                    if gain != 1.0:
                        a = a * np.float32(gain)
                    n = min(len(a) // 2, int(0.006 * sr))
                    if n > 1:                                   # tiny fades: no clicks at joins
                        ramp = np.linspace(0, 1, n, dtype=np.float32)
                        a[:n] *= ramp
                        a[-n:] *= ramp[::-1]
                    parts.append(a)
                last = g[-1]
                pause = last.pause
                if last.kind == "para" and paragraph is not None:
                    pause = paragraph
                elif last.kind == "sent" and sentence is not None:
                    pause = sentence
                gap = pause / max(0.5, speed)                    # pauses stretch with the speed setting
                if gap > 0 and g is not groups[-1]:
                    parts.append(np.zeros(int(gap * sr), dtype=np.float32))
        audio = np.concatenate(parts) if parts else np.zeros(1, dtype=np.float32)
        audio = audio + _room(len(audio), sr)                      # a live room is never digitally silent; dead silence between phrases sounds cut and pasted
        pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(sr)
            w.writeframes(pcm.tobytes())
        return buf.getvalue()
