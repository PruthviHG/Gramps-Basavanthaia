"""
Gramps Basavanthaia - text to speech + audio tools.

Backend: a small Flask server that
  * serves the web app (static/),
  * runs the local Kokoro voice engine (free, private, commercial-friendly) with emotion shaping.

Everything else (audio tools, transcription, exports) runs in the browser.
"""
import mimetypes
import threading
import os
import re
from pathlib import Path

from flask import Flask, jsonify, request, send_file, send_from_directory

# Windows can map .js to text/plain in the registry, which breaks ES modules.
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("text/css", ".css")
mimetypes.add_type("image/svg+xml", ".svg")

BASE_DIR = Path(__file__).resolve().parent
STATIC_DIR = BASE_DIR / "static"
CACHE_DIR = BASE_DIR / "cache"
CACHE_DIR.mkdir(exist_ok=True)

MAX_REQUEST_CHARS = 2500        # one chunk; the browser sends long texts in pieces
VOICE_RE = re.compile(r"^[A-Za-z0-9_-]{5,80}$")
SAMPLE_TEXT = "Hello! This is a short sample, so you can hear how this voice sounds."
EXT = {"audio/wav": "wav", "audio/mpeg": "mp3"}

app = Flask(__name__, static_folder=str(STATIC_DIR), static_url_path="/static")

try:
    from syscheck import bp as _sys_bp
    app.register_blueprint(_sys_bp)
except Exception:
    pass

try:                                   # accurate local transcription (optional component)
    from asr_local import bp as _asr_bp
    app.register_blueprint(_asr_bp)
except Exception:                      # numpy/flask are always present; faster-whisper itself is checked per request
    pass


try:                                   # background music: script analysis + local music generator
    from musicgen import bp as _music_bp
    app.register_blueprint(_music_bp)
except Exception as _e:
    print('[music] not available:', _e)


try:                                   # exact file facts for the audio comparison (needs FFmpeg)
    from compare import bp as _cmp_bp
    app.register_blueprint(_cmp_bp)
except Exception as _e:
    print('[compare] not available:', _e)


@app.after_request
def no_stale_cache(resp):
    # Always revalidate so an updated file is never hidden behind a cached copy.
    if request.path == "/" or request.path.startswith("/static/"):
        resp.headers["Cache-Control"] = "no-cache"
    # Cross-origin isolation lets the in-browser speech engine use several CPU threads (much faster).
    resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
    resp.headers["Cross-Origin-Embedder-Policy"] = "credentialless"
    return resp


# --------------------------------------------------------------------------- engine

def pick_engine():
    """Local Kokoro voices: free, private, and licensed for commercial use."""
    try:
        import kokoro_onnx  # noqa: F401
        import numpy  # noqa: F401
    except ImportError as e:
        raise SystemExit(
            f"\n  The voice engine is not installed ({e}).\n"
            "  Run:  pip install -r requirements.txt     (or use the Start script, which does it for you)\n")
    from local_tts import LocalEngine
    return LocalEngine(Path(os.environ.get("OSR_MODELS_DIR", BASE_DIR / "models")))


ENGINE = pick_engine()
try:
    from fishtts import Fish
    FISH = Fish()
except Exception as _e:
    print("  Fish voices unavailable:", _e)
    FISH = None
try:
    from voxtts import Studio
    STUDIO = Studio(ENGINE)
except Exception as _e:                       # the studio voice is optional: the standard voices always work
    print("  Studio voice unavailable:", _e)
    STUDIO = None


# --------------------------------------------------------------------------- routes

@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/info")
def info():
    d = ENGINE.info()
    d["studio"] = STUDIO.info() if STUDIO else {"status": "off", "progress": 0, "detail": ""}
    if STUDIO and ENGINE.status == "ready":
        STUDIO.start()                         # downloads/loads in the background the first time; no-op when not installed
    return jsonify(d)


@app.route("/design/preview", methods=["POST"])
def design_preview():
    body = request.get_json(force=True, silent=True) or {}
    try:
        return app.response_class(ENGINE.design(*_design_args(body), DESIGN_PREVIEW), mimetype="audio/wav")
    except Exception as e:
        return jsonify({"error": str(e)}), 400


