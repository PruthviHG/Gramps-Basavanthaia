"""Song Studio: full songs with vocals, made by ACE-Step 1.5 (open model) on your own graphics card.
Three ways in, like Suno: describe a song, write your own lyrics, or instrumental.
The engine is the ACE-Step folder that HumanSong installed (found automatically, or put its path in song_engine.txt).
"""
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

from flask import Blueprint, jsonify, request, send_file

import lyricwriter

BASE = Path(__file__).resolve().parent
SONGS = BASE / "songs"
ENGINE = os.environ.get("ACESTEP_URL", "http://127.0.0.1:8001").rstrip("/")
HUMAN = "natural expressive human vocals, organic live performance, warm analog studio mix, subtle imperfections"
LM_MODEL = "acestep-5Hz-lm-0.6B"
CREATE = getattr(subprocess, "CREATE_NO_WINDOW", 0)
bp = Blueprint("songs", __name__)
JOBS, LOCK = {}, threading.RLock()
STATE = {"lm": None, "starting": False}      # lm: None = not tried, True = ready, False = not available here


class EngineError(Exception):
    pass


def engine_dir():
    """The ACE-Step folder, or None."""
    cands = []
    f = BASE / "song_engine.txt"
    if f.exists():
        cands.append(Path(f.read_text(encoding="utf-8").strip().strip('"')))
    if os.environ.get("GRAMPS_ACE"):
        cands.append(Path(os.environ["GRAMPS_ACE"]))
    cands += [BASE / "ace-step", Path("D:/Claude/Song/HumanSong/ace-step")]
    for up in (BASE.parent, BASE.parent.parent):
        try:
            cands += list(up.glob("*/ace-step")) + list(up.glob("*/*/ace-step"))
        except OSError:
            pass
    for c in cands:
        if (c / "pyproject.toml").exists():
            return c
    return None


def call(path, body=None, timeout=180):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(ENGINE + path, data=data, headers={"Content-Type": "application/json"}, method="GET" if body is None else "POST")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        try:
            detail = e.read().decode("utf-8", "replace")[:300]
        except Exception:
            detail = ""
        raise EngineError(f"The music engine answered with an error ({e.code}). {detail}")
    except (urllib.error.URLError, ConnectionError, TimeoutError, OSError):
        raise EngineError("Cannot reach the music engine.")


def engine_up():
    try:
        return (call("/health", timeout=2).get("data") or {}).get("status") == "ok"
    except Exception:
        return False


def engine_bat(ace):
    """The little script that opens the engine window. A script file avoids Windows quoting problems; the window stays open if the engine stops, so the reason can be read."""
    return ("@echo off\r\ntitle ACE-Step engine - keep this window open\r\n"
            f'cd /d "{ace}"\r\nset ACESTEP_INIT_LLM=false\r\nset ACESTEP_LM_BACKEND=pt\r\nset PYTHONUNBUFFERED=1\r\n'
            'set "PATH=%USERPROFILE%\\.local\\bin;%PATH%"\r\nuv run --no-sync acestep-api\r\n'
            "echo.\r\necho The engine stopped. Read the message above, close this window, then press Create song again.\r\npause\r\n")


def start_engine(force=False):
    ace = engine_dir()
    if not ace:
        raise EngineError("The music engine is not installed. Install ACE-Step and put its folder path in song_engine.txt.")
    if engine_up() or (STATE["starting"] and not force):
        return
    if os.name != "nt":
        raise EngineError("Start the engine yourself (uv run acestep-api) in the ACE-Step folder.")
    bat = BASE / "cache" / "start_song_engine.bat"
    bat.parent.mkdir(exist_ok=True)
    bat.write_bytes(engine_bat(ace).encode("utf-8"))
    STATE["starting"] = True
    os.startfile(str(bat))                                      # opens its own window


def wait_engine(job, minutes=45):
    end = time.time() + minutes * 60
    while time.time() < end:
        if job.get("cancel"):
            raise EngineError("Cancelled.")
        if engine_up():
            STATE["starting"] = False
            return
        time.sleep(3)
    STATE["starting"] = False
    raise EngineError("The music engine did not finish loading. Look at its window for the reason.")


