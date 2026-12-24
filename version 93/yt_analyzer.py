"""
YouTube analyzer (video site).

Looks at a channel (its most-viewed long-form or Short videos) or a single video and builds one report with, for every video:
thumbnail, transcript, frames from the first minute, tags, category and the main numbers. The report can be previewed and downloaded
as a Word file or a single HTML file.

How the data is gathered (all free):
  * YouTube Data API v3 (your own key, ~1 unit per 50 videos, so a whole analysis costs well under 100 units of the 10,000 daily).
  * youtube-transcript-api (MIT) for the captions; yt-dlp (Unlicense) to find the video stream and ffmpeg (run as a separate program)
    to cut single frames from the first minute without downloading the whole video.
The API key stays on this computer: it is read from youtube_key.txt (or the YT_API_KEY variable) and is never sent to the browser.
"""
import base64
import html as htmlmod
import io
import json
import os
import queue
import re
import shutil
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from flask import Blueprint, Response, jsonify, request, send_from_directory, stream_with_context

BASE = Path(__file__).resolve().parent
KEY_FILE = BASE / "youtube_key.txt"
JOBS = (BASE / "cache" / "yt").resolve()
API = "https://www.googleapis.com/youtube/v3"
SHORT_MAX_S = 180                      # YouTube Shorts can be up to 3 minutes
JOB_RE = re.compile(r"^[a-f0-9]{12}$")
FILE_RE = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36"

bp = Blueprint("yt", __name__)


# --------------------------------------------------------------------------- key + low-level network (replaced in tests)

def api_key():
    k = os.environ.get("YT_API_KEY", "").strip()
    if k:
        return k
    try:
        return KEY_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


class YTError(Exception):
    pass


def _get_json(path, **params):
    key = api_key()
    if not key:
        raise YTError("Add your YouTube API key first (Settings on the right).")
    params["key"] = key
    url = f"{API}/{path}?{urllib.parse.urlencode(params)}"
    for attempt in range(3):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": UA}), timeout=25) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            try:
                body = json.loads(e.read().decode("utf-8"))
                reason = (body.get("error", {}).get("errors") or [{}])[0].get("reason", "")
                msg = body.get("error", {}).get("message", "")
            except Exception:
                reason, msg = "", ""
            if reason in ("quotaExceeded", "dailyLimitExceeded", "rateLimitExceeded"):
                raise YTError("The YouTube daily limit for this key is used up. It resets at midnight Pacific time; try again later.")
            if "referer" in msg.lower() or "referrer" in msg.lower():
                raise YTError("This API key only works from certain websites. In Google Cloud, set the key's 'Application restrictions' to None (or IP addresses), then try again.")
            if e.code in (400, 403) and ("API key" in msg or reason in ("keyInvalid", "forbidden", "accessNotConfigured")):
                raise YTError("YouTube did not accept this API key. Check that 'YouTube Data API v3' is enabled for it. " + msg)
            if e.code >= 500 and attempt < 2:
                time.sleep(1 + attempt)
                continue
            raise YTError(msg or f"YouTube answered with error {e.code}.")
        except (urllib.error.URLError, TimeoutError, OSError):
            if attempt < 2:
                time.sleep(1 + attempt)
                continue
            raise YTError("Could not reach YouTube. Check the internet connection.")
    raise YTError("Could not reach YouTube.")


def _download(url, dest, timeout=25):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=timeout) as r, open(dest, "wb") as f:
        shutil.copyfileobj(r, f)
    return dest


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def _shorts_status(video_id):
    """HTTP status of youtube.com/shorts/<id>: 200 means it really is a Short, a redirect means it is a normal video."""
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(urllib.request.Request(f"https://www.youtube.com/shorts/{video_id}", headers={"User-Agent": UA}, method="HEAD"), timeout=12) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code
    except Exception:
        return None


# --------------------------------------------------------------------------- parsing

def iso_seconds(d):
    m = re.fullmatch(r"P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?", d or "")
    if not m:
        return 0
    dd, hh, mm, ss = (int(x or 0) for x in m.groups())
    return dd * 86400 + hh * 3600 + mm * 60 + ss


