"""Voice benchmark: same text through ElevenLabs and through this site's voice, then measure the difference.

Run benchmark.bat (your key is typed into the window or read from the ELEVENLABS_API_KEY variable; it is used only for
these requests, never saved, never sent anywhere else, and the website never sees it). Keep the website running first.
Results go to the 'benchmark' folder: the audio of both voices plus report.txt.
"""
import getpass, io, json, os, re, shutil, subprocess, sys, time, urllib.request, wave
from pathlib import Path
import numpy as np

OUT = Path(__file__).resolve().parent.parent / "benchmark"
SITE = os.environ.get("OSR_SITE", "http://127.0.0.1:" + os.environ.get("OSR_PORT", "47821"))
EL_MODEL = os.environ.get("EL_MODEL", "eleven_multilingual_v2")

TEXTS = {
    "crime": "The night was quiet. A siren cut through it! Who would call at this hour? Nobody answered, and the door stayed shut. "
             "He waited. Then the phone rang again, and this time the whole street seemed to hold its breath as the detective picked it up slowly.",
    "story": "When I was a child, my grandfather would sit by the window every evening, and tell me stories about the village he grew up in. "
             "He never raised his voice. He did not need to. Every word he spoke felt like a small lamp being lit in a dark room.",
    "explain": "Most people think sleep is a pause button for the brain. It is not. While you rest, your brain sorts the day, "
               "keeps what matters, and clears what does not. That is why a good night is often better than another hour of study.",
}


def ffmpeg():
    p = shutil.which("ffmpeg")
    if p:
        return p
    try:
        import imageio_ffmpeg
        return imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:
        sys.exit("ffmpeg was not found. Install it, or run this from the site's environment.")


def post(url, data, headers, timeout=180):
    req = urllib.request.Request(url, data=json.dumps(data).encode(), headers={"Content-Type": "application/json", **headers})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def get(url, headers=None, timeout=60):
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}), timeout=timeout) as r:
        return r.read()


