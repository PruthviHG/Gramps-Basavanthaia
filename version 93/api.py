"""Voiceover API for programs and AI agents.

Off until api_keys.txt exists (one key per line; put any long secret in it). Every call needs  Authorization: Bearer <key>.
  GET  /api/v1/voices                 -> list of voices
  POST /api/v1/speak                  -> {text, voice?, speed?, emotion?}  returns a WAV   (add "format":"json" for a download link)
  POST /api/v1/mcp                    -> the same thing as an MCP tool ("speak") for agents
Serves Fish Audio S3 Pro voices. Your Fish Audio API key stays server-side and is never exposed.
When the site is reached from outside this computer (through a tunnel), nothing but /api/v1/ is answered.
"""
import hmac
import io
import re
import threading
import time
import uuid
import wave
from pathlib import Path

from flask import Blueprint, current_app, jsonify, request, send_file

BASE = Path(__file__).resolve().parent
KEYS_FILE = BASE / "api_keys.txt"
OUT_DIR = BASE / "cache" / "api"
MAX_CHARS = 8000           # per call
CHUNK = 1800               # characters sent to the voice at once
PER_MINUTE = 20            # calls per key per minute
bp = Blueprint("api", __name__)
_lock = threading.Semaphore(3)   # up to 3 voiceovers at once (Fish Audio does the work in the cloud)
_hits = {}


def _keys():
    try:
        return [l.split("#")[0].strip() for l in KEYS_FILE.read_text(encoding="utf-8").splitlines() if l.split("#")[0].strip()]
    except OSError:
        return []


def _auth():
    keys = _keys()
    if not keys:
        return None, (jsonify(error="The API is switched off. Create api_keys.txt with a long secret on one line to turn it on."), 403)
    got = request.headers.get("Authorization", "")
    tok = got[7:].strip() if got.lower().startswith("bearer ") else ((request.view_args or {}).get("key") or request.args.get("key", ""))
    if not any(hmac.compare_digest(tok, k) for k in keys):
        return None, (jsonify(error="Missing or wrong API key. Send  Authorization: Bearer <key>"), 401)
    now = time.time()
    q = [t for t in _hits.get(tok, []) if now - t < 60]
    if len(q) >= PER_MINUTE:
        return None, (jsonify(error="Too many requests. Wait a minute."), 429)
    q.append(now)
    _hits[tok] = q
    return tok, None


def gate():
    """Registered as before_request: from outside this computer only /api/v1/ exists."""
    outside = bool(request.headers.get("X-Forwarded-For") or request.headers.get("Cf-Connecting-Ip") or request.headers.get("X-Forwarded-Host")) \
        or (request.host or "").split(":")[0] not in ("127.0.0.1", "localhost", "[::1]", "::1")
    if outside and not request.path.startswith("/api/v1/"):
        return ("Not found", 404)
    return None


def _voices():
    r = current_app.test_client().get("/voices").get_json() or []
    return list(r)


def _pieces(text):
    out, cur = [], ""
    for s in re.split(r"(?<=[.!?…])\s+|\n{2,}", text):
        s = s.strip()
        if not s:
            continue
        while len(s) > CHUNK:
            cut = s.rfind(" ", 0, CHUNK) or CHUNK
            out.append(s[:cut].strip()); s = s[cut:].strip()
        if len(cur) + len(s) + 1 > CHUNK and cur:
            out.append(cur); cur = s
        else:
            cur = (cur + " " + s).strip()
    if cur:
        out.append(cur)
    return out


