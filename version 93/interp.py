"""Smooth to 60 fps (video site). Frame interpolation with RIFE through Video2X (k4yt3x/video2x, AGPL-3.0), run on the graphics card.
Video2X is a separate program that is downloaded once from its official releases into the "engines" folder; nothing is bundled.

Routes:
  GET  /interp/info            {ready, installing, progress, message, platform_ok}
  POST /interp/install         starts the one-time download
  POST /interp/start           multipart: video -> {id}
  GET  /interp/status/<id>     {state, progress, message, how, took, fps_in, fps_out}
  GET  /interp/file/<id>       the finished file (?dl=1 to download)
  POST /interp/cancel/<id>
"""
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zipfile
from pathlib import Path
from urllib.request import Request, urlopen

from flask import Blueprint, jsonify, request, send_file

from merger import CREATE, VID_EXT, find_ffmpeg, has_nvenc

bp = Blueprint("interp", __name__)
BASE = Path(__file__).resolve().parent
ENGINE_DIR = BASE / "engines" / "video2x"
URL = os.environ.get("GRAMPS_V2X_URL") or "https://github.com/k4yt3x/video2x/releases/latest/download/video2x-windows-amd64.zip"
MODEL = "rife-v4.26"
TARGET = 60
JOBS, LOCK = {}, threading.Lock()
INSTALL = {"state": "idle", "progress": 0.0, "message": ""}


def find_engine():
    for name in ("video2x.exe", "video2x"):
        for p in ENGINE_DIR.rglob(name) if ENGINE_DIR.exists() else []:
            if p.is_file():
                return p
    return None


def _fps_of(ff, path):
    try:
        r = subprocess.run([ff, "-hide_banner", "-i", str(path)], capture_output=True, text=True, timeout=30, creationflags=CREATE)
        m = re.search(r"(\d+(?:\.\d+)?)\s*fps", r.stderr or "")
        return float(m.group(1)) if m else None
    except Exception:
        return None


@bp.get("/interp/info")
def info():
    ok = sys.platform.startswith("win") or bool(find_engine()) or bool(os.environ.get("GRAMPS_V2X_URL"))
    return jsonify(ready=bool(find_engine()), installing=INSTALL["state"] == "working", state=INSTALL["state"], progress=round(INSTALL["progress"], 3),
                   message=INSTALL["message"], platform_ok=ok, ffmpeg=bool(find_ffmpeg()))


def _install():
    try:
        INSTALL.update(state="working", progress=0.0, message="Downloading the smoothing engine…")
        ENGINE_DIR.parent.mkdir(parents=True, exist_ok=True)
        tmp = Path(tempfile.mkdtemp(prefix="gramps-v2x-"))
        z = tmp / "v2x.zip"
        with urlopen(Request(URL, headers={"User-Agent": "gramps"}), timeout=60) as r, open(z, "wb") as f:
            total = int(r.headers.get("Content-Length") or 0)
            got = 0
            while True:
                b = r.read(1 << 20)
                if not b:
                    break
                f.write(b)
                got += len(b)
                if total:
                    INSTALL["progress"] = min(0.95, got / total * 0.95)
        INSTALL.update(progress=0.96, message="Unpacking…")
        shutil.rmtree(ENGINE_DIR, ignore_errors=True)
        with zipfile.ZipFile(z) as zf:
            zf.extractall(ENGINE_DIR)
        shutil.rmtree(tmp, ignore_errors=True)
        exe = find_engine()
        if not exe:
            raise RuntimeError("The download did not contain the engine.")
        INSTALL.update(state="done", progress=1.0, message="")
    except Exception as e:                                                         # noqa: BLE001
        shutil.rmtree(ENGINE_DIR, ignore_errors=True)
        INSTALL.update(state="error", progress=0.0, message=f"Could not install the engine: {e}"[:300])


@bp.post("/interp/install")
def install():
    if INSTALL["state"] != "working" and not find_engine():
        threading.Thread(target=_install, daemon=True).start()
        INSTALL.update(state="working", progress=0.0, message="Starting…")
    return jsonify(ok=True)


def _run_engine(job, exe, src, dst, mul, codec):
    cmd = [str(exe), "-i", str(src), "-o", str(dst), "-p", "rife", "--rife-model", MODEL, "-m", str(mul), "-t", "25", "-c", codec, "--pix-fmt", "yuv420p"]
    cmd += ["-e", "cq=16", "-e", "preset=p5"] if codec == "h264_nvenc" else ["-e", "crf=16", "-e", "preset=fast"]
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, creationflags=CREATE, cwd=str(exe.parent))
    job["proc"] = proc
    tail, buf = "", b""
    while True:
        chunk = proc.stdout.read1(512) if hasattr(proc.stdout, "read1") else proc.stdout.read(512)
        if not chunk:
            break
        buf = (buf + chunk)[-600:]
        txt = buf.decode("utf-8", "ignore")
        tail = txt[-400:]
        m = re.findall(r"frame=(\d+)/(\d+)", txt)
        if m and int(m[-1][1]):
            job["progress"] = max(job["progress"], min(0.97, int(m[-1][0]) / int(m[-1][1])))
    proc.wait()
    return proc.returncode == 0 and dst.exists() and dst.stat().st_size > 0, re.sub(r"\x1b\[[0-9;]*[A-Za-z]|\s+", " ", tail)[-300:]