def clock(sec):
    sec = int(sec)
    h, m, s = sec // 3600, sec % 3600 // 60, sec % 60
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def parse_target(text):
    """-> ('video', id) | ('channel', {'id'|'handle'|'user'|'custom': value})"""
    t = (text or "").strip()
    if not t:
        raise YTError("Paste a channel or video link first.")
    if re.fullmatch(r"[A-Za-z0-9_-]{11}", t):
        return "video", t
    if re.fullmatch(r"UC[A-Za-z0-9_-]{22}", t):
        return "channel", {"id": t}
    if t.startswith("@"):
        return "channel", {"handle": t}
    if not re.match(r"^https?://", t):
        t = "https://" + t
    u = urllib.parse.urlparse(t)
    host = (u.hostname or "").lower().removeprefix("www.").removeprefix("m.")
    parts = [p for p in u.path.split("/") if p]
    if host == "youtu.be" and parts:
        return "video", parts[0]
    if host not in ("youtube.com", "music.youtube.com"):
        raise YTError("That does not look like a YouTube link.")
    q = urllib.parse.parse_qs(u.query)
    if parts and parts[0] in ("watch",) and q.get("v"):
        return "video", q["v"][0]
    if len(parts) >= 2 and parts[0] in ("shorts", "live", "embed", "v"):
        return "video", parts[1]
    if parts and parts[0].startswith("@"):
        return "channel", {"handle": parts[0]}
    if len(parts) >= 2 and parts[0] == "channel":
        return "channel", {"id": parts[1]}
    if len(parts) >= 2 and parts[0] == "user":
        return "channel", {"user": parts[1]}
    if len(parts) >= 2 and parts[0] == "c":
        return "channel", {"custom": parts[1]}
    raise YTError("I could not find a channel or video in that link.")


# --------------------------------------------------------------------------- YouTube Data API

def resolve_channel(ref):
    parts = "snippet,contentDetails,statistics"
    if "id" in ref:
        r = _get_json("channels", part=parts, id=ref["id"])
    elif "handle" in ref:
        r = _get_json("channels", part=parts, forHandle=ref["handle"])
    elif "user" in ref:
        r = _get_json("channels", part=parts, forUsername=ref["user"])
    else:                                                           # old /c/Name links need a search (100 units, once)
        s = _get_json("search", part="snippet", q=ref["custom"], type="channel", maxResults=1)
        items = s.get("items") or []
        if not items:
            raise YTError("I could not find that channel.")
        r = _get_json("channels", part=parts, id=items[0]["snippet"]["channelId"])
    items = r.get("items") or []
    if not items:
        raise YTError("I could not find that channel.")
    c = items[0]
    sn, st = c["snippet"], c.get("statistics", {})
    th = sn.get("thumbnails", {})
    return {
        "id": c["id"], "title": sn.get("title", ""), "handle": sn.get("customUrl", ""), "description": (sn.get("description") or "")[:600],
        "thumb": (th.get("high") or th.get("medium") or th.get("default") or {}).get("url", ""),
        "subs": None if st.get("hiddenSubscriberCount") else int(st.get("subscriberCount", 0)), "views": int(st.get("viewCount", 0)),
        "videos": int(st.get("videoCount", 0)), "country": sn.get("country", ""), "created": sn.get("publishedAt", "")[:10],
        "uploads": c["contentDetails"]["relatedPlaylists"]["uploads"],
        "url": f"https://www.youtube.com/channel/{c['id']}",
    }


def list_upload_ids(playlist, cap=1000, stop=lambda: False):
    ids, token = [], None
    while len(ids) < cap and not stop():
        p = dict(part="contentDetails", playlistId=playlist, maxResults=50)
        if token:
            p["pageToken"] = token
        r = _get_json("playlistItems", **p)
        ids += [i["contentDetails"]["videoId"] for i in r.get("items", [])]
        token = r.get("nextPageToken")
        if not token:
            break
    return ids


_CATS = {}


def category_names():
    if not _CATS:
        try:
            r = _get_json("videoCategories", part="snippet", regionCode="US", hl="en")
            _CATS.update({i["id"]: i["snippet"]["title"] for i in r.get("items", [])})
        except YTError:
            pass
    return _CATS