def _speak(text, voice, speed, emotion, autotag=False):
    text = (text or "").strip()
    if not text:
        raise ValueError("text is empty")
    if len(text) > MAX_CHARS:
        raise ValueError(f"text is too long ({len(text)} > {MAX_CHARS}); send it in parts")
    ids = {v["id"] for v in _voices()}
    if voice and voice not in ids:
        raise ValueError("unknown voice; see /api/v1/voices")
    c = current_app.test_client()
    frames, params = [], None
    with _lock:
        for p in _pieces(text):
            body = {"text": p, "speed": speed, "emotion": emotion, "autotag": autotag}
            if voice:
                body["voice"] = voice
            r = c.post("/tts", json=body)
            if r.status_code != 200:
                raise RuntimeError((r.get_json(silent=True) or {}).get("error", f"voice engine error {r.status_code}"))
            with wave.open(io.BytesIO(r.data)) as w:
                if params is None:
                    params = w.getparams()
                elif (w.getframerate(), w.getnchannels(), w.getsampwidth()) != (params.framerate, params.nchannels, params.sampwidth):
                    raise RuntimeError("the voice changed format between parts")
                frames.append(w.readframes(w.getnframes()))
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(params.nchannels); w.setsampwidth(params.sampwidth); w.setframerate(params.framerate)
        w.writeframes(b"".join(frames))
    return buf.getvalue(), len(frames) and sum(len(f) for f in frames) / (params.framerate * params.nchannels * params.sampwidth)


def _args(b):
    try:
        speed = max(0.5, min(2.0, float(b.get("speed", 1.0))))
    except (TypeError, ValueError):
        raise ValueError("speed must be a number between 0.5 and 2")
    return str(b.get("text", "")), (b.get("voice") or None), speed, str(b.get("emotion", "natural"))[:24], bool(b.get("autotag", False))


def _store(data):
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    for f in OUT_DIR.glob("*.wav"):                       # forget anything older than an hour
        if time.time() - f.stat().st_mtime > 3600:
            f.unlink(missing_ok=True)
    name = uuid.uuid4().hex
    (OUT_DIR / f"{name}.wav").write_bytes(data)
    return name


@bp.route("/api/v1/voices")
@bp.route("/api/v1/k/<key>/voices")
def api_voices(key=None):
    _, err = _auth()
    if err:
        return err
    return jsonify([{"id": v["id"], "name": v.get("name"), "gender": v.get("gender"), "accent": v.get("accent")} for v in _voices()])


@bp.route("/api/v1/speak", methods=["POST", "GET"])
@bp.route("/api/v1/k/<key>/speak", methods=["POST", "GET"])
def api_speak(key=None):
    _, err = _auth()
    if err:
        return err
    get = request.method == "GET"            # for AI tools that can only open links: the answer is always a download link
    b = request.args.to_dict() if get else (request.get_json(force=True, silent=True) or {})
    if get:
        b["format"] = "json"
    try:
        data, secs = _speak(*_args(b))
    except ValueError as e:
        return jsonify(error=str(e)), 400
    except RuntimeError as e:
        return jsonify(error=str(e)), 503
    if b.get("format") == "json":
        return jsonify(seconds=round(secs, 1), url=request.host_url.rstrip("/") + "/api/v1/audio/" + _store(data) + ".wav")
    return current_app.response_class(data, mimetype="audio/wav")


@bp.route("/api/v1/audio/<name>.wav")
def api_audio(name):
    if not re.fullmatch(r"[0-9a-f]{32}", name):            # the random name is the secret; it expires in an hour
        return ("Not found", 404)
    f = OUT_DIR / f"{name}.wav"
    if not f.exists():
        return ("Not found", 404)
    return send_file(f, mimetype="audio/wav", download_name="voiceover.wav")


_TOOL = {"name": "speak", "description": "Turn text into a voiceover (WAV). Returns a download link valid for one hour.",
         "inputSchema": {"type": "object", "required": ["text"], "properties": {
             "text": {"type": "string", "description": "What to say (up to 8000 characters)."},
             "voice": {"type": "string", "description": "Voice id from list_voices (optional)."},
             "speed": {"type": "number", "minimum": 0.5, "maximum": 2, "description": "1 is normal."},
             "emotion": {"type": "string", "description": "natural, warm, ... (optional)."}}}}
_LIST = {"name": "list_voices", "description": "List the available voices.", "inputSchema": {"type": "object", "properties": {}}}


