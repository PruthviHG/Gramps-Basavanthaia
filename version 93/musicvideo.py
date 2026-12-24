"""Music Video: the song is cut to the chosen part and analysed here (note, bass, kick, snare and hat times). Everything else
(live preview, the controls, GPU rendering and the MP4 export) runs in the browser."""
import json
import shutil
import subprocess
import threading
import time
import uuid
from pathlib import Path

from flask import Blueprint, jsonify, request, send_file, send_from_directory

from merger import CREATE, find_ffmpeg

BASE = Path(__file__).resolve().parent
ROOT = BASE / "cache" / "mv"
STATIC = BASE / "static" / "mv"
bp = Blueprint("musicvideo", __name__)
JOBS = {}


def _clean():
    ROOT.mkdir(parents=True, exist_ok=True)
    for d in ROOT.iterdir():
        try:
            if d.is_dir() and time.time() - d.stat().st_mtime > 2 * 86400:
                shutil.rmtree(d, ignore_errors=True)
        except OSError:
            pass


def _ok():
    return request.headers.get("Sec-Fetch-Site") in (None, "same-origin", "none")


@bp.route("/mv/")
def page():
    return send_from_directory(STATIC, "studio.html")


@bp.route("/mv/status")
def status():
    try:
        import librosa  # noqa: F401
        have = True
    except Exception:
        have = False
    return jsonify(librosa=have, ffmpeg=bool(find_ffmpeg()))


def _work(jid, src, start, length):
    job = JOBS[jid]
    d = ROOT / jid
    try:
        job["stage"] = "Cutting the part you chose"
        clip = d / "clip.wav"
        cmd = [find_ffmpeg(), "-y", "-hide_banner", "-loglevel", "error", "-ss", str(start), "-t", str(length), "-i", str(src), "-vn", "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", str(clip)]
        r = subprocess.run(cmd, capture_output=True, text=True, creationflags=CREATE)
        if r.returncode or not clip.exists() or clip.stat().st_size < 4000:
            raise RuntimeError("That file has no sound I can read in the chosen part.")
        job["stage"] = "Finding every note, beat and hit"
        from mv_analyze import analyze
        tl = analyze(str(clip))
        (d / "timeline.json").write_text(json.dumps(tl), encoding="utf-8")
        job.update(state="done", stage="Done", notes=len(tl["notes"]), duration=tl["duration"])
    except Exception as ex:
        msg = str(ex)
        if "librosa" in msg or isinstance(ex, ImportError):
            msg = "The analysis needs the librosa package. Run:  pip install librosa   then try again."
        job.update(state="error", error=msg)


@bp.route("/mv/analyze", methods=["POST"])
def analyze_route():
    if not _ok():
        return jsonify(error="Blocked."), 403
    f = request.files.get("file")
    if not f:
        return jsonify(error="Choose a song first."), 400
    try:
        start = max(0.0, float(request.form.get("start", 0)))
        length = min(120.0, max(5.0, float(request.form.get("length", 30))))
    except ValueError:
        return jsonify(error="Start and length must be numbers."), 400
    _clean()
    jid = uuid.uuid4().hex[:12]
    d = ROOT / jid
    d.mkdir(parents=True)
    src = d / ("source" + (Path(f.filename or "a.wav").suffix[:8] or ".wav"))
    f.save(src)
    JOBS[jid] = {"state": "running", "stage": "Starting"}
    threading.Thread(target=_work, args=(jid, src, start, length), daemon=True).start()
    return jsonify(id=jid)


@bp.route("/mv/job/<jid>")
def job(jid):
    j = JOBS.get(jid)
    if not j:
        return jsonify(error="Unknown job."), 404
    out = dict(j)
    if j["state"] == "done":
        out["timeline"] = json.loads((ROOT / jid / "timeline.json").read_text(encoding="utf-8"))
    return jsonify(out)


@bp.route("/mv/clip/<jid>")
def clip(jid):
    p = ROOT / Path(jid).name / "clip.wav"
    if not p.exists():
        return jsonify(error="Not found."), 404
    return send_file(p, mimetype="audio/wav", conditional=True)
