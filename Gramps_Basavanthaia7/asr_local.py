"""
Accurate local transcription for Gramps Basavanthaia, using faster-whisper (MIT) with OpenAI Whisper models (MIT).
Runs on this computer (NVIDIA GPU if present, otherwise the CPU), is much more accurate and faster than the
in-browser engine, handles Hindi + English mixed speech, and streams results back as it goes.
"""
import json
import os
import queue
import threading
from pathlib import Path

import numpy as np
from flask import Blueprint, Response, jsonify, request

bp = Blueprint("asr", __name__)
ROOT = Path(os.environ.get("OSR_MODELS_DIR", Path(__file__).resolve().parent / "models")) / "whisper"

MODELS = [
    # id, faster-whisper name, label, approx size
    ("accurate", "large-v3-turbo", "Accurate — large-v3-turbo (best for Hindi, mixed speech)", "1.6 GB"),
]
NAME = {m[0]: m[1] for m in MODELS}
HINGLISH_PROMPT = ("Haan bhai, main kal office gaya tha lekin meeting cancel ho gayi thi. "
                   "So we decided to meet tomorrow, theek hai? Chalo, let's start the project.")
LANG_OK = {"auto", "hinglish", "hindi-deva"} | set(
    "en hi te ta kn ml mr bn gu pa ur es fr de pt it ar zh ja ko ru tr nl pl id vi th fa".split())

def _add_cuda_dll_dirs():
    """pip's nvidia-* packages keep cuBLAS/cuDNN DLLs under site-packages/nvidia/*/bin (or lib): make them findable."""
    import site
    import sys
    roots = [Path(p) for p in site.getsitepackages() + [site.getusersitepackages()]] + [Path(sys.prefix) / "Lib" / "site-packages"]
    for r in roots:
        for sub in ("bin", "lib"):
            for d in (r / "nvidia").glob(f"*/{sub}") if (r / "nvidia").is_dir() else []:
                try:
                    os.environ["PATH"] = str(d) + os.pathsep + os.environ.get("PATH", "")
                    if hasattr(os, "add_dll_directory"):
                        os.add_dll_directory(str(d))
                except OSError:
                    pass


_add_cuda_dll_dirs()
_force_cpu = False
_lock = threading.Lock()          # one transcription at a time
_models = {}


def _have():
    try:
        import faster_whisper  # noqa: F401
        return True
    except Exception:
        return False


def _device():
    if _force_cpu:
        return "cpu", "int8"
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda", "float16"
    except Exception:
        pass
    return "cpu", "int8"


def _repo(name):
    try:
        from faster_whisper.utils import _MODELS
        return _MODELS[name]
    except Exception:
        return f"Systran/faster-whisper-{name}"


def _ready(name):
    snaps = ROOT / ("models--" + _repo(name).replace("/", "--")) / "snapshots"
    return snaps.is_dir() and any((p / "model.bin").exists() for p in snaps.iterdir())


def _download(name, emit):
    """Download with byte progress (falls back to a silent download inside WhisperModel)."""
    try:
        from huggingface_hub import snapshot_download
        from huggingface_hub.utils import tqdm as hf_tqdm
    except Exception:
        return

    class Prog(hf_tqdm):
        def update(self, n=1):
            r = super().update(n)
            if self.total and self.total > 1_000_000:
                emit({"type": "progress", "frac": min(1, self.n / self.total), "loaded": self.n, "total": self.total, "phase": "download"})
            return r

    snapshot_download(_repo(name), cache_dir=str(ROOT), tqdm_class=Prog,
                      allow_patterns=["config.json", "preprocessor_config.json", "model.bin", "tokenizer.json", "vocabulary.*"])


def _load(name, emit):
    from faster_whisper import WhisperModel
    dev, ct = _device()
    key = (name, dev)
    if key in _models:
        return _models[key]
    ROOT.mkdir(parents=True, exist_ok=True)
    if not _ready(name):
        emit({"type": "status", "text": "Downloading the speech model (first time only)…"})
        _download(name, emit)
    emit({"type": "status", "text": "Loading the speech model…"})
    m = WhisperModel(name, device=dev, compute_type=ct, download_root=str(ROOT), cpu_threads=max(1, (os.cpu_count() or 4) - 1))
    _models.clear()               # keep only one big model in memory
    _models[key] = m
    return m


