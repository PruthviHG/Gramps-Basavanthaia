"""Keep the install lean: remove packages, models and leftovers that nothing in this version uses. Safe to run every start.

Packages: everything installed in the environment that is not listed in requirements*.txt (or needed by one of them) is removed.
Models:   only the standard-voice files and the accurate transcription model stay; old model folders are deleted.
Files:    leftovers of removed features, old caches and Python cache folders.
"""
import re, shutil, subprocess, sys, time
from importlib import metadata
from pathlib import Path

BASE = Path(__file__).resolve().parent.parent
MODELS = BASE / "models"
removed = []


def norm(n):
    return re.sub(r"[-_.]+", "-", n).lower()


def wanted_packages():
    roots = []
    for f in BASE.glob("requirements*.txt"):
        for line in f.read_text(encoding="utf-8", errors="ignore").splitlines():
            m = re.match(r"\s*([A-Za-z0-9][A-Za-z0-9._-]*)", line.split("#")[0])
            if m:
                roots.append(norm(m.group(1)))
    if not roots:
        return None
    keep, todo = {"pip", "setuptools", "wheel", "distutils-precedence"}, list(roots)
    while todo:                                           # follow dependencies (markers ignored: keeps a little more, never less)
        n = todo.pop()
        if n in keep:
            continue
        keep.add(n)
        try:
            for r in metadata.requires(n) or []:
                m = re.match(r"\s*([A-Za-z0-9][A-Za-z0-9._-]*)", r)
                if m:
                    todo.append(norm(m.group(1)))
        except metadata.PackageNotFoundError:
            pass
    return keep


def clean_packages():
    keep = wanted_packages()
    if keep is None:
        return
    extra = sorted({norm(d.metadata["Name"]) for d in metadata.distributions() if d.metadata["Name"]} - keep)
    if extra:
        print(f"  Removing {len(extra)} unused package(s): {', '.join(extra[:8])}{' ...' if len(extra) > 8 else ''}")
        subprocess.run([sys.executable, "-m", "pip", "uninstall", "-y", "-q", *extra], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        removed.extend(extra)


def rm(p):
    try:
        shutil.rmtree(p) if p.is_dir() else p.unlink()
        removed.append(str(p.relative_to(BASE)))
    except OSError:
        pass


def clean_models():
    if not MODELS.exists():
        return
    for p in MODELS.iterdir():
        if p.name == "whisper":
            for d in p.iterdir():
                if d.is_dir() and "large-v3-turbo" not in d.name:
                    rm(d)
        elif p.name in ("fish_voices.json", "engines", "spleeter"):
            continue
        elif p.name.startswith(".") or p.suffix == ".lock":
            continue
        else:                                              # hf cache, refs, x_*.wav and anything else from removed voices
            rm(p)


def clean_files():
    for name in (".venv-x", ".venv-v", "local_tts.py", "voxtts.py", "vox_worker.py", "emotion.py", "setup-log.txt", "expressive.py", "expressive_worker.py", "youtube_key.txt.bak"):
        p = BASE / name
        if p.exists():
            rm(p)
    cache = BASE / "cache"
    if cache.exists():
        for f in cache.iterdir():
            try:
                if f.is_file() and time.time() - f.stat().st_mtime > 14 * 86400:
                    rm(f)
            except OSError:
                pass
    for d in BASE.rglob("__pycache__"):
        if not any(x.startswith(".venv") for x in d.parts):
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    for step in (clean_files, clean_models, clean_packages):
        try:
            step()
        except Exception as e:
            print("  clean-up step skipped:", e)
    print(f"  Clean-up done ({len(removed)} item(s) removed)." if removed else "  Nothing unused found.")