def _work(job, exe, ff, src, fps):
    try:
        d = job["dir"]
        mul = max(2, math.ceil(TARGET / fps - 0.02))
        exact = abs(fps * mul - TARGET) < 0.6
        mid = d / ("out.mp4" if exact else "mid.mp4")
        t0 = time.time()
        gpu = has_nvenc(ff) if ff else False
        ok, e = _run_engine(job, exe, src, mid, mul, "h264_nvenc" if gpu else "libx264")
        if not ok and not job.get("cancel") and gpu:
            mid.unlink(missing_ok=True); job["progress"] = 0
            ok, e = _run_engine(job, exe, src, mid, mul, "libx264")
        if ok and not exact and not job.get("cancel"):
            out = d / "out.mp4"
            job["progress"] = 0.97
            enc = ["-c:v", "h264_nvenc", "-preset", "p5", "-cq", "16", "-b:v", "0"] if gpu else ["-c:v", "libx264", "-preset", "fast", "-crf", "16"]
            r = subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(mid), "-vf", f"fps={TARGET}", *enc, "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", str(out)],
                               capture_output=True, text=True, creationflags=CREATE)
            ok, e = r.returncode == 0 and out.exists(), (r.stderr or "")[-300:]
        else:
            out = mid
        if job.get("cancel"):
            job.update(state="error", message="Cancelled.")
        elif not ok:
            job.update(state="error", message="Smoothing failed. " + e)
        else:
            job.update(state="done", progress=1.0, file=str(out), how="RIFE on the graphics card" if gpu else "RIFE", took=round(time.time() - t0, 1), fps_out=TARGET)
    except Exception as ex:                                                        # noqa: BLE001
        job.update(state="error", message=f"Smoothing failed: {ex}")
    finally:
        try:
            Path(src).unlink()
        except OSError:
            pass


@bp.post("/interp/start")
def start():
    exe, ff = find_engine(), find_ffmpeg()
    if not exe:
        return jsonify(error="Install the smoothing engine first."), 409
    f = request.files.get("video")
    ext = Path(getattr(f, "filename", "") or "").suffix.lower().lstrip(".")
    if f is None or ext not in VID_EXT:
        return jsonify(error=f"Unsupported video format “.{ext or '?'}”."), 400
    d = Path(tempfile.mkdtemp(prefix="gramps-interp-"))
    src = d / f"in.{ext}"
    f.save(src)
    fps = _fps_of(ff, src) if ff else None
    if not fps:
        fps = 30.0
    if fps >= 59:
        shutil.rmtree(d, ignore_errors=True)
        return jsonify(error=f"This video already runs at {fps:g} fps."), 400
    job = dict(id=uuid.uuid4().hex[:12], dir=d, state="working", progress=0.0, message="", t=time.time(), fps_in=fps,
               name=re.sub(r"[^\w\-. ]+", "-", Path(request.form.get("name") or "video").stem).strip(" .-_")[:80] or "video")
    with LOCK:
        for k, j in list(JOBS.items()):
            if time.time() - j["t"] > 3 * 3600:
                shutil.rmtree(j["dir"], ignore_errors=True); JOBS.pop(k, None)
        JOBS[job["id"]] = job
    threading.Thread(target=_work, args=(job, exe, ff, src, fps), daemon=True).start()
    return jsonify(id=job["id"], fps_in=fps)


@bp.get("/interp/status/<jid>")
def status(jid):
    j = JOBS.get(jid)
    if not j:
        return jsonify(state="error", message="That job is no longer available."), 404
    return jsonify(state=j["state"], progress=round(j["progress"], 3), message=j["message"], how=j.get("how"), took=j.get("took"), fps_in=j.get("fps_in"), fps_out=j.get("fps_out"))


@bp.get("/interp/file/<jid>")
def file(jid):
    j = JOBS.get(jid)
    if not j or j["state"] != "done":
        return jsonify(error="Not ready."), 404
    return send_file(j["file"], mimetype="video/mp4", as_attachment=request.args.get("dl") == "1", download_name=f"{j['name']}-60fps.mp4", conditional=True)


@bp.post("/interp/cancel/<jid>")
def cancel(jid):
    j = JOBS.get(jid)
    if j:
        j["cancel"] = True
        try:
            j["proc"].kill()
        except Exception:
            pass
    return "", 204
