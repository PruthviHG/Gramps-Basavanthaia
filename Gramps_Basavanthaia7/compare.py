"""Compare engine: exact facts about a media file (container, codecs, bitrates, loudness, checksum) and picture-quality
numbers between two videos (PSNR, SSIM). FFmpeg runs on this computer as a separate program; nothing is uploaded anywhere.

Routes (both sites):
  POST /compare/probe     multipart: file                -> facts
  POST /compare/quality   multipart: ref, test, [seconds] -> {psnr, ssim, ...} of `test` measured against `ref`
"""
import hashlib
import os
import re
import subprocess
import tempfile
from pathlib import Path

from flask import Blueprint, jsonify, request

from merger import CREATE, find_ffmpeg

bp = Blueprint("compare", __name__)


def _save(f):
    suffix = Path(f.filename or "x").suffix[:10] or ".bin"
    fd, p = tempfile.mkstemp(suffix=suffix, prefix="cmp_")
    os.close(fd)
    f.save(p)
    return p


def _run(cmd, timeout):
    return subprocess.run(cmd, capture_output=True, text=True, errors="replace", timeout=timeout, creationflags=CREATE)


def _f(x):
    try:
        return float(x)
    except (TypeError, ValueError):
        return None


def parse_info(txt):
    out = {"container": None, "duration": None, "bitrate": None, "video": None, "audio": None, "streams": 0}
    m = re.search(r"Input #0, ([^,]+(?:,[^,]+)*), from", txt)
    if m:
        out["container"] = m.group(1)
    m = re.search(r"Duration: (\d+):(\d+):([\d.]+)(?:, start: ([-\d.]+))?(?:, bitrate: (\d+) kb/s)?", txt)
    if m:
        out["duration"] = int(m.group(1)) * 3600 + int(m.group(2)) * 60 + float(m.group(3))
        out["start"] = _f(m.group(4))
        out["bitrate"] = int(m.group(5)) * 1000 if m.group(5) else None
    for line in txt.splitlines():
        if "Stream #" not in line:
            continue
        out["streams"] += 1
        if " Video: " in line and not out["video"] and "attached pic" not in line:
            body = line.split(" Video: ", 1)[1]
            v = {"codec": body.split(" ", 1)[0].rstrip(",")}
            p = re.match(r"[^\s(]+ \(([^)]+)\)", body)
            v["profile"] = p.group(1) if p else None
            r = re.search(r"(\d{2,5})x(\d{2,5})", body)
            if r:
                v["width"], v["height"] = int(r.group(1)), int(r.group(2))
            pf = re.search(r", (yuv\w+|nv\d+|rgb\w*|bgr\w*|gray\w*|p0\d\w*)(\([^)]*\))?", body)
            if pf:
                v["pix_fmt"] = pf.group(1)
                v["color"] = pf.group(2).strip("()") if pf.group(2) else None
            b = re.search(r"(\d+) kb/s", body)
            v["bitrate"] = int(b.group(1)) * 1000 if b else None
            fps = re.search(r"([\d.]+) fps", body)
            v["fps"] = _f(fps.group(1)) if fps else None
            d = re.search(r"DAR (\d+:\d+)", body)
            v["dar"] = d.group(1) if d else None
            out["video"] = v
        elif " Audio: " in line and not out["audio"]:
            body = line.split(" Audio: ", 1)[1]
            a = {"codec": body.split(" ", 1)[0].rstrip(",")}
            p = re.match(r"[^\s(]+ \(([^)]+)\)", body)
            a["profile"] = p.group(1) if p and not p.group(1).startswith("[") else None
            r = re.search(r"(\d+) Hz", body)
            a["rate"] = int(r.group(1)) if r else None
            ch = re.search(r"Hz, ([^,]+),", body)
            a["layout"] = ch.group(1).strip() if ch else None
            a["channels"] = {"mono": 1, "stereo": 2, "5.1": 6, "7.1": 8}.get(a["layout"] or "", None)
            n = re.match(r"(\d+) channels?", a["layout"] or "")
            if n:
                a["channels"] = int(n.group(1))
                a["layout"] = {1: "mono", 2: "stereo"}.get(a["channels"], a["layout"])
            sf = re.search(r", (u8|s16|s32|flt|dbl|fltp|s16p|s32p|dblp|s64|s64p)(?:\s*\((\d+) bit\))?", body)
            a["sample_fmt"] = sf.group(1) if sf else None
            a["bits"] = int(sf.group(2)) if sf and sf.group(2) else None
            if not a["bits"]:
                a["bits"] = {"u8": 8, "s16": 16, "s16p": 16, "s32": 32, "s32p": 32, "flt": 32, "fltp": 32, "dbl": 64, "dblp": 64}.get(a["sample_fmt"] or "")
            b = re.search(r"(\d+) kb/s", body)
            a["bitrate"] = int(b.group(1)) * 1000 if b else None
            out["audio"] = a
    return out