def ensure_lm(job):
    """The lyric-writing language model is loaded on first use. False when this computer cannot hold it."""
    if STATE["lm"] is not None:
        return STATE["lm"]
    job["phase"] = "Loading the lyric writer (first time only)…"
    try:
        r = call("/v1/init", {"init_llm": True, "lm_model_path": LM_MODEL}, timeout=1500)
        STATE["lm"] = bool((r.get("data") or {}).get("llm_initialized"))
    except Exception:
        STATE["lm"] = False
    return STATE["lm"]


def lines(text):
    return [l for l in text.splitlines() if l.strip() and not re.fullmatch(r"\s*\[.*\]\s*", l)]


def build(req, smart):
    mode = req.get("mode", "lyrics")
    style = str(req.get("style", "")).strip()
    lyrics = str(req.get("lyrics", "")).strip()
    idea = str(req.get("idea", "")).strip()
    lang = str(req.get("language", "unknown")).strip() or "unknown"
    if not re.fullmatch(r"unknown|[a-z]{2,3}", lang):
        raise ValueError("Bad language.")
    takes = max(1, min(4, int(req.get("takes", 2))))
    dur = str(req.get("duration", "auto")).strip().lower()
    note = ""
    body = {"audio_format": "wav", "batch_size": takes, "vocal_language": lang, "use_random_seed": True}
    if mode == "describe":
        if not idea or len(idea) > 400:
            raise ValueError("Describe the song in 1 to 400 characters.")
        if smart:
            body.update(sample_query=idea, thinking=True)
            lyr, cap = "", idea
        else:
            lyr = lyricwriter.write_lyrics(idea)["lyrics"]
            cap = idea
            note = "The smart lyric writer is not available on this computer, so a basic draft was used. Write your own lyrics for a better song."
            body.update(prompt=cap + ", " + HUMAN, lyrics=lyr, thinking=False)
    elif mode == "instrumental":
        if not style or len(style) > 400:
            raise ValueError("Describe the style in 1 to 400 characters.")
        lyr, cap = "[Instrumental]", style
        body.update(prompt=style + ", " + HUMAN, lyrics=lyr, thinking=False)
    else:
        if not style or len(style) > 400:
            raise ValueError("Describe the style in 1 to 400 characters.")
        if not lyrics:
            raise ValueError("Write the lyrics, or use Describe.")
        if len(lyrics) > 6000:
            raise ValueError("Lyrics are limited to 6000 characters.")
        lyr, cap = lyrics, style
        body.update(prompt=style + ", " + HUMAN, lyrics=lyr, thinking=False)
    if dur not in ("", "auto"):
        d = int(dur)
        if not 10 <= d <= 600:
            raise ValueError("Length must be between 10 and 600 seconds.")
        body["audio_duration"] = d
    elif mode != "describe" or not smart:
        body["audio_duration"] = 120 if mode == "instrumental" else max(45, min(240, int(20 + 7.5 * len(lines(lyr)))))
    return body, lyr, cap, note


def err_text(raw):
    try:
        j = json.loads(raw) if isinstance(raw, str) else raw
        if isinstance(j, dict):
            for k in ("error", "message", "msg"):
                if j.get(k):
                    return str(j[k])[:300]
    except Exception:
        pass
    return "The music engine reported a failure. Look at its window for details."


def submit(body):
    r = call("/release_task", body)
    tid = (r.get("data") or {}).get("task_id")
    if not tid:
        raise EngineError("The music engine did not accept the job: " + str(r.get("error") or r)[:300])
    return tid


def poll(job, tid):
    """Returns (status, item); status 1 = done, 2 = failed."""
    while True:
        if job.get("cancel"):
            raise EngineError("Cancelled.")
        j = call("/query_result", {"task_id_list": [tid]})
        items = j.get("data") or []
        item = next((i for i in items if i.get("task_id") == tid), items[0] if items else None)
        st = item.get("status") if item else 0
        if st in (1, 2):
            return st, item
        time.sleep(2)


