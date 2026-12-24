"""
Gramps Basavanthaia - Fish Audio S3 Pro text to speech + audio/video tools.

Backend: a Flask server that
  * serves the web app (static/),
  * runs Fish Audio S3 Pro voices with natural Auto-Tagging and audio leveling.

All other tools (transcription, translation, audio/video editing, music/songs, YouTube analyzer) remain enabled.
"""
import mimetypes
import os
import re
import threading
import time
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

MAX_REQUEST_CHARS = 2500        # one chunk; the browser sends long texts in cohesive pieces
VOICE_RE = re.compile(r"^[A-Za-z0-9_-]{5,80}$")
SAMPLE_TEXT = "Hello! This is a short sample, so you can hear how natural and expressive this voice sounds."

app = Flask(__name__, static_folder=str(STATIC_DIR), static_url_path="/static")

try:
    from syscheck import bp as _sys_bp
    app.register_blueprint(_sys_bp)
except Exception:
    pass

try:                                   # voiceover API for programs and AI agents (off until api_keys.txt exists)
    from api import bp as _api_bp, gate as _api_gate
    app.register_blueprint(_api_bp)
    app.before_request(_api_gate)
except Exception as _e:
    print('[api] not available:', _e)

try:                                   # Song Studio: full songs from the ACE-Step engine
    from songs import bp as _songs_bp
    app.register_blueprint(_songs_bp)
except Exception as _e:
    print('[songs] not available:', _e)

try:                                   # audio mixer: volume, speed and time per track, lossless
    from mixer import bp as _mix_bp
    app.register_blueprint(_mix_bp)
except Exception as _e:
    print('[mixer] not available:', _e)

try:                                   # Spleeter music and vocal separator
    from vocalsep import bp as _sep_bp
    app.register_blueprint(_sep_bp)
except Exception as _e:
    print('[separator] not available:', _e)

try:                                   # who says what, from a free AI service (several-characters mode)
    from labeler import bp as _lab_bp
    app.register_blueprint(_lab_bp)
except Exception as _e:
    print('[labeler] not available:', _e)

try:                                   # accurate local transcription (optional component)
    from asr_local import bp as _asr_bp
    app.register_blueprint(_asr_bp)
except Exception:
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


# --------------------------------------------------------------------------- Fish Audio engine

from fishtts import Fish, autotag_text

FISH = Fish()


# --------------------------------------------------------------------------- routes

@app.route("/")
def index():
    return send_from_directory(STATIC_DIR, "index.html")


@app.route("/info")
def info():
    return jsonify(FISH.info())


@app.route("/voices")
def voices():
    return jsonify([{k: v for k, v in x.items() if not k.startswith("_")} for x in FISH.voices()])


@app.route("/fish/add", methods=["POST"])
def fish_add():
    if not FISH.enabled():
        return jsonify({"error": "Add your Fish Audio key to fish_key.txt first."}), 400
    try:
        vid = FISH.add((request.get_json(force=True, silent=True) or {}).get("link", ""))
    except ValueError as e:
        return jsonify({"error": str(e)}), 400
    return jsonify({"id": vid})


@app.route("/autotag", methods=["POST"])
def autotag_route():
    body = request.get_json(force=True, silent=True) or {}
    text = str(body.get("text", "")).strip()
    if not text:
        return jsonify({"error": "No text provided"}), 400
    style = str(body.get("emotion", "natural"))[:24]
    return jsonify({"text": autotag_text(text, style=style)})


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
    if not FISH.enabled():
        return jsonify({"error": "Add your Fish Audio API key to fish_key.txt."}), 503

    voice = body.get("voice")
    try:
        speed = max(0.5, min(2.0, float(body.get("speed", 1.0))))
    except (TypeError, ValueError):
        return jsonify({"error": "speed must be a number"}), 400
    emotion = str(body.get("emotion", "natural"))[:24]
    autotag = bool(body.get("autotag", False))

    try:
        data = FISH.synth(text, voice=voice, speed=speed, emotion=emotion, autotag=autotag)
        return app.response_class(data, mimetype="audio/wav")
    except Exception as e:
        app.logger.warning("Fish Audio TTS failed: %s", e)
        return jsonify({"error": str(e)}), 502


@app.route("/sample/<voice_id>")
def sample(voice_id):
    if not VOICE_RE.match(voice_id) or not FISH.has_voice(voice_id):
        return "Voice not found", 404
    if not FISH.enabled():
        return "Add your Fish Audio API key to fish_key.txt.", 503
    path = CACHE_DIR / f"sample2_{voice_id}.wav"
    if not path.exists():
        try:
            path.write_bytes(FISH.synth(SAMPLE_TEXT, voice_id))
        except Exception as e:
            return str(e), 502
    return send_file(path, mimetype="audio/wav", as_attachment=False)


# --------------------------------------------------------------------------- app-like behaviour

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


@app.route("/favicon.ico")
def _favicon():
    return send_from_directory(str(STATIC_DIR / "img"), "gramps-icon.png", mimetype="image/png")


@app.route("/.well-known/<path:_p>")
def _wellknown(_p):
    return ("", 204)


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
    threading.Timer(0.4, go).start()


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
    port = int(os.environ.get("OSR_PORT", "47821"))
    url = f"http://127.0.0.1:{port}"
    if _already_running(port):                 # started twice: just open the existing one
        print(f"\n  Gramps Basavanthaia is already running -> {url}\n")
        if os.environ.get("OSR_NO_BROWSER") != "1":
            open_browser_later(url)
            time.sleep(2.5)
        raise SystemExit(0)
    start_video_site(port + 1)
    threading.Thread(target=lambda: FISH.enabled() and FISH.voices(), daemon=True).start()     # the voice list is ready before the page asks for it
    print(f"\n  Gramps Basavanthaia (Fish Audio S3 Pro) is running ->  {url}\n  Video tools (separate site) ->  http://127.0.0.1:{port + 1}\n  (close this window or press Ctrl+C to stop)\n")
    if os.environ.get("OSR_NO_BROWSER") != "1":
        open_browser_later(url)
    app.run(host="127.0.0.1", port=port, threaded=True)
