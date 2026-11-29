"""Studio voice: VoxCPM2 (openbmb, Apache-2.0, 2B, 48 kHz, 30 languages incl. German, French, Arabic, Portuguese, Spanish, English).

It runs in its own helper process (.venv-v). The standard voices stay the instant fallback: if the studio voice is not installed,
still downloading, or fails, nothing breaks. Every voice in the list is the studio voice speaking with that voice's timbre:
a short reference recording is made once with the standard voice and VoxCPM2 clones its character into any of the languages.
"""
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path

import numpy as np

import emotion
import prosody
from local_tts import _room

BASE = Path(__file__).resolve().parent
CACHE = BASE / "models" / "vox"
REFS = BASE / "models" / "vox_refs"
VENV = BASE / ".venv-v"
PY = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
MARK = VENV / ".ready"
EXPECT_BYTES = 5.2e9
CREATE = getattr(subprocess, "CREATE_NO_WINDOW", 0)

REF_TEXT = ("Every evening, my grandfather would sit by the window and tell me stories about the village where he grew up. "
            "He never raised his voice, and every word felt like a small lamp being lit in a dark room.")

STYLE = {   # delivery styles as short spoken-direction hints in front of the text (VoxCPM2 understands them)
    "natural": "", "warm": "warm, friendly, unhurried", "cheerful": "bright, cheerful", "excited": "excited, energetic, fast",
    "dramatic": "dramatic, with suspense, slower", "angry": "intense, forceful", "calm": "calm, relaxed, slow",
    "gentle": "soft, gentle, intimate", "serious": "serious, steady, authoritative", "sad": "sad, subdued, slow",
    "storyteller": "a captivating storyteller, expressive, natural pauses",
}