@app.route("/prepare-best", methods=["POST"])
def prepare_best():
    ok = ENGINE.prepare_best()
    return jsonify({"started": bool(ok)})


@app.route("/voices")
def voices():
    fv = FISH.voices() if FISH else []
    return jsonify([{k: v for k, v in x.items() if not k.startswith("_")} for x in fv + list(ENGINE.voices())])


@app.route("/fish/add", methods=["POST"])
def fish_add():
    if not FISH or not FISH.enabled():
        return jsonify({"error": "Add your Fish Audio key to fish_key.txt first."}), 400
    try:
        vid = FISH.add((request.get_json(force=True, silent=True) or {}).get("link", ""))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify({"id": vid})


@app.route("/tts/cancel", methods=["POST"])
def tts_cancel():
    return "", 204


@app.route("/voice/warm", methods=["POST"])
def voice_warm():
    return "", 204


@app.route("/tts", methods=["POST"])
def tts():
    body = request.get_json(force=True, silent=True) or {}
    text = str(body.get("text", "")).strip()
    if not text:
        return jsonify({"error": "No text provided"}), 400
    if len(text) > MAX_REQUEST_CHARS:
        return jsonify({"error": f"Chunk too long ({len(text)} > {MAX_REQUEST_CHARS})"}), 413
    voice = body.get("voice")
    if FISH and isinstance(voice, str) and voice.startswith("fish_") and FISH.has_voice(voice):
        try:
            return app.response_class(FISH.synth(text, voice, float(body.get("speed", 1.0))), mimetype="audio/wav")
        except Exception as e:
            app.logger.warning("Fish voice failed: %s", e)
            if ENGINE.status != "ready":
                return jsonify({"error": str(e)}), 502
            voice = ENGINE.voices()[0]["id"]        # keep going with the standard voice rather than stopping
    if ENGINE.status != "ready":
        return jsonify({"error": ENGINE.detail or "The voice engine is still starting."}), 503
    voice = body.get("voice")
    if not isinstance(voice, str) or not VOICE_RE.match(voice) or not ENGINE.has_voice(voice):
        voice = ENGINE.voices()[0]["id"]
    try:
        speed = max(0.5, min(2.0, float(body.get("speed", 1.0))))
        pitch = max(-6.0, min(6.0, float(body.get("pitch", 0.0))))
    except (TypeError, ValueError):
        return jsonify({"error": "speed and pitch must be numbers"}), 400
    style = str(body.get("emotion", "natural"))[:20]
    quality = "best" if body.get("quality") == "best" else "fast"
    try:
        o = body.get("opts") if isinstance(body.get("opts"), dict) else {}
        def num(k, lo, hi):
            try:
                return None if o.get(k) is None else max(lo, min(hi, float(o[k])))
            except (TypeError, ValueError):
                return None
        if STUDIO and STUDIO.ready():
            try:
                data = STUDIO.synth(text, voice, speed, style, sentence=num("sentence", 0.0, 3.0), paragraph=num("paragraph", 0.0, 6.0))
                return app.response_class(data, mimetype="audio/wav")
            except Exception as e:             # never leave the person without audio: fall back to the standard voice
                app.logger.warning("Studio voice failed, using the standard voice: %s", e)
        data = ENGINE.synth(text, voice, speed, style, quality=quality, sentence=num("sentence", 0.0, 3.0), paragraph=num("paragraph", 0.0, 6.0))
    except Exception as e:
        app.logger.exception("TTS failed")
        return jsonify({"error": f"{type(e).__name__}: {e}"}), 500
    return app.response_class(data, mimetype=ENGINE.mime)


@app.route("/sample/<voice_id>")
def sample(voice_id):
    if FISH and voice_id.startswith("fish_") and VOICE_RE.match(voice_id) and FISH.has_voice(voice_id):
        path = CACHE_DIR / f"sample_{voice_id}.wav"
        if not path.exists():
            try:
                path.write_bytes(FISH.synth(SAMPLE_TEXT, voice_id))
            except Exception as e:
                return str(e), 502
        return send_file(path, mimetype="audio/wav", as_attachment=False)
    if not VOICE_RE.match(voice_id) or not ENGINE.has_voice(voice_id):
        return "Voice not found", 404
    if ENGINE.status != "ready":
        return "The voice engine is still starting.", 503
    path = CACHE_DIR / f"sample_{ENGINE.name}_{voice_id}.{EXT[ENGINE.mime]}"
    if not path.exists():
        try:
            path.write_bytes(ENGINE.synth(SAMPLE_TEXT, voice_id))
        except Exception as e:
            app.logger.exception("Sample failed")
            return str(e), 500
    return send_file(path, mimetype=ENGINE.mime, as_attachment=False)


