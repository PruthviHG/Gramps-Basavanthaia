"""Gramps Basavanthaia as an MCP server (stdio), so an AI app on this computer (Claude Desktop, Claude Code, Cursor...) can make voiceovers
and put them on videos. It runs the project's own code inside this process, so run.bat does NOT need to be running (set GRAMPS_SITE=1 to use a running site instead).

Tools: list_voices, speak, add_voiceover_to_video, music_video_analyze, music_video_render.   Fish Audio voices are not offered.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
import wave
import io
from pathlib import Path

BASE = Path(__file__).resolve().parent
_OUT = sys.stdout
sys.stdout = sys.stderr          # anything the project prints must never reach the protocol channel
USE_SITE = bool(os.environ.get("GRAMPS_SITE"))
sys.path.insert(0, str(BASE))
SITE = f"http://127.0.0.1:{os.environ.get('OSR_PORT', '47821')}"
VIDEO_SITE = f"http://127.0.0.1:{os.environ.get('OSR_VIDEO_PORT', '47822')}"   # the Video site hosts the Music Video studio
OUT = Path(os.environ.get("GRAMPS_OUT", BASE / "voiceovers"))
CHUNK = 1800
CREATE = getattr(subprocess, "CREATE_NO_WINDOW", 0)


_CLIENTS = {}


def _client(which):
    if which not in _CLIENTS:
        os.chdir(BASE)
        if which == "audio":
            import app as site
            _CLIENTS[which] = site.app
        else:
            import video_app
            _CLIENTS[which] = video_app.build(lambda: None, lambda: None)
    return _CLIENTS[which].test_client()


def call(path, body=None):
    if USE_SITE:
        req = urllib.request.Request(SITE + path, data=None if body is None else json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=600) as r:
                return r.read()
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read()).get("error", "")
            except Exception:
                msg = ""
            raise RuntimeError(msg or f"the voice engine answered {e.code}")
        except OSError:
            raise RuntimeError("The site is not running. Start run.bat first, then try again.")
    c = _client("audio")
    r = c.get(path) if body is None else c.post(path, json=body)
    if r.status_code >= 400:
        try:
            msg = (r.get_json() or {}).get("error", "")
        except Exception:
            msg = ""
        raise RuntimeError(msg or f"the voice engine answered {r.status_code}")
    return r.get_data()


def voices():
    return list(json.loads(call("/voices")))


def pieces(text):
    out, cur = [], ""
    for s in re.split(r"(?<=[.!?…])\s+|\n{2,}", text):
        s = s.strip()
        while len(s) > CHUNK:
            cut = s.rfind(" ", 0, CHUNK) or CHUNK
            out.append(s[:cut].strip()); s = s[cut:].strip()
        if not s:
            continue
        if len(cur) + len(s) + 1 > CHUNK and cur:
            out.append(cur); cur = s
        else:
            cur = (cur + " " + s).strip()
    if cur:
        out.append(cur)
    return out


def unique(p):
    p = Path(p)
    n = 1
    while p.exists():
        p = p.with_name(f"{p.stem}-{n}{p.suffix}"); n += 1
    return p


def speak(a):
    text = str(a.get("text", "")).strip()
    if not text:
        raise RuntimeError("text is empty")
    voice = a.get("voice")
    if voice and voice not in {v["id"] for v in voices()}:
        raise RuntimeError("unknown voice; call list_voices")
    speed = max(0.5, min(2.0, float(a.get("speed", 1.0))))
    frames, params = [], None
    for p in pieces(text):
        body = {"text": p, "speed": speed, "emotion": str(a.get("emotion", "natural"))[:24], "autotag": bool(a.get("autotag", False))}
        if voice:
            body["voice"] = voice
        with wave.open(io.BytesIO(call("/tts", body))) as w:
            params = params or w.getparams()
            frames.append(w.readframes(w.getnframes()))
    out = Path(a["output_path"]) if a.get("output_path") else OUT / "voiceover.wav"
    out.parent.mkdir(parents=True, exist_ok=True)
    out = unique(out)
    with wave.open(str(out), "wb") as w:
        w.setnchannels(params.nchannels); w.setsampwidth(params.sampwidth); w.setframerate(params.framerate)
        w.writeframes(b"".join(frames))
    secs = sum(len(f) for f in frames) / (params.framerate * params.nchannels * params.sampwidth)
    return f"Saved {out} ({secs:.1f} s)"


def ffmpeg():
    f = os.environ.get("FFMPEG_BINARY") or shutil.which("ffmpeg")
    if not f:
        try:
            import imageio_ffmpeg
            f = imageio_ffmpeg.get_ffmpeg_exe()
        except Exception:
            pass
    if not f:
        raise RuntimeError("FFmpeg was not found. Run this server with the project's Python (run.bat installs it).")
    return f


def has_audio(ff, p):
    r = subprocess.run([ff, "-hide_banner", "-i", str(p)], capture_output=True, text=True, creationflags=CREATE)
    return "Audio:" in (r.stderr or "")


def add_voiceover(a):
    v, au = Path(str(a.get("video_path", ""))), Path(str(a.get("audio_path", "")))
    if not v.is_file() or not au.is_file():
        raise RuntimeError("video_path or audio_path does not exist on this computer")
    ff = ffmpeg()
    keep = bool(a.get("keep_original_audio", False))
    vdb, odb = float(a.get("voiceover_db", 0)), float(a.get("original_db", -15))
    start = max(0.0, float(a.get("start_seconds", 0)))
    out = unique(Path(a["output_path"]) if a.get("output_path") else v.with_name(v.stem + "-voiceover" + (v.suffix if v.suffix.lower() in (".mp4", ".mov", ".mkv", ".m4v") else ".mp4")))
    vo = f"[1:a]volume={vdb}dB" + (f",adelay={int(start * 1000)}:all=1" if start else "") + "[vo]"
    if keep and has_audio(ff, v):
        fc = f"[0:a]volume={odb}dB[o];{vo};[o][vo]amix=inputs=2:normalize=0:duration=longest[m]"
        amap = "[m]"
    else:
        fc, amap = vo, "[vo]"
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-y", "-i", str(v), "-i", str(au), "-filter_complex", fc,
           "-map", "0:v:0", "-map", amap, "-c:v", "copy", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart", str(out)]
    r = subprocess.run(cmd, capture_output=True, text=True, creationflags=CREATE)
    if r.returncode != 0:
        raise RuntimeError("FFmpeg failed: " + (r.stderr or "")[-300:])
    return f"Saved {out} (picture untouched; voiceover {'mixed with the original sound' if keep else 'replaces the original sound'})"


def _multipart(fields, fname, data):
    b = "----gramps" + os.urandom(8).hex()
    body = b""
    for k, v in fields.items():
        body += f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
    body += f'--{b}\r\nContent-Disposition: form-data; name="file"; filename="{fname}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode() + data + f"\r\n--{b}--\r\n".encode()
    return body, f"multipart/form-data; boundary={b}"


def _video_call(path, body=None, ctype=None):
    if USE_SITE:
        req = urllib.request.Request(VIDEO_SITE + path, data=body, headers={"Content-Type": ctype} if ctype else {})
        try:
            with urllib.request.urlopen(req, timeout=600) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read()).get("error", "")
            except Exception:
                msg = ""
            raise RuntimeError(msg or f"the Video site answered {e.code}")
        except OSError:
            raise RuntimeError("The Video site is not running. Start run.bat first, then try again.")
    c = _client("video")
    r = c.get(path) if body is None else c.post(path, data=body, content_type=ctype)
    j = r.get_json() or {}
    if r.status_code >= 400:
        raise RuntimeError(j.get("error") or f"the Video engine answered {r.status_code}")
    return j


_EMB = {}


def _video_url():
    """Address the render browser opens: the running site, or a private one started inside this process (no window, no run.bat)."""
    if USE_SITE:
        return VIDEO_SITE
    if "u" not in _EMB:
        import threading
        from werkzeug.serving import make_server
        _client("video")
        srv = make_server("127.0.0.1", 0, _CLIENTS["video"], threaded=True)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        _EMB["u"] = f"http://127.0.0.1:{srv.server_port}"
    return _EMB["u"]


def mv_analyze(a):
    src = Path(str(a.get("audio_path", ""))).expanduser()
    if not src.is_file():
        raise RuntimeError("audio_path must be a song file on this computer.")
    start, length = float(a.get("start_seconds", 0) or 0), float(a.get("length_seconds", 30) or 30)
    body, ct = _multipart({"start": start, "length": length}, src.name, src.read_bytes())
    jid = _video_call("/mv/analyze", body, ct)["id"]
    import time
    t0 = time.time()
    while time.time() - t0 < 600:
        j = _video_call(f"/mv/job/{jid}")
        if j.get("state") == "done":
            tl = j["timeline"]
            return jid, tl
        if j.get("state") == "error":
            raise RuntimeError(j.get("error") or "The analysis failed.")
        time.sleep(1.0)
    raise RuntimeError("The analysis took too long.")


def music_video_analyze(a):
    jid, tl = mv_analyze(a)
    return (f"Analysed: {len(tl.get('notes', []))} notes over {tl['duration']:.1f} s"
            + (f", about {tl['bpm']:.0f} BPM" if tl.get("bpm") else "")
            + f". Call music_video_render to make the video.")


def _browser_exe():
    env = os.environ.get("GRAMPS_BROWSER")
    if env and Path(env).is_file():
        return env
    cands = []
    for root in (os.environ.get("ProgramFiles"), os.environ.get("ProgramFiles(x86)"), os.environ.get("LOCALAPPDATA")):
        if root:
            cands += [Path(root) / "BraveSoftware/Brave-Browser/Application/brave.exe", Path(root) / "Google/Chrome/Application/chrome.exe", Path(root) / "Microsoft/Edge/Application/msedge.exe"]
    for c in cands:
        if c.is_file():
            return str(c)
    return None


RES = {"480p": (480, 854), "720p": (720, 1280), "1080p": (1080, 1920), "4k": (2160, 3840)}


def music_video_render(a):
    try:
        from playwright.sync_api import sync_playwright
    except Exception:
        raise RuntimeError("Rendering from here needs the Playwright package. Start run.bat once (it installs it).")
    jid, tl = mv_analyze(a)
    res = str(a.get("resolution", "1080p")).lower()
    if res not in RES:
        raise RuntimeError("resolution must be one of: " + ", ".join(RES))
    short, long_ = RES[res]
    vertical = a.get("orientation", "vertical") != "horizontal"
    W, H = (short, long_) if vertical else (long_, short)
    fps = 60 if int(a.get("fps", 30) or 30) >= 60 else 30
    mbps = {"480p": 4, "720p": 7, "1080p": 14, "4k": 45}[res] * (1.5 if fps == 60 else 1)
    out = Path(str(a.get("output_path") or (OUT / f"marble-video-{jid}.mp4"))).expanduser()
    out.parent.mkdir(parents=True, exist_ok=True)
    out = unique(out)
    title = str(a.get("title", "")).strip()[:40]
    shape = str(a.get("shape", "mix"))
    teams = a.get("teams") or {}
    exe = _browser_exe()
    got = {"f": None, "n": 0}
    with sync_playwright() as p:
        kw = {"args": ["--ignore-gpu-blocklist", "--enable-gpu-rasterization", "--enable-unsafe-swiftshader"], "headless": True}
        if exe:
            kw["executable_path"] = exe
        b = p.chromium.launch(**kw)
        try:
            pg = b.new_page(); pg.set_default_timeout(0)
            got["f"] = open(out, "wb")
            def sink(_src, chunk):
                import base64
                got["f"].write(base64.b64decode(chunk)); got["n"] += 1
            pg.expose_binding("__sink", sink)
            pg.goto(_video_url() + "/mv/")
            pg.wait_for_function("window.__mv")
            r = pg.evaluate("""async (a) => {
              const m = window.__mv, tl = await fetch('/mv/job/' + a.jid).then(r => r.json()).then(j => j.timeline);
              const au = await fetch('/mv/clip/' + a.jid).then(r => r.blob()); await m.loadFont();
              const base = m.groupsFromTimeline(tl, m.defaultCount(tl)), versus = a.teams.A ? { on: true, A: a.teams.A, B: a.teams.B || 'TEAM B' } : { on: false, A: '', B: '' };
              const shapes = ['lantern', 'speaker', 'tile', 'tube', 'bar', 'pad'], cols = ['gold', 'cyan', 'pink', 'violet', 'rainbow', 'rainbow'];
              const parts = base.map((_, i) => ({ name: '', shape: a.shape === 'mix' ? shapes[i % 6] : a.shape, colour: cols[i % 6], side: versus.on ? (i % 2 ? 'B' : 'A') : 'A' }));
              try {
                const blob = await m.exportVideo({ song: m.buildSong(base, parts, tl.duration), title: a.title, versus, audio: au, W: a.W, H: a.H, fps: a.fps, mbps: a.mbps, codec: 'compat', handle: null, onProgress: () => {} });
                const buf = new Uint8Array(await blob.arrayBuffer());
                for (let i = 0; i < buf.length; i += 3 * 1024 * 1024) {
                  const part = buf.subarray(i, i + 3 * 1024 * 1024); let s = ''; for (let k = 0; k < part.length; k += 0x8000) s += String.fromCharCode.apply(null, part.subarray(k, k + 0x8000));
                  await window.__sink(btoa(s));
                }
                return { ok: true, size: buf.length };
              } catch (e) { return { error: String(e.message || e) }; }
            }""", {"jid": jid, "title": title, "shape": shape, "teams": teams, "W": W, "H": H, "fps": fps, "mbps": mbps})
        finally:
            if got["f"]:
                got["f"].close()
            b.close()
    if r.get("error"):
        out.unlink(missing_ok=True)
        raise RuntimeError(r["error"])
    return f"Saved {out} ({W}x{H}, {fps} fps, {tl['duration']:.1f} s, {len(tl.get('notes', []))} notes" + ")"


TOOLS = [
    {"name": "list_voices", "description": "List the available voices (id, name, accent, gender).", "inputSchema": {"type": "object", "properties": {}}},
    {"name": "speak", "description": "Turn text into a voiceover and save it as a WAV file on this computer. Returns the file path.",
     "inputSchema": {"type": "object", "required": ["text"], "properties": {
         "text": {"type": "string"}, "voice": {"type": "string", "description": "id from list_voices (optional)"},
         "speed": {"type": "number", "minimum": 0.5, "maximum": 2}, "emotion": {"type": "string", "description": "natural, warm, cheerful, calm, dramatic, ..."},
         "output_path": {"type": "string", "description": "where to save (optional; default: the voiceovers folder)"}}}},
    {"name": "add_voiceover_to_video", "description": "Put a voiceover (audio file) on a video file on this computer. The picture is copied untouched. Returns the new file path.",
     "inputSchema": {"type": "object", "required": ["video_path", "audio_path"], "properties": {
         "video_path": {"type": "string"}, "audio_path": {"type": "string"},
         "keep_original_audio": {"type": "boolean", "description": "mix with the video's own sound instead of replacing it"},
         "voiceover_db": {"type": "number", "description": "voiceover volume change in dB (default 0)"},
         "original_db": {"type": "number", "description": "original sound volume change in dB when kept (default -15)"},
         "start_seconds": {"type": "number", "description": "when the voiceover starts (default 0)"}, "output_path": {"type": "string"}}}},
    {"name": "music_video_analyze", "description": "Analyse a song (notes, beats, hits) for the Music Video studio. Returns a summary.",
     "inputSchema": {"type": "object", "required": ["audio_path"], "properties": {
         "audio_path": {"type": "string"}, "start_seconds": {"type": "number", "description": "where in the song to start (default 0)"},
         "length_seconds": {"type": "number", "description": "5 to 120 seconds (default 30)"}}}},
    {"name": "music_video_render", "description": "Make a finished music video (MP4) from a song: a glass marble lands on a lit instrument at every note. Renders in the user's own browser engine (Brave, Chrome or Edge), so a GPU makes it fast. Needs the Playwright package (installed by run.bat); the site does not have to be running.",
     "inputSchema": {"type": "object", "required": ["audio_path"], "properties": {
         "audio_path": {"type": "string"}, "start_seconds": {"type": "number"}, "length_seconds": {"type": "number", "description": "5 to 120 (default 30)"},
         "title": {"type": "string", "description": "text shown at the top of the video"},
         "shape": {"type": "string", "enum": ["mix", "lantern", "speaker", "tile", "tube", "bar", "pad"], "description": "instrument shape (mix = a different one per part)"},
         "teams": {"type": "object", "description": "optional two-team mode, e.g. {\"A\": \"CLASSICS\", \"B\": \"NURSERY\"}"},
         "resolution": {"type": "string", "enum": ["480p", "720p", "1080p", "4k"]}, "orientation": {"type": "string", "enum": ["vertical", "horizontal"]},
         "fps": {"type": "number", "enum": [30, 60]}, "output_path": {"type": "string"}}}},
]


def handle(m):
    mid, method = m.get("id"), m.get("method", "")
    if mid is None:
        return None
    def ok(r): return {"jsonrpc": "2.0", "id": mid, "result": r}
    if method == "initialize":
        return ok({"protocolVersion": (m.get("params") or {}).get("protocolVersion", "2025-03-26"), "capabilities": {"tools": {}}, "serverInfo": {"name": "gramps-voiceover", "version": "1"}})
    if method == "tools/list":
        return ok({"tools": TOOLS})
    if method == "ping":
        return ok({})
    if method == "tools/call":
        p = m.get("params") or {}
        a = p.get("arguments") or {}
        try:
            n = p.get("name")
            if n == "list_voices":
                txt = "\n".join(f"{v['id']} - {v.get('name')} ({v.get('accent') or ''} {v.get('gender') or ''})".replace("  ", " ") for v in voices())
            elif n == "speak":
                txt = speak(a)
            elif n == "music_video_analyze":
                txt = music_video_analyze(a)
            elif n == "music_video_render":
                txt = music_video_render(a)
            elif n == "add_voiceover_to_video":
                txt = add_voiceover(a)
            else:
                return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "unknown tool"}}
            return ok({"content": [{"type": "text", "text": txt}]})
        except Exception as e:
            return ok({"isError": True, "content": [{"type": "text", "text": str(e)}]})
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "method not found"}}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            r = handle(json.loads(line))
        except Exception as e:
            print("error:", e, file=sys.stderr); continue
        if r is not None:
            _OUT.write(json.dumps(r) + "\n"); _OUT.flush()


if __name__ == "__main__":
    main()
