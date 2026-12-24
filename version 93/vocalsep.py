"""
Music & Vocal separator using Deezer's Spleeter 2-stems model (MIT), run with onnxruntime on this computer.

The model files are the ONNX export published by the sherpa-onnx project. They are fetched once, on the first separation
(about 35 MB), checked against a fixed SHA-256 and kept in models/spleeter. Spleeter's own network masks only the range
below 11 kHz; the masks are extended to the full band here, and music = original - vocals, so nothing is lost.
"""
import hashlib
import os
import shutil
import struct
import subprocess
import tarfile
import threading
import time
import uuid
from pathlib import Path

import numpy as np
from flask import Blueprint, jsonify, request, send_file

bp = Blueprint("vocalsep", __name__)

BASE = Path(__file__).resolve().parent
MODEL_DIR = Path(os.environ.get("OSR_MODELS_DIR", BASE / "models")) / "spleeter"
WORK = BASE / "cache" / "separate"
URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/source-separation-models/sherpa-onnx-spleeter-2stems-fp16.tar.bz2"
SHA256 = "d54561979bd2e08a51e7dbd99ac36bb47564e089eefd403636dbca93e811bba2"
FILES = ("vocals.fp16.onnx", "accompaniment.fp16.onnx")

SR, N, HOP, BINS, SEG = 44100, 4096, 1024, 1024, 512
MAX_SECONDS = 20 * 60
MAX_BYTES = 500 * 1024 * 1024
CREATE = getattr(subprocess, "CREATE_NO_WINDOW", 0)
WINDOW = (0.5 - 0.5 * np.cos(2 * np.pi * np.arange(N) / N)).astype(np.float32)

_model_lock = threading.Lock()
_sessions = None
_slots = threading.Semaphore(3)            # three songs at once; further ones wait their turn
_jobs = {}
_jobs_lock = threading.Lock()


class Cancelled(Exception):
    pass


# --------------------------------------------------------------------------- model

def _download(job):
    import requests
    MODEL_DIR.mkdir(parents=True, exist_ok=True)
    tmp = MODEL_DIR / "download.part"
    digest = hashlib.sha256()
    with requests.get(URL, stream=True, timeout=(20, 60)) as r:
        r.raise_for_status()
        total, got = int(r.headers.get("content-length") or 0), 0
        with open(tmp, "wb") as f:
            for block in r.iter_content(1 << 16):
                if job.get("cancel"):
                    raise Cancelled()
                f.write(block)
                digest.update(block)
                got += len(block)
                if total:
                    job.update(state="model", progress=got / total)
    if digest.hexdigest() != SHA256:
        tmp.unlink(missing_ok=True)
        raise RuntimeError("The model download was damaged. Press Separate again.")
    with tarfile.open(tmp, "r:bz2") as tar:
        for member in tar.getmembers():
            name = Path(member.name).name
            if name in FILES and member.isfile():
                part = MODEL_DIR / (name + ".part")
                with tar.extractfile(member) as src, open(part, "wb") as dst:
                    shutil.copyfileobj(src, dst)
                part.replace(MODEL_DIR / name)
    tmp.unlink(missing_ok=True)


def _models(job):
    global _sessions
    with _model_lock:
        if _sessions is None:
            if not all((MODEL_DIR / f).is_file() for f in FILES):
                job.update(state="model", progress=0.0)
                try:
                    _download(job)
                except (Cancelled, RuntimeError):
                    raise
                except Exception as e:
                    raise RuntimeError("Could not download the separation model. Check the internet connection and try again.") from e
            import onnxruntime as ort
            opts = ort.SessionOptions()
            opts.log_severity_level = 3
            _sessions = tuple(ort.InferenceSession(str(MODEL_DIR / f), sess_options=opts, providers=["CPUExecutionProvider"]) for f in FILES)
        return _sessions


# --------------------------------------------------------------------------- audio

def _ffmpeg():
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception as e:
        raise RuntimeError("FFmpeg is missing. Run run.bat /update once.") from e


