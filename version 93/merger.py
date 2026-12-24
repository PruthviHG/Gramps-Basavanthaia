"""Video & Audio Merger engine (video site). Adapted from your Splice project (MIT): FFmpeg runs on this computer as a
separate program, so the picture is copied, not re-encoded, whenever it can be (instant and lossless), and big files
never have to fit in memory. Joining videos re-encodes once (H.264, using the graphics card when FFmpeg can).

Routes (video site):
  GET  /merge/info              is FFmpeg here, can it use the graphics card
  POST /merge/start             multipart: files + settings -> {id}
  GET  /merge/status/<id>       {state: working|done|error, progress, message}
  GET  /merge/file/<id>         the finished file (add ?dl=1 to force a download)
  POST /merge/cancel/<id>
"""
import os
import re
import shutil
import subprocess
import tempfile
import threading
import time
import uuid
from pathlib import Path

from flask import Blueprint, jsonify, request, send_file

bp = Blueprint("merger", __name__)
JOBS = {}
LOCK = threading.Lock()
FORMATS = {"mp4": "video/mp4", "mkv": "video/x-matroska", "mov": "video/quicktime"}
MIMES = {**FORMATS, "webm": "video/webm", "avi": "video/x-msvideo", "ogv": "video/ogg", "m4v": "video/mp4", "zip": "application/zip"}
VID_EXT = {"mp4", "m4v", "mov", "webm", "mkv", "avi", "ogv"}
AUD_EXT = {"mp3", "wav", "m4a", "aac", "flac", "ogg", "oga", "opus", "wma", "aiff"}
CREATE = getattr(subprocess, "CREATE_NO_WINDOW", 0)
_cache = {}


def find_ffmpeg():
    if "ff" in _cache:
        return _cache["ff"]
    found = os.environ.get("FFMPEG_BINARY", "").strip() or shutil.which("ffmpeg")        # a full FFmpeg on the machine first: it may know the graphics card
    if not found:
        la = os.environ.get("LOCALAPPDATA")
        if la:
            for p in (Path(la) / "Microsoft" / "WinGet" / "Links" / "ffmpeg.exe",):
                if p.is_file():
                    found = str(p)
    if not found:
        try:
            import imageio_ffmpeg
            found = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            found = None
    _cache["ff"] = found
    return found


def has_nvenc(ff):
    if "nv" in _cache:
        return _cache["nv"]
    ok = False
    try:
        r = subprocess.run([ff, "-hide_banner", "-f", "lavfi", "-i", "color=c=black:s=256x144:d=0.2", "-frames:v", "2", "-c:v", "h264_nvenc", "-f", "null", "-"],
                           capture_output=True, timeout=25, creationflags=CREATE)
        ok = r.returncode == 0
    except Exception:
        ok = False
    _cache["nv"] = ok
    return ok


def has_audio(ff, path):
    try:
        r = subprocess.run([ff, "-hide_banner", "-i", str(path)], capture_output=True, text=True, timeout=30, creationflags=CREATE)
        return bool(re.search(r"Stream #\d+:\d+.*Audio:", r.stderr or ""))
    except Exception:
        return False


@bp.get("/merge/info")
def info():
    ff = find_ffmpeg()
    return jsonify(ffmpeg=bool(ff), gpu=bool(ff and has_nvenc(ff)))


def _num(form, key, default, lo, hi):
    try:
        return max(lo, min(hi, float(form.get(key, default))))
    except (TypeError, ValueError):
        return default


def _venc(ff, copy, vb=None):
    """vb: target video bitrate in kb/s (keeps a re-encode about as small as its source)."""
    if copy:
        return ["-c:v", "copy"]
    if vb:
        rate = ["-b:v", f"{vb}k", "-maxrate", f"{int(vb * 1.3)}k", "-bufsize", f"{vb * 2}k"]
        if has_nvenc(ff):
            return ["-c:v", "h264_nvenc", "-preset", "p5", "-rc", "vbr", *rate, "-pix_fmt", "yuv420p"]
        return ["-c:v", "libx264", "-preset", "veryfast", *rate, "-pix_fmt", "yuv420p"]
    if has_nvenc(ff):
        return ["-c:v", "h264_nvenc", "-preset", "p5", "-cq", "19", "-b:v", "0", "-pix_fmt", "yuv420p"]
    return ["-c:v", "libx264", "-preset", "veryfast", "-crf", "18", "-pix_fmt", "yuv420p"]


def source_vbitrate(ff, path):
    """About 90% of the source's picture bitrate in kb/s, or None when it cannot be read."""
    try:
        r = subprocess.run([ff, "-hide_banner", "-i", str(path)], capture_output=True, text=True, timeout=30, creationflags=CREATE)
        m = re.search(r"bitrate:\s*(\d+)\s*kb/s", r.stderr or "")
        return max(300, int(int(m.group(1)) * 0.9) - 128) if m else None
    except Exception:
        return None


