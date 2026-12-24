"""Small speech helpers."""
import numpy as np


def trim_edges(x, sr, keep=0.035, thr_db=-48.0):
    """Cut the silence the voice engine leaves before and after each sentence, so the pause between sentences is the one we
    choose (a measured human-like read paused 0.14-0.42 s; ours sat at a flat ~0.5 s because engine padding was added to our own gap)."""
    x = np.asarray(x, np.float32)
    if len(x) < sr * 0.2:
        return x
    thr = 10 ** (thr_db / 20) * max(1e-6, float(np.max(np.abs(x))))
    idx = np.where(np.abs(x) > thr)[0]
    if len(idx) == 0:
        return x
    k = int(keep * sr)
    return x[max(0, idx[0] - k): min(len(x), idx[-1] + k + 1)]