def decode(path):
    """Any audio or video file -> float32 array [samples, 2] at 44.1 kHz."""
    cmd = [_ffmpeg(), "-v", "error", "-nostdin", "-i", str(path), "-map", "0:a:0", "-t", str(MAX_SECONDS + 1),
           "-ac", "2", "-ar", str(SR), "-f", "f32le", "-"]
    r = subprocess.run(cmd, capture_output=True, creationflags=CREATE)
    audio = np.frombuffer(r.stdout[: len(r.stdout) // 8 * 8], dtype=np.float32).reshape(-1, 2)
    if r.returncode != 0 or not len(audio):
        raise RuntimeError("Could not read sound from this file.")
    if len(audio) > MAX_SECONDS * SR:
        raise RuntimeError(f"Songs up to {MAX_SECONDS // 60} minutes can be separated. Cut this file first.")
    return np.nan_to_num(audio.copy())


def split(audio, sessions, job):
    """Return the vocal stem of audio [samples, 2]. Works in 12-second blocks, so memory stays small."""
    length = len(audio)
    lead = N - HOP                                   # every real sample is covered by four frames
    frames = (length + lead + HOP - 1) // HOP
    padded = np.zeros(((frames - 1) * HOP + N, 2), np.float32)
    padded[lead: lead + length] = audio
    out = np.zeros_like(padded)
    norm = np.zeros(len(padded), np.float32)
    square = WINDOW * WINDOW
    for start in range(0, frames, SEG):
        if job.get("cancel"):
            raise Cancelled()
        count = min(SEG, frames - start)
        index = (np.arange(start, start + count)[:, None] * HOP) + np.arange(N)[None, :]
        spec = np.fft.rfft(padded[index] * WINDOW[None, :, None], axis=1).astype(np.complex64)      # [frames, 2049, 2]
        mag = np.zeros((2, 1, SEG, BINS), np.float32)
        mag[:, 0, :count] = np.abs(spec[:, :BINS]).transpose(2, 0, 1)
        v, a = (s.run(None, {s.get_inputs()[0].name: mag})[0][:, 0, :count] for s in sessions)     # [2, frames, 1024]
        mask = (v ** 2 + 5e-11) / (v ** 2 + a ** 2 + 1e-10)
        mask = mask.transpose(1, 2, 0).astype(np.float32)                                            # [frames, 1024, 2]
        high = mask[:, 700:].mean(axis=1, keepdims=True)                                              # above 11 kHz
        high = np.repeat(high, spec.shape[1] - BINS, axis=1)
        wave = np.fft.irfft(spec * np.concatenate([mask, high], axis=1), n=N, axis=1).astype(np.float32)
        wave *= WINDOW[None, :, None]
        for i in range(count):
            p = (start + i) * HOP
            out[p: p + N] += wave[i]
            norm[p: p + N] += square
        job.update(state="running", progress=min(1.0, (start + count) / frames))
    return out[lead: lead + length] / np.maximum(norm[lead: lead + length], 1e-8)[:, None]


def write_wav(path, audio):
    """32-bit float stereo WAV: the stems are stored exactly, with no clipping."""
    data = np.ascontiguousarray(audio, dtype="<f4")
    with open(path, "wb") as f:
        f.write(b"RIFF" + struct.pack("<I", 36 + data.nbytes) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 3, 2, SR, SR * 8, 8, 32))
        f.write(b"data" + struct.pack("<I", data.nbytes))
        f.write(memoryview(data).cast("B"))


# --------------------------------------------------------------------------- jobs

def _run(job_id, source):
    job = _jobs[job_id]
    folder = source.parent
    got = False
    try:
        while not got:
            got = _slots.acquire(timeout=0.5)
            if job.get("cancel"):
                raise Cancelled()
        sessions = _models(job)
        job.update(state="running", progress=0.0)
        audio = decode(source)
        vocals = split(audio, sessions, job)
        write_wav(folder / "vocals.wav", vocals)
        audio -= vocals
        write_wav(folder / "music.wav", audio)
        job.update(state="done", progress=1.0)
    except Cancelled:
        job.update(state="cancelled")
    except MemoryError:
        job.update(state="error", error="Not enough memory for this song. Close other programs or cut it shorter.")
    except Exception as e:
        job.update(state="error", error=str(e) or "Separation failed.")
    finally:
        if got:
            _slots.release()
        source.unlink(missing_ok=True)
        if job["state"] != "done":
            shutil.rmtree(folder, ignore_errors=True)


def _sweep():
    """Finished stems are only needed until the page has fetched them."""
    limit = time.time() - 3600
    with _jobs_lock:
        for jid, job in list(_jobs.items()):
            if job["made"] < limit and job["state"] in ("done", "error", "cancelled"):
                _jobs.pop(jid)
        live = set(_jobs)
    if WORK.is_dir():
        for folder in WORK.iterdir():
            try:
                if folder.name not in live and folder.stat().st_mtime < limit:
                    shutil.rmtree(folder, ignore_errors=True)
            except OSError:
                pass


def _ours():
    return request.headers.get("Sec-Fetch-Site") in (None, "same-origin", "none")


@bp.route("/separate", methods=["POST"])
def start():
    if not _ours():
        return "", 403
    upload = request.files.get("file")
    if not upload:
        return jsonify({"error": "No file received."}), 400
    if (request.content_length or 0) > MAX_BYTES:
        return jsonify({"error": "That file is too large."}), 413
    _sweep()
    job_id = uuid.uuid4().hex
    folder = WORK / job_id
    folder.mkdir(parents=True, exist_ok=True)
    source = folder / "input.bin"
    upload.save(source)
    with _jobs_lock:
        _jobs[job_id] = {"state": "queued", "progress": 0.0, "made": time.time()}
    threading.Thread(target=_run, args=(job_id, source), daemon=True).start()
    return jsonify({"id": job_id})


@bp.route("/separate/<job_id>")
def status(job_id):
    job = _jobs.get(job_id)
    if not job:
        return jsonify({"error": "This separation is no longer available."}), 404
    return jsonify({k: job[k] for k in ("state", "progress", "error") if k in job})


@bp.route("/separate/<job_id>/<stem>")
def stem_file(job_id, stem):
    job = _jobs.get(job_id)
    if not job or job["state"] != "done" or stem not in ("vocals", "music"):
        return "Not found", 404
    return send_file(WORK / job_id / f"{stem}.wav", mimetype="audio/wav")


@bp.route("/separate/<job_id>", methods=["DELETE"])
def drop(job_id):
    if not _ours():
        return "", 403
    job = _jobs.get(job_id)
    if job:
        job["cancel"] = True
        if job["state"] == "done":
            shutil.rmtree(WORK / job_id, ignore_errors=True)
            with _jobs_lock:
                _jobs.pop(job_id, None)
    return "", 204