def build_sound(ff, job, vpath, apath, form, copy):
    D = job["total"]
    og = _num(form, "orig_vol", 100, 0, 200) / 100
    ng = _num(form, "new_vol", 100, 0, 200) / 100
    off = _num(form, "offset", 0, 0, 600)
    loop = form.get("loop") == "1"
    fade = form.get("fade") == "1"
    shortest = form.get("shortest") == "1"
    v_audio = has_audio(ff, vpath) and og > 0
    new = "[1:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo"
    if loop:
        new += ",aloop=loop=-1:size=2147483647"
    new += f",volume={ng:.3f}"
    if off > 0:
        ms = int(off * 1000)
        new += f",adelay={ms}|{ms}"
    new += "[n]"
    parts = [new]
    if v_audio:
        parts.append(f"[0:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,volume={og:.3f}[o]")
        parts.append("[o][n]amix=inputs=2:duration=longest:normalize=0:dropout_transition=0[m]")
        last = "[m]"
    else:
        last = "[n]"
    tail = "apad" if not shortest else "anull"
    cut = f",atrim=0:{D:.3f}" if not shortest else ""
    fd = f",afade=t=out:st={max(0, D - 2):.3f}:d=2" if fade and D > 2.5 else ""
    parts.append(f"{last}{tail}{cut}{fd}[a]")
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y", "-i", str(vpath), "-i", str(apath),
           "-filter_complex", ";".join(parts), "-map", "0:v:0", "-map", "[a]", *_venc(ff, copy),
           "-c:a", "aac", "-b:a", f"{int(_num(form, 'bitrate', 192, 96, 320))}k"]
    cmd += ["-shortest"] if shortest else ["-t", f"{D:.3f}"]
    return cmd