@bp.route("/api/v1/mcp", methods=["POST"])
@bp.route("/api/v1/k/<key>/mcp", methods=["POST"])
def api_mcp(key=None):
    _, err = _auth()
    if err:
        return err
    m = request.get_json(force=True, silent=True) or {}
    mid, method = m.get("id"), m.get("method", "")
    ok = lambda r: jsonify(jsonrpc="2.0", id=mid, result=r)
    if mid is None:
        return ("", 202)
    if method == "initialize":
        return ok({"protocolVersion": "2025-03-26", "capabilities": {"tools": {}}, "serverInfo": {"name": "gramps-voiceover", "version": "1"}})
    if method == "tools/list":
        return ok({"tools": [_TOOL, _LIST]})
    if method == "tools/call":
        p = m.get("params") or {}
        a = p.get("arguments") or {}
        try:
            if p.get("name") == "list_voices":
                txt = "\n".join(f"{v['id']} - {v.get('name')} ({v.get('accent') or ''} {v.get('gender') or ''})".strip() for v in _voices())
            elif p.get("name") == "speak":
                data, secs = _speak(*_args(a))
                txt = f"Voiceover ready ({secs:.1f} s): {request.host_url.rstrip('/')}/api/v1/audio/{_store(data)}.wav (valid for one hour)"
            else:
                return jsonify(jsonrpc="2.0", id=mid, error={"code": -32601, "message": "unknown tool"})
            return ok({"content": [{"type": "text", "text": txt}]})
        except (ValueError, RuntimeError) as e:
            return ok({"isError": True, "content": [{"type": "text", "text": str(e)}]})
    if method == "ping":
        return ok({})
    return jsonify(jsonrpc="2.0", id=mid, error={"code": -32601, "message": "method not found"})


@bp.route("/api/v1/")
@bp.route("/api/v1")
def api_help():
    u = request.host_url.rstrip("/")
    return current_app.response_class(f"""Voiceover API
Make speech from text. Needs a key from the owner.

Link form (for tools that can only open links):
  {u}/api/v1/k/KEY/speak?text=Hello%20world&voice=VOICE_ID&speed=1
  -> JSON with a "url" to the WAV file (valid one hour).  Voices: {u}/api/v1/k/KEY/voices
POST form:  POST {u}/api/v1/speak   Authorization: Bearer KEY   {{"text": "...", "voice": "...", "speed": 1.0, "emotion": "natural"}}
  -> the WAV file.  Add "format": "json" for a link instead.
MCP (Claude connectors and other agents): {u}/api/v1/k/KEY/mcp   (tools: speak, list_voices)
OpenAPI (ChatGPT Actions and similar): {u}/api/v1/openapi.json   (auth type: API key, Bearer)
Limits: 8000 characters per call, 20 calls a minute.
""", mimetype="text/plain")


@bp.route("/api/v1/openapi.json")
def api_openapi():
    u = request.host_url.rstrip("/")
    body = {"type": "object", "required": ["text"], "properties": {"text": {"type": "string"}, "voice": {"type": "string"},
            "speed": {"type": "number", "minimum": 0.5, "maximum": 2}, "emotion": {"type": "string"}}}
    return jsonify({"openapi": "3.1.0", "info": {"title": "Voiceover", "version": "1"}, "servers": [{"url": u}],
        "components": {"securitySchemes": {"key": {"type": "http", "scheme": "bearer"}}}, "security": [{"key": []}],
        "paths": {
            "/api/v1/voices": {"get": {"operationId": "listVoices", "summary": "List voices", "responses": {"200": {"description": "voices"}}}},
            "/api/v1/speak": {"post": {"operationId": "speak", "summary": "Make a voiceover; returns a link to the WAV",
                "requestBody": {"required": True, "content": {"application/json": {"schema": {**body, "properties": {**body["properties"], "format": {"type": "string", "enum": ["json"]}}}}}},
                "responses": {"200": {"description": "seconds and url"}}}}}})