# --------------------------------------------------------------------------- app-like behaviour

import threading
import time

_tabs = set()
_tabs_lock = threading.Lock()
_AUTOQUIT = os.environ.get("OSR_AUTOQUIT") == "1"


def _same_origin_request():
    """Only this site's own pages (or a local script) may call the control routes, never another website."""
    site = request.headers.get("Sec-Fetch-Site")
    return site in (None, "same-origin", "none")


def _stop_server():
    print("\n  Gramps Basavanthaia is stopping.\n")
    os._exit(0)


def tab_hello(tab):
    with _tabs_lock:
        _tabs.add(tab)


def tab_bye(tab):
    with _tabs_lock:
        _tabs.discard(tab)
        empty = not _tabs
    if _AUTOQUIT and empty:
        def later():
            time.sleep(10)                     # a reload opens the page again within this time
            with _tabs_lock:
                still_empty = not _tabs
            if still_empty:
                _stop_server()
        threading.Thread(target=later, daemon=True).start()


@app.route("/hello", methods=["POST"])
def hello():
    if not _same_origin_request():
        return "", 403
    tab_hello(request.get_data(as_text=True)[:40])
    return "", 204


@app.route("/bye", methods=["POST"])
def bye():
    if not _same_origin_request():
        return "", 403
    tab_bye(request.get_data(as_text=True)[:40])
    return "", 204


@app.route("/quit", methods=["POST"])
def quit_server():
    if not _same_origin_request():
        return "", 403
    threading.Timer(0.3, _stop_server).start()
    return "", 204


def _browser_candidates():
    """Chrome / Edge, so the site can open in its own app-style window (no tabs or address bar)."""
    import shutil
    c = []
    if os.name == "nt":
        roots = [os.environ.get(k) for k in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA")]
        for r in filter(None, roots):
            c += [Path(r) / "Google/Chrome/Application/chrome.exe", Path(r) / "Microsoft/Edge/Application/msedge.exe"]
    else:
        c += [shutil.which(n) for n in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge")]
        c += [Path("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"), Path("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")]
    return [Path(x) for x in c if x and Path(x).exists()]


def open_browser_later(url):
    import subprocess
    import webbrowser

    def go():
        if os.environ.get("OSR_APPWINDOW", "0") == "1":
            for exe in _browser_candidates():
                try:
                    subprocess.Popen([str(exe), f"--app={url}", "--window-size=1440,900"],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    return
                except OSError:
                    continue
        webbrowser.open(url)
    threading.Timer(1.2, go).start()


def _already_running(port):
    import socket
    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


def start_video_site(port):
    """The video tools are their own website (second port), served by this same process so one window runs both."""
    try:
        from werkzeug.serving import make_server
        import video_app
        srv = make_server("127.0.0.1", port, video_app.build(tab_hello, tab_bye), threaded=True)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
    except Exception as ex:
        print("video site could not start:", ex)


if __name__ == "__main__":
    port = int(os.environ.get("OSR_PORT", "5000"))
    url = f"http://127.0.0.1:{port}"
    if _already_running(port):                 # started twice: just open the existing one
        print(f"\n  Gramps Basavanthaia is already running -> {url}\n")
        if os.environ.get("OSR_NO_BROWSER") != "1":
            open_browser_later(url)
            time.sleep(2.5)
        raise SystemExit(0)
    start_video_site(port + 1)
    try:
        import asr_local
        asr_local.prefetch()
    except Exception:
        pass
    print(f"\n  Gramps Basavanthaia is running ->  {url}\n  Video tools (separate site) ->  http://127.0.0.1:{port + 1}\n  (close this window or press Ctrl+C to stop)\n")
    if os.environ.get("OSR_NO_BROWSER") != "1":
        open_browser_later(url)
    app.run(host="127.0.0.1", port=port, threaded=True)
