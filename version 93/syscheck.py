"""System check: what this computer can do, what is installed, and how to fix what is not."""
import ctypes
import os
import platform
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

from flask import Blueprint, jsonify, request

bp = Blueprint("syscheck", __name__)
BASE = Path(__file__).resolve().parent
MODELS = Path(os.environ.get("OSR_MODELS_DIR", BASE / "models"))


def _ram_gb():
    try:
        if os.name == "nt":
            class MS(ctypes.Structure):
                _fields_ = [("l", ctypes.c_ulong), ("m", ctypes.c_ulong), ("total", ctypes.c_ulonglong), ("avail", ctypes.c_ulonglong),
                            ("a", ctypes.c_ulonglong), ("b", ctypes.c_ulonglong), ("c", ctypes.c_ulonglong), ("d", ctypes.c_ulonglong), ("e", ctypes.c_ulonglong)]
            m = MS()
            m.l = ctypes.sizeof(MS)
            ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(m))
            return m.total / 2 ** 30
        return os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE") / 2 ** 30
    except Exception:
        return None


def _run(cmd, timeout=12):
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
        return r.returncode, (r.stdout or "") + (r.stderr or "")
    except Exception as e:
        return 1, str(e)


def _size(p):
    total = 0
    try:
        for f in Path(p).rglob("*"):
            if f.is_file():
                try:
                    total += f.stat().st_size
                except OSError:
                    pass
    except OSError:
        pass
    return total


def item(label, status, detail, fix=""):
    return {"label": label, "status": status, "detail": detail, "fix": fix}


@bp.get("/system")
def system():
    out = []
    try:
        build = (BASE / "VERSION.txt").read_text(encoding="utf-8").strip()
    except OSError:
        build = "unknown (an old copy: extract the latest zip over this folder)"
    out.append(item("App version", "ok" if not build.startswith("unknown") else "warn", build, "" if not build.startswith("unknown") else "Some fixes are missing."))
    missing = [f for f in ("speechprep.py", "prosody.py", "video_app.py", "yt_analyzer.py", "musicgen.py", "humansong.py", "merger.py", "compare.py", "fishtts.py", "interp.py") if not (BASE / f).exists()]
    if missing:
        out.append(item("App files", "bad", "Missing: " + ", ".join(missing), "Extract the latest zip over this folder and overwrite everything."))
    try:
        from fishtts import Fish, MODEL as _FISH_MODEL
        _f = Fish()
        out.append(item("Voice engine (Fish Audio)", "ok" if _f.enabled() else "bad",
                        f"API key configured · model {_FISH_MODEL}" if _f.enabled() else "Missing fish_key.txt",
                        "" if _f.enabled() else "Add your Fish Audio API key to fish_key.txt."))
    except Exception as _fe:
        out.append(item("Voice engine (Fish Audio)", "bad", str(_fe)))
    out.append(item("Operating system", "ok", f"{platform.system()} {platform.release()} ({platform.machine()})"))
    v = sys.version_info
    out.append(item("Python (main app)", "ok" if (3, 10) <= v[:2] <= (3, 13) else "warn", f"Python {v.major}.{v.minor}.{v.micro}",
                    "" if (3, 10) <= v[:2] <= (3, 13) else "Python 3.10 to 3.13 is best supported."))
    ram = _ram_gb()
    if ram:
        out.append(item("Memory", "ok" if ram >= 12 else "warn", f"{ram:.1f} GB", "" if ram >= 12 else "8 GB or more is comfortable."))
    MODELS.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(MODELS).free / 2 ** 30
    out.append(item("Disk space", "ok" if free >= 10 else "warn", f"{free:.1f} GB free where models are stored", "" if free >= 10 else "Free up space: the voice models are several GB."))

    code, txt = _run(["nvidia-smi", "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"])
    if code == 0 and txt.strip():
        out.append(item("Graphics card", "ok", txt.strip().splitlines()[0]))
    else:
        out.append(item("Graphics card", "warn", "No NVIDIA card found", "Everything still works on the processor, but the transcriber is slower."))

    try:
        import faster_whisper  # noqa: F401
        try:
            import ctranslate2
            n = ctranslate2.get_cuda_device_count()
        except Exception:
            n = 0
        out.append(item("Accurate transcriber", "ok", f"faster-whisper installed · {'graphics card' if n else 'processor'}"))
    except Exception:
        out.append(item("Accurate transcriber", "warn", "Not installed", "Run run.bat again."))

    comps = []
    for mod, name in (("yt_dlp", "yt-dlp"), ("youtube_transcript_api", "transcripts"), ("docx", "Word files"), ("imageio_ffmpeg", "ffmpeg")):
        try:
            __import__(mod)
        except Exception:
            comps.append(name)
    out.append(item("YouTube analyzer", "ok" if not comps else "warn", "All components installed" if not comps else "Missing: " + ", ".join(comps),
                    "" if not comps else "Run run.bat again; it installs them once."))
    try:
        req = urllib.request.Request("https://huggingface.co", method="HEAD")
        urllib.request.urlopen(req, timeout=5)
        out.append(item("Internet (model downloads)", "ok", "huggingface.co reachable"))
    except Exception:
        out.append(item("Internet (model downloads)", "warn", "huggingface.co not reachable", "Only needed the first time a model is downloaded."))

    models = []
    for d in sorted(MODELS.glob("whisper/models--*")):
        models.append({"id": "whisper:" + d.name, "name": d.name.replace("models--", "").replace("--", "/"), "bytes": _size(d), "kind": "Transcription"})
    for d in sorted(MODELS.glob("hf/hub/models--*")):
        models.append({"id": "hf:" + d.name, "name": d.name.replace("models--", "").replace("--", "/"), "bytes": _size(d), "kind": "Expressive voice"})
    for f in sorted(MODELS.glob("*.onnx")) + sorted(MODELS.glob("*.bin")):
        models.append({"id": "", "name": f.name, "bytes": f.stat().st_size, "kind": "Standard voices"})
    refs = MODELS / "refs"
    if refs.exists():
        models.append({"id": "", "name": f"{len(list(refs.glob('*.wav')))} saved voices", "bytes": _size(refs), "kind": "Your voices"})
    return jsonify(items=out, models=models, folder=str(MODELS))


@bp.post("/models/delete")
def delete_model():
    """Free disk space: only transcription and expressive-voice model folders can be removed, and they download again when needed."""
    mid = str((request.get_json(silent=True) or {}).get("id", ""))
    kind, _, name = mid.partition(":")
    if not name.startswith("models--") or "/" in name or "\\" in name or ".." in name:
        return jsonify(error="Not allowed."), 400
    root = {"whisper": MODELS / "whisper", "hf": MODELS / "hf" / "hub"}.get(kind)
    if not root or not (root / name).is_dir():
        return jsonify(error="Not found."), 404
    shutil.rmtree(root / name, ignore_errors=True)
    return jsonify(ok=True)
