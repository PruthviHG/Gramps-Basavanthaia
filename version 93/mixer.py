"""Audio Mixer: put several recordings on one timeline. Per track: volume, speed, start time, and which part of the file to use.
Nothing else is done to the sound: no normalising, limiting, noise work or EQ. The mix is written as 32-bit float WAV (nothing is
rounded or clipped), or as 24-bit FLAC (also lossless). Tracks are only resampled when their sample rates differ, to the highest one.
"""
import json
import re
import shutil
import subprocess
import time
import uuid
from pathlib import Path

from flask import Blueprint, jsonify, request, send_file

from merger import CREATE, find_ffmpeg

BASE = Path(__file__).resolve().parent
ROOT = BASE / "cache" / "mix"
bp = Blueprint("mixer", __name__)
MAX_TRACKS = 12


def _facts(ff, path):
    r = subprocess.run([ff, "-hide_banner", "-i", str(path)], capture_output=True, text=True, timeout=60, creationflags=CREATE)
    m = re.search(r"Audio:.*?(\d+) Hz", r.stderr or "")
    if not m:
        return None
    tail = (r.stderr or "")[m.end(1):m.end(1) + 40].lower()
    return int(m.group(1)), (1 if re.search(r"hz,\s*(mono|1 channels?)", tail) else 2)


def _num(v, lo, hi, d):
    try:
        return max(lo, min(hi, float(v)))
    except (TypeError, ValueError):
        return d


def _tempo(s):
    out = []
    while s > 2.0:
        out.append("atempo=2.0"); s /= 2.0
    while s < 0.5:
        out.append("atempo=0.5"); s /= 0.5
    out.append(f"atempo={s:.6f}")
    return ",".join(out)


def _peak(path):
    try:
        import numpy as np
        b = Path(path).read_bytes()
        i = b.find(b"data")
        a = np.frombuffer(b, dtype="<f4", offset=i + 8, count=(len(b) - i - 8) // 4)
        return float(np.max(np.abs(a))) if a.size else 0.0
    except Exception:
        return None


@bp.route("/mix/render", methods=["POST"])
def render():
    ff = find_ffmpeg()
    if not ff:
        return jsonify(error="FFmpeg was not found."), 500
    try:
        cfg = json.loads(request.form.get("cfg", "[]"))
    except ValueError:
        return jsonify(error="Bad settings."), 400
    files = [request.files.get(f"a{i}") for i in range(len(cfg))]
    if not cfg or len(cfg) > MAX_TRACKS or not all(files):
        return jsonify(error=f"Add between 1 and {MAX_TRACKS} audio files."), 400
    fmt = "flac" if request.form.get("format") == "flac" else "wav"
    ROOT.mkdir(parents=True, exist_ok=True)
    for d in ROOT.iterdir():                                  # forget old jobs after an hour
        if d.is_dir() and time.time() - d.stat().st_mtime > 3600:
            shutil.rmtree(d, ignore_errors=True)
    jid = uuid.uuid4().hex
    d = ROOT / jid
    d.mkdir()
    try:
        paths, facts = [], []
        for i, f in enumerate(files):
            p = d / f"in{i}{Path(f.filename or '').suffix[:8] or '.bin'}"
            f.save(p)
            fa = _facts(ff, p)
            if not fa:
                return jsonify(error=f"'{f.filename}' has no sound I can read."), 400
            paths.append(p); facts.append(fa)
        sr = max(x[0] for x in facts)
        stereo = any(x[1] == 2 for x in facts)
        chains = []
        for i, (c, (tsr, ch)) in enumerate(zip(cfg, facts)):
            f, t = _num(c.get("from"), 0, 1e6, 0), _num(c.get("to"), 0, 1e6, 0)
            speed, db, start = _num(c.get("speed"), 0.25, 4, 1), _num(c.get("db"), -60, 24, 0), _num(c.get("start"), 0, 1e5, 0)
            fl = []
            if f > 0 or t > 0:
                fl.append(f"atrim=start={f}" + (f":end={t}" if t > f else "") + ",asetpts=PTS-STARTPTS")
            if abs(speed - 1) > 1e-6:
                fl.append(_tempo(speed))
            if abs(db) > 1e-6:
                fl.append(f"volume={db}dB")
            if tsr != sr:
                fl.append(f"aresample={sr}")
            if stereo:
                fl.append("pan=stereo|c0=c0|c1=c0" if ch == 1 else "aformat=channel_layouts=stereo")      # a mono file is copied to both sides at full level
            fl.append("aformat=sample_fmts=fltp")
            if start > 0:
                fl.append(f"adelay=delays={int(round(start * 1000))}:all=1")
            chains.append(f"[{i}:a]" + ",".join(fl) + f"[t{i}]")
        n = len(cfg)
        mix = "".join(f"[t{i}]" for i in range(n)) + f"amix=inputs={n}:normalize=0:duration=longest:dropout_transition=0[m]" if n > 1 else f"[t0]anull[m]"
        wav = d / "mix.wav"
        cmd = [ff, "-hide_banner", "-loglevel", "error", "-y"]
        for p in paths:
            cmd += ["-i", str(p)]
        cmd += ["-filter_complex", ";".join(chains + [mix]), "-map", "[m]", "-c:a", "pcm_f32le", str(wav)]
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=1800, creationflags=CREATE)
        if r.returncode != 0 or not wav.exists():
            return jsonify(error="The mix failed: " + (r.stderr or "")[-300:]), 500
        peak = _peak(wav)
        out = wav
        if fmt == "flac":
            out = d / "mix.flac"
            r = subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav), "-c:a", "flac", "-sample_fmt", "s32", "-bits_per_raw_sample", "24", str(out)],
                               capture_output=True, text=True, timeout=1800, creationflags=CREATE)
            if r.returncode != 0:
                return jsonify(error="Could not write FLAC: " + (r.stderr or "")[-200:]), 500
            wav.unlink(missing_ok=True)
        for p in paths:
            p.unlink(missing_ok=True)
        return jsonify(id=jid, format=fmt, peak=peak, rate=sr, channels=2 if stereo else 1, bytes=out.stat().st_size)
    except subprocess.TimeoutExpired:
        return jsonify(error="The mix took too long."), 500
    except Exception as e:
        return jsonify(error=f"{type(e).__name__}: {e}"), 500


@bp.route("/mix/file/<jid>")
def file(jid):
    if not re.fullmatch(r"[0-9a-f]{32}", jid):
        return "Not found", 404
    for ext, mt in (("wav", "audio/wav"), ("flac", "audio/flac")):
        p = ROOT / jid / f"mix.{ext}"
        if p.exists():
            return send_file(p, mimetype=mt, as_attachment=request.args.get("dl") == "1", download_name=f"mix.{ext}", conditional=True)
    return "Not found", 404