def build_cut(ff, job, vpath, ranges, form, vb=None):
    """Keep only the given (start, end) parts of one video and join them in order. Frame-accurate: the parts are decoded and encoded once."""
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y"]
    for a, b in ranges:
        cmd += ["-ss", f"{a:.3f}", "-t", f"{b - a:.3f}", "-i", str(vpath)]
    audio = has_audio(ff, vpath)
    extra, flt, labels = len(ranges), [], ""
    for i, (a, b) in enumerate(ranges):
        flt.append(f"[{i}:v:0]setpts=PTS-STARTPTS,format=yuv420p[v{i}]")
        if audio:
            flt.append(f"[{i}:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[a{i}]")
        else:
            cmd += ["-f", "lavfi", "-t", f"{b - a:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
            flt.append(f"[{extra}:a]aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}]")
            extra += 1
        labels += f"[v{i}][a{i}]"
    flt.append(f"{labels}concat=n={len(ranges)}:v=1:a=1[v][a]")
    return cmd + ["-filter_complex", ";".join(flt), "-map", "[v]", "-map", "[a]", *_venc(ff, False, vb),
                  "-c:a", "aac", "-b:a", f"{int(_num(form, 'bitrate', 128, 96, 320))}k"]


def build_copy(ff, vpath, a, b):
    """One part, straight copy: no re-encode, so no quality loss and no size growth. Starts at the nearest earlier keyframe."""
    return [ff, "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y", "-ss", f"{a:.3f}", "-i", str(vpath), "-t", f"{b - a:.3f}",
            "-map", "0:v:0", "-map", "0:a?", "-c", "copy", "-avoid_negative_ts", "make_zero"]


def build_join(ff, job, paths, form):
    W, H = int(_num(form, "w", 1280, 64, 7680)) // 2 * 2, int(_num(form, "h", 720, 64, 4320)) // 2 * 2
    fps = int(_num(form, "fps", 30, 10, 60))
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y"]
    for p in paths:
        cmd += ["-i", str(p)]
    flt, labels, extra = [], "", len(paths)
    for i, p in enumerate(paths):
        flt.append(f"[{i}:v:0]scale={W}:{H}:force_original_aspect_ratio=decrease,pad={W}:{H}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps},format=yuv420p[v{i}]")
        if has_audio(ff, p):
            flt.append(f"[{i}:a:0]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a{i}]")
        else:                                                           # a clip without sound plays silence for its length
            cmd += ["-f", "lavfi", "-t", f"{job['durs'][i]:.3f}", "-i", "anullsrc=r=48000:cl=stereo"]
            flt.append(f"[{extra}:a]aformat=sample_fmts=fltp:channel_layouts=stereo[a{i}]")
            extra += 1
        labels += f"[v{i}][a{i}]"
    flt.append(f"{labels}concat=n={len(paths)}:v=1:a=1[v][a]")
    cmd += ["-filter_complex", ";".join(flt), "-map", "[v]", "-map", "[a]", *_venc(ff, False),
            "-c:a", "aac", "-b:a", f"{int(_num(form, 'bitrate', 192, 96, 320))}k"]
    return cmd


def _run(job, cmd, out):
    """Run FFmpeg, reading its progress lines. Returns (ok, stderr_tail)."""
    tail = ["-movflags", "+faststart"] if out.suffix in (".mp4", ".mov") else []
    proc = subprocess.Popen(cmd + tail + [str(out)], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, creationflags=CREATE, cwd=job["dir"])
    job["proc"] = proc
    err = []
    threading.Thread(target=lambda: err.extend(proc.stderr.readlines()[-40:]), daemon=True).start()
    for line in proc.stdout:
        m = re.match(r"out_time_(?:us|ms)=(\d+)", line)
        seg = job.get("seg") or job["total"]
        if m and seg:
            job["progress"] = max(job["progress"], job.get("base", 0) + job.get("span", 1) * min(0.99, int(m.group(1)) / 1e6 / seg))
    proc.wait()
    return proc.returncode == 0 and out.exists() and out.stat().st_size > 0, "".join(err)[-500:]


def work_cut(job, ff, form, vpath):
    """Cut the marked parts. Default: straight copy (lossless). exact=1: frame-exact re-encode near the source bitrate. join=1: one video."""
    exact, joined = form.get("exact") == "1", form.get("join") == "1"
    ranges = job["ranges"]
    ext = (form.get("format") if form.get("format") in FORMATS else "mp4") if exact else (vpath.suffix.lower().lstrip(".") or "mp4")
    outdir = job["dir"] / "out"
    outdir.mkdir(exist_ok=True)
    nm = job["name"]
    vb = source_vbitrate(ff, vpath) if exact else None
    total = sum(b - a for a, b in ranges)
    files, ok, e = [], True, ""
    if exact and joined:
        out = outdir / f"{nm}-cut.{ext}"
        ok, e = _run(job, build_cut(ff, job, vpath, ranges, form, vb), out)
        files = [out]
    else:
        done = 0.0
        for i, (a, b) in enumerate(ranges, 1):
            if job.get("cancel"):
                break
            out = outdir / (f"{nm}-part{i}.{ext}" if len(ranges) > 1 else f"{nm}-cut.{ext}")
            job.update(seg=b - a, base=done / total * (0.9 if joined else 1), span=(b - a) / total * (0.9 if joined else 1))
            cmd = build_cut(ff, job, vpath, [(a, b)], form, vb) if exact else build_copy(ff, vpath, a, b)
            ok, e = _run(job, cmd, out)
            if not ok:
                break
            files.append(out)
            done += b - a
        if ok and joined and len(files) > 1 and not job.get("cancel"):
            lst = job["dir"] / "list.txt"
            lst.write_text("".join(f"file '{p.as_posix()}'\n" for p in files), encoding="utf-8")
            joinout = outdir / f"{nm}-cut.{ext}"
            job.update(seg=1e9, base=0.9, span=0.0)
            ok, e = _run(job, [ff, "-hide_banner", "-loglevel", "error", "-nostats", "-progress", "pipe:1", "-y", "-f", "concat", "-safe", "0", "-i", str(lst), "-c", "copy"], joinout)
            for p in files:
                p.unlink(missing_ok=True)
            files = [joinout]
    job["n"] = len(files)
    how = ("cut exactly (re-encoded" + (", on the graphics card" if has_nvenc(ff) else "") + ")") if exact else "cut without re-encoding, no quality loss"
    if ok and len(files) > 1:
        import zipfile
        zp = outdir / f"{nm}-parts.zip"
        with zipfile.ZipFile(zp, "w", zipfile.ZIP_STORED) as z:
            for p in files:
                z.write(p, p.name)
        return ok, e, zp, "zip", how
    return ok, e, (files[0] if files else None), ext, how


def work(job, ff, form, vids, aud):
    try:
        fmt = form.get("format", "mp4")
        fmt = fmt if fmt in FORMATS else "mp4"
        out = job["dir"] / f"merged.{fmt}"
        t0 = time.time()
        if job["mode"] == "sound":
            ok, e = _run(job, build_sound(ff, job, vids[0], aud, form, True), out)
            how = "picture copied, no quality loss"
            if not ok and not job.get("cancel"):                         # a picture format the container cannot hold: one H.264 re-encode
                out.unlink(missing_ok=True); job["progress"] = 0
                ok, e = _run(job, build_sound(ff, job, vids[0], aud, form, False), out)
                how = "picture re-encoded to H.264" + (" on the graphics card" if has_nvenc(ff) else "")
        elif job["mode"] == "cut":
            ok, e, out, fmt, how = work_cut(job, ff, form, vids[0])
        else:
            ok, e = _run(job, build_join(ff, job, vids, form), out)
            how = "joined and encoded to H.264" + (" on the graphics card" if has_nvenc(ff) else "")
        if job.get("cancel"):
            job.update(state="error", message="Cancelled.")
        elif not ok:
            job.update(state="error", message="The merge failed. " + re.sub(r"\s+", " ", e).replace(str(job["dir"]), "")[-300:])
        else:
            job.update(state="done", progress=1.0, file=str(out), fmt=fmt, how=how, took=round(time.time() - t0, 1))
    except Exception as ex:                                              # noqa: BLE001
        job.update(state="error", message=f"The merge failed: {ex}")
    finally:
        for p in list(vids) + ([aud] if aud else []):
            try:
                Path(p).unlink()
            except OSError:
                pass


def _sweep():
    now = time.time()
    with LOCK:
        for k, j in list(JOBS.items()):
            if now - j["t"] > 3 * 3600:
                shutil.rmtree(j["dir"], ignore_errors=True)
                JOBS.pop(k, None)


@bp.post("/merge/start")
def start():
    ff = find_ffmpeg()
    if not ff:
        return jsonify(error="FFmpeg was not found. Run the start file again so it can be installed."), 503
    _sweep()
    mode = request.form.get("mode") if request.form.get("mode") in ("join", "cut") else "sound"
    ranges = []
    d = Path(tempfile.mkdtemp(prefix="gramps-merge-"))
    vids, aud = [], None
    try:
        for i, f in enumerate(request.files.getlist("video")):
            ext = Path(f.filename or "").suffix.lower().lstrip(".")
            if ext not in VID_EXT:
                raise ValueError(f"Unsupported video format “.{ext or '?'}”.")
            p = d / f"v{i}.{ext}"
            f.save(p)
            vids.append(p)
        a = request.files.get("audio")
        if mode == "sound":
            if not vids or a is None:
                raise ValueError("Choose a video and an audio file.")
            ext = Path(a.filename or "").suffix.lower().lstrip(".")
            if ext not in AUD_EXT:
                raise ValueError(f"Unsupported audio format “.{ext or '?'}”.")
            aud = d / f"a.{ext}"
            a.save(aud)
            vids = vids[:1]
        elif mode == "cut":
            if not vids:
                raise ValueError("Choose a video.")
            vids = vids[:1]
            for part in (request.form.get("ranges") or "").split(";"):
                try:
                    a, b = (float(x) for x in part.split("-", 1))
                except ValueError:
                    continue
                if 0 <= a < b <= 86400:
                    ranges.append((a, b))
            if not ranges:
                raise ValueError("Mark at least one part to keep.")
        elif len(vids) < 2:
            raise ValueError("Add at least two videos to join.")
        if mode == "cut":
            durs = [sum(b - a for a, b in ranges)]
        else:
            durs = [float(x) for x in (request.form.get("durations") or "").split(",") if x.strip()]
            if len(durs) != len(vids) or any(x <= 0 for x in durs):
                raise ValueError("The video lengths are missing.")
    except ValueError as e:
        shutil.rmtree(d, ignore_errors=True)
        return jsonify(error=str(e)), 400
    job = dict(id=uuid.uuid4().hex[:12], dir=d, mode=mode, ranges=ranges, state="working", progress=0.0, message="", durs=durs, total=sum(durs), t=time.time(),
               name=re.sub(r"[^\w\-. ]+", "-", Path(request.form.get("name") or "merged").stem).strip(" .-_")[:80] or "merged")
    with LOCK:
        JOBS[job["id"]] = job
    threading.Thread(target=work, args=(job, ff, request.form, vids, aud), daemon=True).start()
    return jsonify(id=job["id"])


@bp.get("/merge/status/<jid>")
def status(jid):
    j = JOBS.get(jid)
    if not j:
        return jsonify(state="error", message="That merge is no longer available."), 404
    return jsonify(state=j["state"], progress=round(j["progress"], 3), message=j["message"], how=j.get("how"), took=j.get("took"), format=j.get("fmt"), parts=j.get("n", 1))


@bp.get("/merge/file/<jid>")
def file(jid):
    j = JOBS.get(jid)
    if not j or j["state"] != "done":
        return jsonify(error="Not ready."), 404
    nm = Path(j["file"]).name if j["mode"] == "cut" else f"{j['name']}-merged.{j['fmt']}"
    return send_file(j["file"], mimetype=MIMES.get(j["fmt"], "application/octet-stream"), as_attachment=request.args.get("dl") == "1", download_name=nm, conditional=True)


@bp.post("/merge/cancel/<jid>")
def cancel(jid):
    j = JOBS.get(jid)
    if j:
        j["cancel"] = True
        try:
            j["proc"].kill()
        except Exception:
            pass
    return "", 204