def loudness(ff, path, has_audio):
    if not has_audio:
        return None
    try:
        r = _run([ff, "-hide_banner", "-nostats", "-i", path, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"], 600)
        t = r.stderr[r.stderr.rfind("Summary:"):] if "Summary:" in r.stderr else ""
        g = lambda k: _f((re.search(k + r":\s+(-?[\d.]+)", t) or [None, None])[1])
        return {"integrated": g("I"), "range": g("LRA"), "true_peak": g("Peak"), "threshold": g("Threshold")}
    except Exception:
        return None


@bp.post("/compare/probe")
def probe():
    f = request.files.get("file")
    if not f:
        return jsonify(error="No file."), 400
    ff = find_ffmpeg()
    if not ff:
        return jsonify(error="FFmpeg was not found. Run run.bat again."), 503
    p = _save(f)
    try:
        h = hashlib.sha256()
        with open(p, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        info = parse_info(_run([ff, "-hide_banner", "-i", p], 60).stderr)
        info["sha256"] = h.hexdigest()
        info["size"] = os.path.getsize(p)
        info["loudness"] = loudness(ff, p, bool(info["audio"]))
        if info["video"] and info["video"].get("fps") and info["duration"]:
            info["video"]["frames_est"] = round(info["video"]["fps"] * info["duration"])
        return jsonify(info)
    except subprocess.TimeoutExpired:
        return jsonify(error="That took too long."), 504
    finally:
        try:
            os.unlink(p)
        except OSError:
            pass


@bp.post("/compare/quality")
def quality():
    ref, test = request.files.get("ref"), request.files.get("test")
    if not ref or not test:
        return jsonify(error="Two videos are needed."), 400
    ff = find_ffmpeg()
    if not ff:
        return jsonify(error="FFmpeg was not found. Run run.bat again."), 503
    secs = max(5, min(600, int(_f(request.form.get("seconds")) or 120)))
    pr, pt = _save(ref), _save(test)
    try:
        ri = parse_info(_run([ff, "-hide_banner", "-i", pr], 60).stderr)["video"]
        if not ri or not ri.get("width"):
            return jsonify(error="The reference has no picture."), 400
        w, h, fps = ri["width"] // 2 * 2, ri["height"] // 2 * 2, ri.get("fps") or 30
        graph = (f"[0:v]fps={fps},scale={w}:{h}:flags=bicubic,setpts=PTS-STARTPTS,format=yuv420p,split[t1][t2];"
                 f"[1:v]fps={fps},scale={w}:{h}:flags=bicubic,setpts=PTS-STARTPTS,format=yuv420p,split[r1][r2];"
                 f"[t1][r1]psnr;[t2][r2]ssim")
        r = _run([ff, "-hide_banner", "-nostats", "-t", str(secs), "-i", pt, "-t", str(secs), "-i", pr, "-lavfi", graph, "-f", "null", "-"], 1800)
        txt = r.stderr
        ps = re.search(r"PSNR y:([\d.inf]+) u:([\d.inf]+) v:([\d.inf]+) average:([\d.inf]+) min:([\d.inf]+) max:([\d.inf]+)", txt)
        ss = re.search(r"SSIM Y:([\d.]+).*?U:([\d.]+).*?V:([\d.]+).*?All:([\d.]+)", txt)
        if not ps and not ss:
            return jsonify(error="The two videos could not be compared."), 500
        num = lambda s: (None if s is None else (99.0 if s == "inf" else _f(s)))
        return jsonify(
            seconds=secs, size=f"{w}x{h}",
            psnr={"average": num(ps and ps.group(4)), "min": num(ps and ps.group(5)), "y": num(ps and ps.group(1))} if ps else None,
            ssim={"all": _f(ss.group(4)), "y": _f(ss.group(1))} if ss else None,
            identical=bool(ps and ps.group(4) == "inf"))
    except subprocess.TimeoutExpired:
        return jsonify(error="That took too long."), 504
    finally:
        for p in (pr, pt):
            try:
                os.unlink(p)
            except OSError:
                pass
