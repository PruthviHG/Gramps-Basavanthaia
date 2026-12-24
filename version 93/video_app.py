"""The video website: its own address (port + 1), its own page, the same look. Everything runs in the browser."""
from pathlib import Path
from flask import Flask, request, send_from_directory

STATIC_DIR = Path(__file__).resolve().parent / "static"


def build(tab_hello, tab_bye):
    app = Flask(__name__, static_folder=str(STATIC_DIR), static_url_path="/static")

    @app.route("/favicon.ico")
    def _favicon():
        return send_from_directory(str(STATIC_DIR / "img"), "gramps-icon.png", mimetype="image/png")

    @app.route("/.well-known/<path:_p>")
    def _wellknown(_p):
        return ("", 204)

    try:
        from yt_analyzer import bp as yt_bp
        app.register_blueprint(yt_bp)
    except Exception as ex:                       # the rest of the video site still works
        print("YouTube analyzer unavailable:", ex)

    try:
        from merger import bp as merge_bp
        app.register_blueprint(merge_bp)
    except Exception as ex:
        print("Video merger engine unavailable:", ex)

    try:
        from interp import bp as interp_bp
        app.register_blueprint(interp_bp)
    except Exception as ex:
        print("Smoothing engine unavailable:", ex)

    try:
        from compare import bp as cmp_bp
        app.register_blueprint(cmp_bp)
    except Exception as ex:
        print("Compare engine unavailable:", ex)

    try:
        from musicvideo import bp as mv_bp
        app.register_blueprint(mv_bp)
    except Exception as ex:
        print("Music video engine unavailable:", ex)

    @app.after_request
    def headers(resp):
        if request.path == "/" or request.path.startswith("/static/"):
            resp.headers["Cache-Control"] = "no-cache"
        resp.headers["Cross-Origin-Opener-Policy"] = "same-origin"
        resp.headers["Cross-Origin-Embedder-Policy"] = "credentialless"
        return resp

    @app.route("/")
    def index():
        return send_from_directory(STATIC_DIR, "video.html")

    def ok():
        return request.headers.get("Sec-Fetch-Site") in (None, "same-origin", "none")

    @app.route("/hello", methods=["POST"])
    def hello():
        if not ok():
            return "", 403
        tab_hello("v" + request.get_data(as_text=True)[:40])
        return "", 204

    @app.route("/bye", methods=["POST"])
    def bye():
        if not ok():
            return "", 403
        tab_bye("v" + request.get_data(as_text=True)[:40])
        return "", 204

    return app