def to_wav(src, dst, ff):
    subprocess.run([ff, "-v", "error", "-y", "-i", str(src), "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(dst)], check=True)


def load(path):
    with wave.open(str(path)) as w:
        return np.frombuffer(w.readframes(w.getnframes()), "<i2").astype(np.float32) / 32768.0, w.getframerate()


def f0_track(x, sr, hop_s=0.01):
    hop, win = int(sr * hop_s), int(sr * 0.04)
    lmin, lmax = int(sr / 400), int(sr / 70)
    n = max(0, (len(x) - win) // hop + 1)
    f0 = np.zeros(n)
    nfft = 1 << int(np.ceil(np.log2(win * 2)))
    w = np.hanning(win)
    gate = 0.02 * (np.abs(x).max() + 1e-9)
    for i in range(n):
        seg = x[i * hop:i * hop + win]
        if np.sqrt(np.mean(seg ** 2)) < gate:
            continue
        S = np.fft.rfft((seg - seg.mean()) * w, nfft)
        ac = np.fft.irfft(S * np.conj(S), nfft)[:lmax + 1]
        if ac[0] <= 1e-9:
            continue
        a = ac[lmin:lmax + 1] / ac[0]
        k = int(np.argmax(a))
        if a[k] >= 0.5 and 0 < k < len(a) - 1:
            f0[i] = sr / (lmin + k)
    v = f0 > 0
    if v.sum() > 5:
        med = np.median(f0[v]); f0[v & ((f0 > 1.8 * med) | (f0 < 0.55 * med))] = 0
    return f0


def measure(path, text, ff):
    x, sr = load(path)
    r = subprocess.run([ff, "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"], capture_output=True, text=True)
    lufs = re.findall(r"I:\s+(-?[\d.]+) LUFS", r.stderr); lra = re.findall(r"LRA:\s+([\d.]+) LU", r.stderr)
    hop = int(sr * 0.01)
    env = np.array([np.sqrt(np.mean(x[i:i + hop * 2] ** 2) + 1e-12) for i in range(0, len(x) - hop * 2, hop)])
    db = 20 * np.log10(env + 1e-9)
    quiet = db < db.max() - 38
    pauses, run, start = [], 0, 0
    for i, q in enumerate(quiet):
        if q:
            run += 1
        else:
            if run * 0.01 > 0.12 and start > 0:
                pauses.append(run * 0.01)
            run = 0; start = i
    f0 = f0_track(x, sr); v = f0[f0 > 0]
    st = 12 * np.log2(v / np.median(v)) if len(v) > 20 else np.array([0.0])
    jit = np.abs(np.diff(12 * np.log2(v))) if len(v) > 20 else np.array([0.0])
    jit = jit[jit < 3]                                    # ignore tracker jumps
    X = np.abs(np.fft.rfft(x[:len(x) // 4096 * 4096].reshape(-1, 4096) * np.hanning(4096), axis=1)).mean(0) ** 2
    f = np.fft.rfftfreq(4096, 1 / sr); tot = X.sum()
    band = lambda a, b: 100 * X[(f >= a) & (f < b)].sum() / tot
    dur = len(x) / sr; words = len(text.split()); talk = dur - sum(pauses)
    return {
        "length s": dur, "loudness LUFS": float(lufs[-1]) if lufs else float("nan"), "loudness range LU": float(lra[-1]) if lra else float("nan"),
        "words per minute (speaking)": 60 * words / max(talk, 1),
        "pauses (>0.12 s)": len(pauses), "pause mean s": float(np.mean(pauses)) if pauses else 0, "pause variety (std/mean)": float(np.std(pauses) / np.mean(pauses)) if len(pauses) > 1 else 0,
        "pitch median Hz": float(np.median(v)) if len(v) else 0, "pitch movement (5-95%, semitones)": float(np.percentile(st, 95) - np.percentile(st, 5)),
        "pitch roughness (semitones/10ms)": float(jit.mean()) if len(jit) else 0, "voiced share %": 100 * float((f0 > 0).mean()),
        "body 300-1000 Hz %": band(300, 1000), "presence 3-6 kHz %": band(3000, 6000), "air 6-12 kHz %": band(6000, 12000),
        "loudness variation in speech (dB)": float(np.std(db[~quiet])),
    }


def main():
    OUT.mkdir(exist_ok=True)
    ff = ffmpeg()
    key = os.environ.get("ELEVENLABS_API_KEY") or getpass.getpass("ElevenLabs API key (typing is hidden): ").strip()
    H = {"xi-api-key": key}
    try:
        voices = json.loads(get("https://api.elevenlabs.io/v1/voices", H))["voices"]
    except Exception as e:
        sys.exit(f"Could not reach ElevenLabs: {e}")
    wanted = os.environ.get("EL_VOICE")
    ev = next((v for v in voices if wanted and wanted in (v["voice_id"], v["name"])), voices[0])
    print("ElevenLabs voice:", ev["name"])
    lv = json.loads(get(SITE + "/voices"))
    pick = os.environ.get("OSR_VOICE")
    lvo = next((v for v in lv if pick and pick in (v["id"], v["name"])), lv[0])
    print("Site voice:", lvo["name"])
    rows = {}
    for name, text in TEXTS.items():
        print("\n==", name)
        mp3 = OUT / f"{name}_elevenlabs.mp3"
        mp3.write_bytes(post(f"https://api.elevenlabs.io/v1/text-to-speech/{ev['voice_id']}?output_format=mp3_44100_128",
                             {"text": text, "model_id": EL_MODEL}, H))
        t0 = time.time()
        raw = post(SITE + "/tts", {"text": text, "voice": lvo["id"], "speed": 1.0, "emotion": "natural", "quality": "best"}, {})
        print(f"  site voice made in {time.time() - t0:.1f}s")
        ext = "wav" if raw[:4] == b"RIFF" else "mp3"
        mine = OUT / f"{name}_site.{ext}"; mine.write_bytes(raw)
        a, b = OUT / f"{name}_elevenlabs.wav", OUT / f"{name}_site.wav"
        to_wav(mp3, a, ff); to_wav(mine, b, ff)
        rows[name] = (measure(a, text, ff), measure(b, text, ff))
    lines = ["VOICE BENCHMARK  (ElevenLabs: %s | Site: %s)" % (ev["name"], lvo["name"]), ""]
    keys = list(next(iter(rows.values()))[0])
    for k in keys:
        e = np.mean([rows[n][0][k] for n in rows]); s = np.mean([rows[n][1][k] for n in rows])
        lines.append(f"{k:<38} ElevenLabs {e:9.2f}   Site {s:9.2f}   ({'+' if s >= e else ''}{(s - e) / (abs(e) + 1e-9) * 100:.0f}%)")
    lines += ["", "Reading it: the closer 'Site' is to ElevenLabs on pauses, pitch movement, roughness and tone, the more natural it sounds.",
              "Send this report.txt and the audio files in the benchmark folder."]
    (OUT / "report.txt").write_text("\n".join(lines), encoding="utf-8")
    print("\n" + "\n".join(lines))


if __name__ == "__main__":
    main()