def mp3_of(wav):
    try:
        from merger import CREATE as C, find_ffmpeg
        ff = find_ffmpeg()
        if ff:
            subprocess.run([ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(wav), "-codec:a", "libmp3lame", "-q:a", "0", str(wav.with_suffix(".mp3"))], timeout=300, creationflags=C)
    except Exception:
        pass


def attempt(job, body):
    """Send the job and wait for it. If the engine window vanished meanwhile, start it again once."""
    try:
        return poll(job, submit(body))
    except EngineError as e:
        if "Cannot reach" not in str(e) or engine_up():
            raise
        job["phase"] = "The engine stopped. Starting it again…"
        start_engine(force=True)
        wait_engine(job)
        return poll(job, submit(body))


def run(jid):
    job = JOBS[jid]
    req = job["req"]
    t0 = time.time()
    try:
        if not engine_up():
            job["phase"] = "Starting the music engine… the first time can take several minutes."
            start_engine()
            wait_engine(job)
        smart = req.get("mode") == "describe" and ensure_lm(job)
        if smart and not engine_up():                          # loading the lyric writer took the engine down: restart it without
            STATE["lm"], smart = False, False
            job["phase"] = "Restarting the music engine…"
            start_engine(force=True)
            wait_engine(job)
        job["phase"] = "Composing…"
        body, lyr, cap, note = build(req, smart)
        st, item = attempt(job, body)
        if st == 2 and smart:                                  # the lyric writer failed: fall back to the basic draft
            body, lyr, cap, note = build(req, False)
            job["phase"] = "Composing…"
            st, item = attempt(job, body)
        if st == 2:
            raise EngineError(err_text(item.get("result") if item else None))
        raw = item.get("result")
        results = json.loads(raw) if isinstance(raw, str) else (raw or [])
        if not results:
            raise EngineError("The engine finished but returned no audio.")
        job["phase"] = "Saving…"
        sid = uuid.uuid4().hex[:12]
        d = SONGS / sid
        d.mkdir(parents=True, exist_ok=True)
        takes = []
        for n, r in enumerate(results[:4], 1):
            f = r.get("file")
            if not f:
                continue
            with urllib.request.urlopen(ENGINE + f if f.startswith("/") else f, timeout=300) as resp, open(d / f"take{n}.wav", "wb") as out:
                shutil.copyfileobj(resp, out)
            mp3_of(d / f"take{n}.wav")
            m = r.get("metas") or {}
            if not lyr and r.get("lyrics"):
                lyr = r["lyrics"]
            if cap == req.get("idea") and r.get("prompt"):
                cap = r["prompt"]
            takes.append({"n": n, "bpm": m.get("bpm"), "key": m.get("keyscale"), "seconds": m.get("duration"),
                          "mp3": (d / f"take{n}.mp3").exists()})
        if not takes:
            raise EngineError("The engine returned results without audio files.")
        title = str(req.get("title") or "").strip()[:80] or lyricwriter.make_title(str(req.get("idea") or req.get("style") or ""), lyr)
        (d / "lyrics.txt").write_text(lyr + "\n", encoding="utf-8")
        meta = {"title": title, "created": time.strftime("%Y-%m-%dT%H:%M:%S"), "style": cap, "mode": req.get("mode"), "takes": takes,
                "request": {k: req.get(k) for k in ("mode", "idea", "style", "lyrics", "language", "duration", "takes", "title")},
                "engine": "ACE-Step 1.5 (open model, run locally)"}
        (d / "song.json").write_text(json.dumps(meta, indent=2), encoding="utf-8")
        job.update(state="done", result={"id": sid, "title": title, "style": cap, "lyrics": lyr, "takes": takes, "note": note,
                                         "seconds": int(time.time() - t0)})
    except (EngineError, ValueError) as e:
        msg = str(e)
        if "Cannot reach" in msg:
            msg += " Look at the window called 'ACE-Step engine': it shows why it stopped (often not enough graphics memory). Close other programs that use the GPU and try again."
        job.update(state="failed", error=msg)
    except Exception as e:
        job.update(state="failed", error=f"{type(e).__name__}: {e}")