def video_details(ids):
    out = []
    for i in range(0, len(ids), 50):
        r = _get_json("videos", part="snippet,contentDetails,statistics,topicDetails", id=",".join(ids[i:i + 50]))
        for v in r.get("items", []):
            sn, st = v["snippet"], v.get("statistics", {})
            dur = iso_seconds(v["contentDetails"].get("duration"))
            th = sn.get("thumbnails", {})
            best = next((th[k]["url"] for k in ("maxres", "standard", "high", "medium", "default") if k in th), "")
            out.append({
                "id": v["id"], "title": sn.get("title", ""), "channel": sn.get("channelTitle", ""), "channelId": sn.get("channelId", ""),
                "published": sn.get("publishedAt", "")[:10], "duration": dur, "durationText": clock(dur),
                "views": int(st.get("viewCount", 0)), "likes": None if "likeCount" not in st else int(st["likeCount"]),
                "comments": None if "commentCount" not in st else int(st["commentCount"]),
                "tags": sn.get("tags", []), "categoryId": sn.get("categoryId", ""), "description": (sn.get("description") or "")[:1500],
                "language": sn.get("defaultAudioLanguage") or sn.get("defaultLanguage") or "", "thumbUrl": best,
                "url": f"https://www.youtube.com/watch?v={v['id']}", "live": sn.get("liveBroadcastContent", "none"),
            })
    return out


def pick_top(details, kind, count):
    """Most-viewed videos of one kind. Anything up to 3 minutes is checked against YouTube itself to tell Shorts from normal videos."""
    ranked = sorted((d for d in details if d["live"] == "none"), key=lambda d: d["views"], reverse=True)
    chosen = []
    checked = {}

    def is_short(d):
        if d["duration"] > SHORT_MAX_S:
            return False
        if d["id"] not in checked:
            st = _shorts_status(d["id"])
            checked[d["id"]] = (st == 200) if st is not None else True        # no answer: trust the length
        return checked[d["id"]]

    i = 0
    while len(chosen) < count and i < len(ranked):
        batch = ranked[i:i + 12]
        i += len(batch)
        with ThreadPoolExecutor(max_workers=6) as ex:
            flags = list(ex.map(lambda d: (d, is_short(d)), batch))
        for d, short in flags:
            if short == (kind == "short") and len(chosen) < count:
                chosen.append(d)
    for d in chosen:
        d["kind"] = kind
    return chosen


# --------------------------------------------------------------------------- per-video material

def get_thumbnail(v, folder):
    for url in [v.get("thumbUrl"), f"https://i.ytimg.com/vi/{v['id']}/maxresdefault.jpg", f"https://i.ytimg.com/vi/{v['id']}/hqdefault.jpg"]:
        if not url:
            continue
        dest = folder / f"{v['id']}_thumb.jpg"
        try:
            _download(url, dest)
            if dest.stat().st_size > 2000:
                return dest.name
        except Exception:
            continue
    raise YTError("thumbnail not available")


def get_transcript(video_id, prefer=()):
    """-> {'language', 'generated', 'lines': [(seconds, text)]}"""
    try:
        from youtube_transcript_api import YouTubeTranscriptApi
    except ImportError:
        raise YTError("The transcript component is not installed (run the start file again).")
    try:
        try:
            api = YouTubeTranscriptApi()
            listing = api.list(video_id)
        except TypeError:                                                  # older library versions
            api, listing = YouTubeTranscriptApi, YouTubeTranscriptApi.list_transcripts(video_id)
        tracks = list(listing)
        if not tracks:
            raise YTError("This video has no captions.")
        def rank(t):
            return (t.is_generated, 0 if (prefer and t.language_code.split("-")[0] in prefer) else 1)
        tr = sorted(tracks, key=rank)[0]
        fetched = tr.fetch()
        lines = []
        for s in fetched:
            text = s["text"] if isinstance(s, dict) else s.text
            start = s["start"] if isinstance(s, dict) else s.start
            text = re.sub(r"\s+", " ", htmlmod.unescape(text)).strip()
            if text:
                lines.append((float(start), text))
        if not lines:
            raise YTError("The captions were empty.")
        return {"language": tr.language, "generated": bool(tr.is_generated), "lines": lines}
    except YTError:
        raise
    except Exception as e:
        name = type(e).__name__
        if "Disabled" in name:
            raise YTError("Captions are turned off for this video.")
        if "NoTranscript" in name:
            raise YTError("This video has no captions.")
        if "Blocked" in name or "IpBlocked" in name:
            raise YTError("YouTube is temporarily blocking caption requests from this connection. Try again in a few minutes.")
        raise YTError(f"Captions could not be read ({name}).")


def _ffmpeg():
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        return shutil.which("ffmpeg")