def prefetch(delay=25):
    """Quietly fetch the accurate speech model in the background (after the voices have loaded), so the first
    transcription never waits for a 1.6 GB download. Failures are ignored: it is simply fetched on first use instead."""
    def run():
        import time
        time.sleep(delay)
        try:
            if _have() and not _ready(NAME["accurate"]):
                print("[background] getting the accurate speech model so it is ready when you need it…")
                _download(NAME["accurate"], lambda m: None)
        except Exception as e:
            print("[background] speech model download skipped:", str(e)[:120])
    threading.Thread(target=run, daemon=True).start()


@bp.get("/asr/info")
def info():
    if not _have():
        return jsonify(available=False)
    dev, _ = _device()
    return jsonify(available=True, device=dev,
                   models=[{"id": i, "label": lab, "size": size, "ready": _ready(n)} for i, n, lab, size in MODELS])


def _words_from(seg):
    out = []
    for w in (seg.words or []):
        t = w.word.strip()
        if t:
            out.append({"t": t, "s": round(float(w.start), 3), "e": round(float(w.end), 3)})
    return out


def _run(q, audio, duration, model_id, lang):
    model = _load(NAME[model_id], q.put)
    opts = dict(beam_size=5, word_timestamps=True, vad_filter=True,
                vad_parameters=dict(min_silence_duration_ms=450, speech_pad_ms=220),
                condition_on_previous_text=False, compression_ratio_threshold=2.4,
                no_speech_threshold=0.6, log_prob_threshold=-1.0)
    if lang == "auto":
        opts["multilingual"] = True                # re-detects the language through the file: mixed speech
    elif lang == "hinglish":
        opts.update(language="hi", initial_prompt=HINGLISH_PROMPT)      # Hindi + English, in Roman letters
    elif lang == "hindi-deva":
        opts.update(language="hi")                                      # Hindi + English, Hindi script
    else:
        opts["language"] = lang
    q.put({"type": "status", "text": "Transcribing…"})
    try:
        segs, _info = model.transcribe(audio, **opts)
    except TypeError:                              # older faster-whisper without `multilingual`
        opts.pop("multilingual", None)
        segs, _info = model.transcribe(audio, **opts)
    for seg in segs:                               # the GPU libraries are only really needed once this starts
        if q.cancelled:
            break
        ws = _words_from(seg)
        if ws:
            q.put({"type": "words", "words": ws, "frac": min(1.0, seg.end / duration) if duration else 1.0})


@bp.post("/asr")
def asr():
    if not _have():
        return jsonify(error="The accurate engine is not installed."), 501
    model_id = request.args.get("model", "accurate")
    lang = request.args.get("language", "auto")
    if model_id not in NAME or lang not in LANG_OK:
        return jsonify(error="Unknown model or language."), 400
    raw = request.get_data()
    if len(raw) < 3200:
        return jsonify(error="That recording is too short."), 400
    audio = np.frombuffer(raw[: len(raw) // 2 * 2], dtype="<i2").astype(np.float32) / 32768.0
    duration = len(audio) / 16000.0
    if not _lock.acquire(blocking=False):
        return jsonify(error="Another transcription is still running. Wait for it to finish."), 409

    q = queue.Queue()

    def work():
        global _force_cpu
        try:
            for attempt in (0, 1):
                try:
                    _run(q, audio, duration, model_id, lang)
                    break
                except Exception as e:
                    msg = str(e).lower()
                    gpu_problem = any(k in msg for k in ("cublas", "cudnn", "cuda", "dll", "cufft", "out of memory", "libcu"))
                    if attempt == 0 and gpu_problem and _device()[0] == "cuda":
                        _force_cpu = True                  # the graphics card could not be used: carry on with the processor
                        _models.clear()
                        q.put({"type": "status", "text": "The graphics card could not be used — continuing on the processor (slower)…"})
                        continue
                    raise
            q.put({"type": "done"})
        except Exception as e:                         # shown to the user
            q.put({"type": "error", "message": f"The accurate engine failed: {e}"})
        finally:
            q.put(None)
            _lock.release()

    q.cancelled = False
    threading.Thread(target=work, daemon=True).start()

    def stream():
        try:
            while True:
                try:
                    item = q.get(timeout=10)
                except queue.Empty:
                    yield "\n"                          # keep-alive while the model loads
                    continue
                if item is None:
                    return
                yield json.dumps(item, ensure_ascii=False) + "\n"
        finally:
            q.cancelled = True                          # browser went away or pressed Cancel

    return Response(stream(), mimetype="application/x-ndjson", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})