class Studio:
    def __init__(self, kokoro):
        self.kokoro = kokoro
        self.proc = None
        self.lock = threading.Lock()                 # one generation at a time on the GPU
        self.cv = threading.Condition()
        self.replies = {}
        self.events = []
        self.sr = 48000
        self.status = {"status": "off", "progress": 0.0, "detail": ""}   # off | idle | downloading | loading | ready | error
        self._starting = False
        self._n = 0
        self.log = []
        self.last_took = None
        self.refresh()

    # ------------------------------------------------------------------ state
    def installed(self):
        return MARK.exists() and PY.exists()

    def refresh(self):
        if self.status["status"] in ("downloading", "loading", "ready", "error"):
            return
        self.status = {"status": "idle" if self.installed() else "off", "progress": 0.0,
                       "detail": "" if self.installed() else "The studio voice is installed by run.bat."}

    def info(self):
        self.refresh()
        return {**self.status, "progress": round(self.status["progress"], 3), "last_seconds": self.last_took}

    def ready(self):
        return self.status["status"] == "ready" and self.proc is not None and self.proc.poll() is None

    # ------------------------------------------------------------------ process
    def _reader(self, proc):
        try:
            for line in proc.stdout:
                line = line.strip()
                if not line.startswith("{"):
                    continue
                try:
                    m = json.loads(line)
                except ValueError:
                    continue
                with self.cv:
                    if "id" in m and m["id"] is not None:
                        self.replies[m["id"]] = m
                    else:
                        self.events.append(m)
                    self.cv.notify_all()
        finally:
            with self.cv:
                self.cv.notify_all()

    def _drain_err(self, proc):
        try:
            for line in proc.stderr:
                self.log.append(line.rstrip())
                del self.log[:-60]
        except Exception:
            pass

    def _send(self, obj):
        self.proc.stdin.write(json.dumps(obj) + "\n")
        self.proc.stdin.flush()

    def _ask(self, obj, timeout):
        self._n += 1
        obj["id"] = self._n
        self._send(obj)
        end = time.time() + timeout
        with self.cv:
            while obj["id"] not in self.replies:
                if self.proc.poll() is not None:
                    raise RuntimeError("The studio voice process stopped. " + " | ".join(self.log[-2:]))
                left = end - time.time()
                if left <= 0:
                    raise TimeoutError("The studio voice took too long.")
                self.cv.wait(min(left, 1.0))
            return self.replies.pop(obj["id"])

    def start(self):
        """Download (first time) and load the studio voice in the background. Safe to call again."""
        if not self.installed() or self._starting or self.status["status"] in ("downloading", "loading", "ready"):
            return
        self._starting = True
        threading.Thread(target=self._boot, daemon=True).start()

    def _boot(self):
        try:
            CACHE.mkdir(parents=True, exist_ok=True)
            self.proc = subprocess.Popen([str(PY), "-u", str(BASE / "vox_worker.py"), str(CACHE)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                         stderr=subprocess.PIPE, text=True, encoding="utf-8", errors="replace", creationflags=CREATE, cwd=str(BASE))
            threading.Thread(target=self._reader, args=(self.proc,), daemon=True).start()
            threading.Thread(target=self._drain_err, args=(self.proc,), daemon=True).start()
            self.status = {"status": "downloading", "progress": 0.0, "detail": "Fetching the studio voice (one time, about 5 GB)…"}
            stop = threading.Event()

            def watch():                               # progress from the size of the cache folder
                while not stop.is_set():
                    size = sum(f.stat().st_size for f in CACHE.rglob("*") if f.is_file()) if CACHE.exists() else 0
                    if self.status["status"] == "downloading":
                        self.status["progress"] = min(0.99, size / EXPECT_BYTES)
                    time.sleep(1.5)
            threading.Thread(target=watch, daemon=True).start()
            try:
                r = self._ask({"cmd": "load"}, timeout=3 * 3600)
            finally:
                stop.set()
            if not r.get("ok"):
                raise RuntimeError(r.get("error", "could not start"))
            self.sr = int(r.get("sr", 48000))
            self.status = {"status": "ready", "progress": 1.0, "detail": ""}
        except Exception as e:
            self.status = {"status": "error", "progress": 0.0, "detail": f"{e}"[:300]}
            try:
                if self.proc and self.proc.poll() is None:
                    self.proc.kill()
            except Exception:
                pass
        finally:
            self._starting = False

    # ------------------------------------------------------------------ voice reference
    def _ref(self, voice_id):
        REFS.mkdir(parents=True, exist_ok=True)
        p = REFS / (re.sub(r"[^A-Za-z0-9_-]", "_", voice_id) + ".wav")
        if not p.exists():
            data = self.kokoro.synth(REF_TEXT, voice_id, 1.0, "natural", "best")
            p.write_bytes(data)
        return str(p)

    # ------------------------------------------------------------------ speaking
    @staticmethod
    def _pace(speed):
        """Speed is asked of the voice while it is being created (a spoken direction), never applied to finished audio."""
        if speed >= 1.6: return "very fast pace, rapid speech"
        if speed >= 1.3: return "fast pace, quick speech"
        if speed >= 1.12: return "brisk pace"
        if speed <= 0.6: return "very slow pace, each word drawn out"
        if speed <= 0.78: return "slow pace, deliberate"
        if speed <= 0.9: return "slightly slow, unhurried pace"
        return ""

    def _speak(self, text, ref, style, speed=1.0):
        hint = ", ".join(x for x in (STYLE.get(style, ""), self._pace(speed)) if x)
        prompt = f"({hint}){text}" if hint else text
        fd, out = tempfile.mkstemp(suffix=".wav", prefix="studio_")
        os.close(fd)
        try:
            with self.lock:
                r = self._ask({"cmd": "gen", "text": prompt, "ref": ref, "out": out, "cfg": 2.0, "steps": 10}, timeout=600)
            if not r.get("ok"):
                raise RuntimeError(r.get("error", "generation failed"))
            self.last_took = round(r.get("took", 0), 2)
            with wave.open(out) as w:
                sr = w.getframerate()
                x = np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768.0
            return x, sr
        finally:
            try:
                os.unlink(out)
            except OSError:
                pass

    @staticmethod
    def _split(text, limit=330):
        """Sentences packed into pieces of at most `limit` characters; a long sentence is cut at commas."""
        sents = [s.strip() for s in re.split(r"(?<=[.!?…؟。])\s+", text) if s.strip()]
        out, cur = [], ""
        for s in sents:
            while len(s) > limit:
                cut = max(s.rfind(", ", 0, limit), s.rfind("، ", 0, limit), s.rfind("; ", 0, limit), s.rfind(" ", 0, limit))
                cut = cut if cut > limit * 0.4 else limit
                if cur:
                    out.append(cur); cur = ""
                out.append(s[:cut + 1].strip()); s = s[cut + 1:].strip()
            if cur and len(cur) + 1 + len(s) > limit:
                out.append(cur); cur = s
            else:
                cur = f"{cur} {s}".strip()
        if cur:
            out.append(cur)
        return out

    def synth(self, text, voice, speed=1.0, emotion_id="natural", sentence=None, paragraph=None):
        if not self.ready():
            raise RuntimeError("The studio voice is not ready.")
        segs = emotion.shape(text, emotion_id)
        ref = self._ref(voice)
        groups, cur = [], []
        for s_ in segs:                                   # same grouping as the standard voices: a paragraph at a time
            cur.append(s_)
            if not s_.text:
                continue
            if sentence is not None or paragraph is not None or s_.kind == "para" or s_.pause >= 0.6:
                groups.append(cur); cur = []
        if cur:
            groups.append(cur)
        parts, sr = [], self.sr
        for g in groups:
            txt = " ".join(x.text for x in g if x.text)
            if txt:
                for piece in self._split(txt):
                    x, sr = self._speak(piece, ref, emotion_id, speed)
                    x = prosody.trim_edges(x, sr, keep=0.05)
                    n = min(len(x) // 2, int(0.01 * sr))
                    if n > 1:
                        ramp = np.linspace(0, 1, n, dtype=np.float32); x[:n] *= ramp; x[-n:] *= ramp[::-1]
                    parts.append(x)
                    parts.append(np.zeros(int(0.12 * sr), dtype=np.float32))      # a breath between pieces of one paragraph
                if parts:
                    parts.pop()
            last = g[-1]
            pause = last.pause
            if last.kind == "para" and paragraph is not None:
                pause = paragraph
            elif last.kind == "sent" and sentence is not None:
                pause = sentence
            if g is not groups[-1] and pause > 0:
                parts.append(np.zeros(int(pause * 0.9 * sr), dtype=np.float32))
        audio = np.concatenate(parts) if parts else np.zeros(1, dtype=np.float32)
        audio = audio + _room(len(audio), sr)
        pcm = (np.clip(audio, -1.0, 1.0) * 32767).astype("<i2")
        buf = io.BytesIO()
        with wave.open(buf, "wb") as w:
            w.setnchannels(1); w.setsampwidth(2); w.setframerate(sr); w.writeframes(pcm.tobytes())
        return buf.getvalue()