def get_frames(video, folder, every=5, seconds=60, cookies_browser=""):
    """Frames from the first minute (one every `every` seconds) cut straight from the stream; the full video is never downloaded."""
    try:
        import yt_dlp
    except ImportError:
        raise YTError("The video component (yt-dlp) is not installed. Run the start file again.")
    ff = _ffmpeg()
    if not ff:
        raise YTError("ffmpeg was not found. Run the start file again.")
    opts = {"quiet": True, "no_warnings": True, "skip_download": True, "noplaylist": True,
            "format": "bestvideo[height<=720][ext=mp4]/bestvideo[height<=720]/best[height<=720]/best"}
    if cookies_browser:
        opts["cookiesfrombrowser"] = (cookies_browser,)
    try:
        with yt_dlp.YoutubeDL(opts) as y:
            info = y.extract_info(video["url"], download=False)
    except Exception as e:
        msg = str(e)
        if "Sign in" in msg or "bot" in msg:
            raise YTError("YouTube asked for a sign-in for this video. In Settings, choose your browser under 'Use my browser sign-in' and try again.")
        if "Private" in msg or "unavailable" in msg:
            raise YTError("This video is private or unavailable.")
        raise YTError("The video stream could not be opened.")
    url = info.get("url") or next((f["url"] for f in info.get("requested_formats", []) if f.get("vcodec") != "none"), None)
    if not url:
        raise YTError("No playable video stream was found.")
    headers = "".join(f"{k}: {v}\r\n" for k, v in (info.get("http_headers") or {"User-Agent": UA}).items())
    prefix = f"{video['id']}_f"
    for old in folder.glob(prefix + "*.jpg"):
        old.unlink()
    n = int(seconds // every)
    cmd = [ff, "-hide_banner", "-loglevel", "error", "-headers", headers, "-ss", "0", "-t", str(seconds), "-i", url,
           "-vf", f"fps=1/{every},scale=640:-2", "-frames:v", str(n), "-q:v", "3", str(folder / f"{prefix}%02d.jpg")]
    try:
        subprocess.run(cmd, check=True, timeout=180, capture_output=True)
    except subprocess.TimeoutExpired:
        raise YTError("Cutting the frames took too long.")
    except subprocess.CalledProcessError as e:
        raise YTError("ffmpeg could not read the stream. " + (e.stderr or b"").decode("utf-8", "ignore")[-120:])
    files = sorted(p.name for p in folder.glob(prefix + "*.jpg"))
    if not files:
        raise YTError("No frames could be cut from this video.")
    return [{"t": i * every, "file": f} for i, f in enumerate(files)]


# --------------------------------------------------------------------------- the report

def fmt_n(n):
    return "—" if n is None else f"{n:,}"


def patterns(videos, ch):
    from collections import Counter
    tags = Counter(t.lower() for v in videos for t in v.get("tags", []))
    cats = Counter(v.get("category", "") for v in videos if v.get("category"))
    n = max(1, len(videos))
    return {
        "avg_views": sum(v["views"] for v in videos) // n,
        "avg_duration": sum(v["duration"] for v in videos) // n,
        "avg_title": round(sum(len(v["title"]) for v in videos) / n),
        "top_tags": tags.most_common(15), "categories": cats.most_common(),
        "with_tags": sum(1 for v in videos if v.get("tags")),
        "likes_ratio": [round(100 * v["likes"] / v["views"], 2) for v in videos if v.get("likes") and v["views"]],
    }


def build_html(job, folder, embed=True):
    """Self-contained report page (images inside the file)."""
    e = htmlmod.escape
    ch, vs, mode = job.get("channel"), job["videos"], job["mode"]

    def img(name, alt):
        if not name:
            return ""
        p = folder / name
        if not p.exists():
            return ""
        src = "data:image/jpeg;base64," + base64.b64encode(p.read_bytes()).decode() if embed else f"/yt/file/{job['id']}/{name}"
        return f'<img src="{src}" alt="{e(alt)}">'

    kind = {"long": "Long-form", "short": "Shorts", "single": "Single video"}[mode]
    css = ("body{font:15px/1.55 system-ui,Segoe UI,Arial,sans-serif;color:#1f1f1f;margin:0;background:#fff}main{max-width:980px;margin:0 auto;padding:28px 20px 60px}"
           "h1{font:600 28px Georgia,serif;margin:0 0 4px}h2{font:600 20px Georgia,serif;margin:36px 0 8px;border-top:1px solid #ddd;padding-top:22px}h3{font-size:15px;margin:18px 0 6px}"
           ".muted{color:#666}.chan{display:flex;gap:16px;align-items:center;margin:14px 0}.chan img{width:72px;height:72px;border-radius:50%}"
           "table{border-collapse:collapse;width:100%;font-size:14px}td,th{border-bottom:1px solid #e5e5e5;padding:6px 8px;text-align:left;vertical-align:top}th{color:#555;font-weight:600}"
           ".thumb{width:100%;max-width:640px;border-radius:8px;display:block;margin:10px 0}.frames{display:grid;grid-template-columns:repeat(4,1fr);gap:6px}.frames figure{margin:0}"
           ".frames img{width:100%;border-radius:4px;display:block}.frames figcaption{font-size:12px;color:#666;text-align:center}"
           ".tags span{display:inline-block;background:#f0ece6;border-radius:999px;padding:2px 10px;margin:2px 4px 2px 0;font-size:13px}"
           ".tr{white-space:pre-wrap;font-size:14px;background:#faf8f5;border:1px solid #eee;border-radius:8px;padding:12px 14px}.warn{color:#9a5b00;font-size:14px}"
           "@media(max-width:640px){.frames{grid-template-columns:repeat(2,1fr)}}")
    out = [f"<!doctype html><html lang='en'><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><title>{e(job['title'])}</title><style>{css}</style></head><body><main>"]
    out.append(f"<h1>{e(job['title'])}</h1><div class='muted'>{kind} analysis · {len(vs)} video{'s' if len(vs) != 1 else ''} · made {time.strftime('%d %b %Y')}</div>")
    if ch:
        out.append(f"<div class='chan'>{img(ch.get('thumb_file'), ch['title'])}<div><b style='font-size:18px'>{e(ch['title'])}</b> <span class='muted'>{e(ch.get('handle', ''))}</span><br>"
                   f"<span class='muted'>{fmt_n(ch.get('subs'))} subscribers · {fmt_n(ch['views'])} views · {fmt_n(ch['videos'])} videos"
                   f"{' · started ' + e(ch['created']) if ch.get('created') else ''}</span><br><a href='{e(ch['url'])}'>{e(ch['url'])}</a></div></div>")
    out.append("<h3>Overview</h3><table><tr><th>#</th><th>Title</th><th>Views</th><th>Length</th><th>Category</th><th>Published</th></tr>")
    for i, v in enumerate(vs, 1):
        out.append(f"<tr><td>{i}</td><td><a href='#v{i}'>{e(v['title'])}</a></td><td>{fmt_n(v['views'])}</td><td>{e(v['durationText'])}</td><td>{e(v.get('category', ''))}</td><td>{e(v['published'])}</td></tr>")
    out.append("</table>")
    if len(vs) > 1:
        p = patterns(vs, ch)
        out.append("<h3>Patterns across these videos</h3><table>"
                   f"<tr><th>Average views</th><td>{fmt_n(p['avg_views'])}</td></tr><tr><th>Average length</th><td>{clock(p['avg_duration'])}</td></tr>"
                   f"<tr><th>Average title length</th><td>{p['avg_title']} characters</td></tr>"
                   f"<tr><th>Categories</th><td>{e(', '.join(f'{c} ({n})' for c, n in p['categories']) or '—')}</td></tr>"
                   f"<tr><th>Videos with tags</th><td>{p['with_tags']} of {len(vs)}</td></tr>"
                   f"<tr><th>Most used tags</th><td>{e(', '.join(f'{t} ({n})' for t, n in p['top_tags']) or '—')}</td></tr></table>")
    for i, v in enumerate(vs, 1):
        out.append(f"<h2 id='v{i}'>{i}. {e(v['title'])}</h2>")
        out.append(f"<div class='muted'><a href='{e(v['url'])}'>{e(v['url'])}</a></div>")
        out.append("<table>"
                   f"<tr><th>Type</th><td>{'Short' if v.get('kind') == 'short' else 'Long-form'}</td><th>Length</th><td>{e(v['durationText'])}</td></tr>"
                   f"<tr><th>Views</th><td>{fmt_n(v['views'])}</td><th>Likes</th><td>{fmt_n(v.get('likes'))}</td></tr>"
                   f"<tr><th>Comments</th><td>{fmt_n(v.get('comments'))}</td><th>Published</th><td>{e(v['published'])}</td></tr>"
                   f"<tr><th>Category</th><td>{e(v.get('category') or '—')}</td><th>Language</th><td>{e(v.get('language') or '—')}</td></tr></table>")
        out.append("<h3>Thumbnail</h3>" + (img(v.get("thumb_file"), "Thumbnail").replace("<img", "<img class='thumb'") or "<div class='warn'>Thumbnail not available.</div>"))
        out.append("<h3>Tags</h3>" + ("<div class='tags'>" + "".join(f"<span>{e(t)}</span>" for t in v["tags"]) + "</div>" if v.get("tags") else "<div class='muted'>The creator did not add tags.</div>"))
        out.append("<h3>First minute (frames)</h3>")
        if v.get("frames"):
            out.append("<div class='frames'>" + "".join(f"<figure>{img(f['file'], 'frame at ' + clock(f['t']))}<figcaption>{clock(f['t'])}</figcaption></figure>" for f in v["frames"]) + "</div>")
        else:
            out.append(f"<div class='warn'>{e(v.get('frames_error') or 'Frames were not requested.')}</div>")
        out.append("<h3>Transcript</h3>")
        if v.get("transcript"):
            t = v["transcript"]
            out.append(f"<div class='muted'>{e(t['language'])}{' (automatic captions)' if t['generated'] else ''}</div><div class='tr'>" + e("\n".join(f"({clock(s)}) {x}" for s, x in t["lines"])) + "</div>")
        else:
            out.append(f"<div class='warn'>{e(v.get('transcript_error') or 'Transcript was not requested.')}</div>")
        if v.get("description"):
            out.append(f"<h3>Description (start)</h3><div class='tr'>{e(v['description'][:700])}</div>")
    out.append("</main></body></html>")
    return "".join(out)


def build_docx(job, folder):
    from docx import Document
    from docx.shared import Inches, Pt
    ch, vs, mode = job.get("channel"), job["videos"], job["mode"]
    d = Document()
    d.styles["Normal"].font.name = "Calibri"
    d.styles["Normal"].font.size = Pt(10.5)
    d.add_heading(job["title"], 0)
    d.add_paragraph(f"{ {'long': 'Long-form', 'short': 'Shorts', 'single': 'Single video'}[mode] } analysis · {len(vs)} video(s) · {time.strftime('%d %b %Y')}")
    if ch:
        d.add_paragraph(f"{ch['title']} {ch.get('handle', '')}\n{fmt_n(ch.get('subs'))} subscribers · {fmt_n(ch['views'])} views · {fmt_n(ch['videos'])} videos\n{ch['url']}")
    d.add_heading("Overview", 1)
    t = d.add_table(rows=1, cols=6)
    t.style = "Light Grid Accent 1"
    for c, h in zip(t.rows[0].cells, ["#", "Title", "Views", "Length", "Category", "Published"]):
        c.text = h
    for i, v in enumerate(vs, 1):
        r = t.add_row().cells
        for c, x in zip(r, [str(i), v["title"], fmt_n(v["views"]), v["durationText"], v.get("category", ""), v["published"]]):
            c.text = x
    if len(vs) > 1:
        p = patterns(vs, ch)
        d.add_heading("Patterns across these videos", 1)
        for line in [f"Average views: {fmt_n(p['avg_views'])}", f"Average length: {clock(p['avg_duration'])}", f"Average title length: {p['avg_title']} characters",
                     "Categories: " + (", ".join(f"{c} ({n})" for c, n in p["categories"]) or "—"), f"Videos with tags: {p['with_tags']} of {len(vs)}",
                     "Most used tags: " + (", ".join(f"{t} ({n})" for t, n in p["top_tags"]) or "—")]:
            d.add_paragraph(line, style="List Bullet")
    for i, v in enumerate(vs, 1):
        d.add_page_break()
        d.add_heading(f"{i}. {v['title']}", 1)
        d.add_paragraph(v["url"])
        d.add_paragraph(f"{'Short' if v.get('kind') == 'short' else 'Long-form'} · {v['durationText']} · {fmt_n(v['views'])} views · {fmt_n(v.get('likes'))} likes · {fmt_n(v.get('comments'))} comments · published {v['published']}")
        d.add_paragraph(f"Category: {v.get('category') or '—'}   Language: {v.get('language') or '—'}")
        d.add_heading("Thumbnail", 2)
        p = folder / (v.get("thumb_file") or "-")
        if p.exists():
            d.add_picture(str(p), width=Inches(5.2))
        else:
            d.add_paragraph("Thumbnail not available.")
        d.add_heading("Tags", 2)
        d.add_paragraph(", ".join(v["tags"]) if v.get("tags") else "The creator did not add tags.")
        d.add_heading("First minute (frames)", 2)
        fr = v.get("frames") or []
        if fr:
            cols = 3
            tb = d.add_table(rows=(len(fr) + cols - 1) // cols, cols=cols)
            for k, f in enumerate(fr):
                cell = tb.cell(k // cols, k % cols)
                par = cell.paragraphs[0]
                par.add_run().add_picture(str(folder / f["file"]), width=Inches(2.05))
                cell.add_paragraph(clock(f["t"]))
        else:
            d.add_paragraph(v.get("frames_error") or "Frames were not requested.")
        d.add_heading("Transcript", 2)
        tr = v.get("transcript")
        if tr:
            d.add_paragraph(f"{tr['language']}{' (automatic captions)' if tr['generated'] else ''}")
            for s, x in tr["lines"]:
                d.add_paragraph(f"({clock(s)}) {x}")
        else:
            d.add_paragraph(v.get("transcript_error") or "Transcript was not requested.")
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


# --------------------------------------------------------------------------- the job

def run_job(opts, emit, stop):
    """Does the whole analysis; `emit(dict)` reports progress. Returns nothing; the last event says how it went."""
    JOBS.mkdir(parents=True, exist_ok=True)
    for old in JOBS.iterdir():                                           # tidy reports older than a day
        try:
            if time.time() - old.stat().st_mtime > 86400:
                shutil.rmtree(old, ignore_errors=True)
        except OSError:
            pass
    jid = uuid.uuid4().hex[:12]
    folder = JOBS / jid
    folder.mkdir(parents=True)
    mode, count = opts["mode"], max(1, min(25, int(opts.get("count", 10))))
    kind, ref = parse_target(opts["url"])
    job = {"id": jid, "mode": mode, "videos": [], "channel": None, "title": ""}
    try:
        if mode == "single":
            if kind != "video":
                raise YTError("Paste a link to one video for this mode.")
            emit({"type": "status", "text": "Reading the video…"})
            det = video_details([ref])
            if not det:
                raise YTError("I could not find that video.")
            det[0]["kind"] = "short" if det[0]["duration"] <= SHORT_MAX_S and _shorts_status(ref) == 200 else "long"
            chosen = det
            job["title"] = f"Video analysis: {det[0]['title']}"
        else:
            if kind != "channel":
                raise YTError("Paste a channel link (like youtube.com/@name) for this mode.")
            emit({"type": "status", "text": "Finding the channel…"})
            ch = resolve_channel(ref)
            emit({"type": "channel", "channel": {k: ch[k] for k in ("title", "handle", "thumb", "subs", "views", "videos", "url")}})
            emit({"type": "status", "text": f"Reading the channel's {ch['videos']:,} videos…"})
            ids = list_upload_ids(ch["uploads"], stop=stop)
            if not ids:
                raise YTError("This channel has no public videos.")
            emit({"type": "status", "text": "Ranking by views…"})
            details = video_details(ids)
            chosen = pick_top(details, mode, count)
            if not chosen:
                raise YTError(f"This channel has no {'Shorts' if mode == 'short' else 'long-form videos'}.")
            job["channel"] = ch
            job["title"] = f"{ch['title']} — top {len(chosen)} {'Shorts' if mode == 'short' else 'long-form videos'}"
            try:
                ch["thumb_file"] = Path(_download(ch["thumb"], folder / "channel.jpg")).name if ch["thumb"] else ""
            except Exception:
                ch["thumb_file"] = ""
        cats = category_names()
        for v in chosen:
            v["category"] = cats.get(v["categoryId"], "")
        job["videos"] = chosen
        emit({"type": "videos", "items": [{k: v[k] for k in ("id", "title", "views", "durationText", "published", "category", "tags", "kind", "url")} for v in chosen]})

        want_tr, want_fr = opts.get("transcript", True), opts.get("frames", True)
        every = int(opts.get("every", 5))
        cookies = opts.get("cookies", "")
        gate = threading.Semaphore(3)                                    # frames are the heavy part: three at a time

        def work(v, what):
            if stop():
                return
            try:
                if what == "thumb":
                    v["thumb_file"] = get_thumbnail(v, folder)
                    emit({"type": "item", "id": v["id"], "what": "thumb", "ok": True, "file": v["thumb_file"]})
                elif what == "transcript":
                    v["transcript"] = get_transcript(v["id"], prefer=(v["language"].split("-")[0],) if v.get("language") else ())
                    emit({"type": "item", "id": v["id"], "what": "transcript", "ok": True, "lines": len(v["transcript"]["lines"])})
                else:
                    with gate:
                        v["frames"] = get_frames(v, folder, every=every, cookies_browser=cookies)
                    emit({"type": "item", "id": v["id"], "what": "frames", "ok": True, "count": len(v["frames"])})
            except YTError as e:
                v[("thumb" if what == "thumb" else what) + "_error"] = str(e)
                emit({"type": "item", "id": v["id"], "what": what, "ok": False, "error": str(e)})
            except Exception as e:
                v[what + "_error"] = f"Unexpected problem ({type(e).__name__})."
                emit({"type": "item", "id": v["id"], "what": what, "ok": False, "error": v[what + "_error"]})

        emit({"type": "status", "text": "Collecting thumbnails, transcripts and frames…"})
        jobs = []
        for v in chosen:
            jobs.append((v, "thumb"))
            if want_tr:
                jobs.append((v, "transcript"))
            if want_fr:
                jobs.append((v, "frames"))
        with ThreadPoolExecutor(max_workers=8) as ex:
            list(ex.map(lambda a: work(*a), jobs))
        if stop():
            return
        emit({"type": "status", "text": "Writing the document…"})
        (folder / "report.html").write_text(build_html(job, folder, embed=True), encoding="utf-8")
        (folder / "report.docx").write_bytes(build_docx(job, folder))
        emit({"type": "done", "job": jid, "title": job["title"],
              "problems": sum(1 for v in chosen for k in ("transcript_error", "frames_error", "thumb_error") if v.get(k))})
    except YTError as e:
        emit({"type": "error", "message": str(e)})
    except Exception as e:                                                # never leave the page waiting
        emit({"type": "error", "message": f"Something unexpected went wrong ({type(e).__name__}: {e})."})


# --------------------------------------------------------------------------- web routes

def _same_origin():
    return request.headers.get("Sec-Fetch-Site") in (None, "same-origin", "none")


@bp.route("/yt/key", methods=["GET", "POST"])
def key_route():
    if not _same_origin():
        return "", 403
    if request.method == "POST":
        k = str((request.get_json(silent=True) or {}).get("key", "")).strip()
        if not re.fullmatch(r"[A-Za-z0-9_-]{20,80}", k):
            return jsonify(error="That does not look like an API key."), 400
        KEY_FILE.write_text(k, encoding="utf-8")
    return jsonify(has_key=bool(api_key()))


@bp.route("/yt/deps")
def deps():
    def has(m):
        try:
            __import__(m)
            return True
        except Exception:
            return False
    return jsonify(transcript=has("youtube_transcript_api"), frames=has("yt_dlp") and bool(_ffmpeg()), docx=has("docx"), has_key=bool(api_key()))


@bp.route("/yt/analyze", methods=["POST"])
def analyze():
    if not _same_origin():
        return "", 403
    body = request.get_json(silent=True) or {}
    if body.get("mode") not in ("long", "short", "single"):
        return jsonify(error="Unknown mode."), 400
    q = queue.Queue()
    cancelled = threading.Event()

    def emit(m):
        q.put(m)

    def go():
        try:
            run_job({"url": str(body.get("url", "")), "mode": body["mode"], "count": body.get("count", 10), "transcript": bool(body.get("transcript", True)),
                     "frames": bool(body.get("frames", True)), "every": max(2, min(15, int(body.get("every", 5)))), "cookies": body.get("cookies", "") if body.get("cookies") in ("chrome", "edge", "firefox", "brave") else ""},
                    emit, cancelled.is_set)
        except YTError as e:
            emit({"type": "error", "message": str(e)})
        except Exception as e:
            emit({"type": "error", "message": f"Something unexpected went wrong ({type(e).__name__})."})
        finally:
            q.put(None)

    threading.Thread(target=go, daemon=True).start()

    @stream_with_context
    def stream():
        try:
            while True:
                try:
                    m = q.get(timeout=15)
                except queue.Empty:
                    yield "\n"                                            # keeps the connection alive during long steps
                    continue
                if m is None:
                    break
                yield json.dumps(m) + "\n"
        finally:
            cancelled.set()                                               # the browser went away: stop working

    return Response(stream(), mimetype="application/x-ndjson", headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"})


@bp.route("/yt/file/<job>/<name>")
def file_route(job, name):
    if not JOB_RE.match(job) or not FILE_RE.match(name):
        return "", 404
    folder = JOBS / job
    if name == "report.docx":
        return send_from_directory(folder, name, as_attachment=True, download_name="youtube-analysis.docx")
    if name == "download.html":
        return send_from_directory(folder, "report.html", as_attachment=True, download_name="youtube-analysis.html")
    resp = send_from_directory(folder, name)
    resp.headers["Content-Security-Policy"] = "default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'"
    return resp