@bp.route("/song/status")
def status():
    return jsonify(installed=engine_dir() is not None, up=engine_up(), starting=STATE["starting"])


@bp.route("/song/engine/start", methods=["POST"])
def engine_start():
    try:
        start_engine()
        return jsonify(ok=True)
    except EngineError as e:
        return jsonify(error=str(e)), 400


@bp.route("/song/make", methods=["POST"])
def make():
    req = request.get_json(force=True, silent=True) or {}
    try:
        build(req, False)                                     # validate now so mistakes show at once
    except (ValueError, TypeError) as e:
        return jsonify(error=str(e)), 400
    with LOCK:
        if sum(j["state"] == "working" for j in JOBS.values()) >= 3:
            return jsonify(error="Three songs are being made already. Try again in a moment."), 429
        jid = uuid.uuid4().hex[:12]
        JOBS[jid] = {"state": "working", "phase": "Starting…", "req": req, "t0": time.time()}
    threading.Thread(target=run, args=(jid,), daemon=True).start()
    return jsonify(job=jid)


@bp.route("/song/job/<jid>")
def job(jid):
    j = JOBS.get(jid)
    if not j:
        return jsonify(error="Unknown job. The site was restarted; make the song again."), 404
    out = {"state": j["state"], "phase": j.get("phase", ""), "elapsed": int(time.time() - j["t0"])}
    if j["state"] == "done":
        out["result"] = j["result"]
    if j["state"] == "failed":
        out["error"] = j.get("error", "Failed.")
    return jsonify(out)


@bp.route("/song/cancel/<jid>", methods=["POST"])
def cancel(jid):
    if jid in JOBS:
        JOBS[jid]["cancel"] = True
    return jsonify(ok=True)


@bp.route("/song/library")
def library():
    items = []
    if SONGS.is_dir():
        for d in SONGS.iterdir():
            if not re.fullmatch(r"[0-9a-f]{12}", d.name) or not (d / "song.json").exists():
                continue
            try:
                m = json.loads((d / "song.json").read_text(encoding="utf-8"))
                lyr = (d / "lyrics.txt").read_text(encoding="utf-8") if (d / "lyrics.txt").exists() else ""
            except Exception:
                continue
            items.append({"id": d.name, "title": m.get("title"), "created": m.get("created"), "style": m.get("style"), "lyrics": lyr,
                          "takes": m.get("takes") or [], "request": m.get("request") or {}})
    items.sort(key=lambda x: x["created"] or "", reverse=True)
    return jsonify(items=items)


@bp.route("/song/file/<sid>/<name>")
def file(sid, name):
    if not re.fullmatch(r"[0-9a-f]{12}", sid) or not re.fullmatch(r"take[1-4]\.(wav|mp3)", name):
        return "Not found", 404
    p = SONGS / sid / name
    if not p.exists():
        return "Not found", 404
    title = "song"
    try:
        title = re.sub(r"[^\w\- ]+", "", json.loads((SONGS / sid / "song.json").read_text(encoding="utf-8")).get("title") or "song").strip() or "song"
    except Exception:
        pass
    ext = name.rsplit(".", 1)[1]
    return send_file(p, mimetype="audio/mpeg" if ext == "mp3" else "audio/wav", as_attachment=request.args.get("dl") == "1",
                     download_name=f"{title} ({name.split('.')[0].replace('take', 'version ')}).{ext}", conditional=True)


@bp.route("/song/delete", methods=["POST"])
def delete():
    sid = str((request.get_json(force=True, silent=True) or {}).get("id", ""))
    if not re.fullmatch(r"[0-9a-f]{12}", sid):
        return jsonify(error="Bad id."), 400
    shutil.rmtree(SONGS / sid, ignore_errors=True)
    return jsonify(ok=True)
