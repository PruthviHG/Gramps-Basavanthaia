"""Studio voice worker (VoxCPM2). Runs inside .venv-v as its own process so the main app never loads PyTorch.
Protocol: one JSON object per line on stdin; one JSON object per line on the real stdout."""
import json
import os
import sys
import time
import traceback

PROTO = sys.stdout
sys.stdout = sys.stderr            # anything the libraries print goes to the log, never into the protocol


def send(o):
    PROTO.write(json.dumps(o) + "\n")
    PROTO.flush()


def main():
    cache = sys.argv[1]
    os.environ["HF_HOME"] = cache
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_SYMLINKS_WARNING"] = "1"
    os.environ["TOKENIZERS_PARALLELISM"] = "false"
    import numpy as np
    import soundfile as sf
    import torch
    model = None
    sr = 48000
    send({"event": "ready_for_commands"})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        rid = req.get("id")
        try:
            if req["cmd"] == "load":
                if not torch.cuda.is_available():
                    raise RuntimeError("No NVIDIA graphics card was found for the studio voice.")
                from huggingface_hub import snapshot_download
                path = snapshot_download("openbmb/VoxCPM2", cache_dir=os.path.join(cache, "hub"))
                send({"event": "loading"})
                from voxcpm import VoxCPM
                model = VoxCPM.from_pretrained(path, load_denoiser=False, optimize=False)
                sr = int(model.tts_model.sample_rate)
                send({"id": rid, "ok": True, "sr": sr, "gpu": torch.cuda.get_device_name(0)})
            elif req["cmd"] == "gen":
                t0 = time.time()
                kw = dict(text=req["text"], cfg_value=float(req.get("cfg", 2.0)), inference_timesteps=int(req.get("steps", 10)),
                          normalize=False, denoise=False, retry_badcase=True, retry_badcase_max_times=3)
                if req.get("ref"):
                    kw["reference_wav_path"] = req["ref"]
                with torch.inference_mode():
                    wav = model.generate(**kw)
                wav = np.asarray(wav, dtype=np.float32).reshape(-1)
                sf.write(req["out"], wav, sr, subtype="PCM_16")
                send({"id": rid, "ok": True, "sr": sr, "seconds": round(len(wav) / sr, 3), "took": round(time.time() - t0, 2)})
            elif req["cmd"] == "quit":
                break
        except Exception as e:
            traceback.print_exc()
            send({"id": rid, "ok": False, "error": f"{type(e).__name__}: {e}"})
        finally:
            if req.get("cmd") == "gen":
                try:
                    torch.cuda.empty_cache()
                except Exception:
                    pass


if __name__ == "__main__":
    main()
