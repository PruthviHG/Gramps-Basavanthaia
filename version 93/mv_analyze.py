"""Music intelligence: audio file -> an editable musical event timeline (JSON).

Sync is the whole point, so every event time is refined to the real attack:
  1. coarse candidates from a CQT/onset envelope (this is ~60 ms late by nature),
  2. refined on a 512-sample STFT (hop 64 = 2.9 ms) by locating the steepest rise of the energy around the note's own fundamental,
  3. validated against ground truth on the bundled demo track (tests/analysis_qa.py): recall, precision, bias in ms.
Lanes: notes (melody) / bass / kick / snare / hat (+ sustain, sections, transitions, beats, loudness). Every event: id, t, strength, enabled.
"""
import json, sys, warnings
from pathlib import Path
import numpy as np
import librosa
from scipy.signal import find_peaks

warnings.filterwarnings("ignore")
SR = 22050


def norm01(x):
    x = np.asarray(x, float); return (x - x.min()) / (np.ptp(x) + 1e-9)


def tonal_events(Hs, y, sr, lo_midi, hi_midi, nf, sh, delta=0.25, wait=0.06, min_rise=1.2, win=(0.13, 0.03)):
    HOP = 256
    C = np.abs(librosa.cqt(Hs, sr=sr, hop_length=HOP, fmin=librosa.midi_to_hz(lo_midi - 4), n_bins=(hi_midi - lo_midi) + 24, bins_per_octave=12))
    band = C[4:4 + (hi_midi - lo_midi) + 1]
    env = librosa.onset.onset_strength(S=librosa.amplitude_to_db(band, ref=np.max), sr=sr, hop_length=HOP, lag=2, max_size=3)
    pk = librosa.util.peak_pick(env, pre_max=4, post_max=4, pre_avg=14, post_avg=14, delta=delta * env.std() * 2, wait=int(wait * sr / HOP))
    S = np.abs(librosa.stft(y, n_fft=nf, hop_length=sh)); fr = librosa.fft_frequencies(sr=sr, n_fft=nf)
    tt = librosa.frames_to_time(np.arange(S.shape[1]), sr=sr, hop_length=sh, n_fft=nf)
    out = []
    for k in pk:
        tc = librosa.frames_to_time(k, sr=sr, hop_length=HOP); m = lo_midi + int(np.argmax(band[:, k:k + 6].mean(1))); f0 = librosa.midi_to_hz(m)
        sel = (fr > f0 * 0.93) & (fr < f0 * 1.07)
        if not sel.any(): continue
        e = np.log(S[sel].sum(0) + 1e-4); a, b = np.searchsorted(tt, tc - win[0]), np.searchsorted(tt, tc + win[1])
        if b - a < 5: continue
        d = e[a + 1:b] - e[a:b - 1]; run = np.convolve(d, np.ones(4), "valid")
        if not len(run): continue
        j = int(np.argmax(run)); amp = float(S[sel].sum(0)[min(a + j + 4, S.shape[1] - 1)])
        out.append([float(tt[a + j + 1]), m, float(run[j]), amp])
    out.sort(); res = []
    for ev in out:  # duplicates inside 60 ms: keep the sharper one
        if res and ev[0] - res[-1][0] < 0.06:
            if ev[2] > res[-1][2]: res[-1] = ev
            continue
        res.append(ev)
    return [r for r in res if r[2] >= min_rise]


def drumness(y, sr, H, P):
    """Percussive-to-harmonic energy ratio: ~0.4 for a track with drums, ~0.07-0.14 for a lone melodic instrument."""
    return float(np.sqrt((P ** 2).mean()) / (np.sqrt((H ** 2).mean()) + 1e-9))


def fill_missed_attacks(y, sr, notes, dur, z_min=1.6, near=0.05):
    hop = 64
    S = np.abs(librosa.stft(y, n_fft=1024, hop_length=hop)); M = np.log1p(S * 50)
    fl = np.maximum(0, M[:, 3:] - M[:, :-3]).sum(0); z = (fl - fl.mean()) / (fl.std() + 1e-9)
    pk, _ = find_peaks(z, height=z_min, distance=int(0.07 * sr / hop))
    tt = librosa.frames_to_time(pk + 2, sr=sr, hop_length=hop, n_fft=1024)
    # precision pass: a detected note with no real broadband attack near it (resonance, echo, harmonic) is dropped
    ft = librosa.frames_to_time(np.arange(len(z)) + 2, sr=sr, hop_length=hop, n_fft=1024)
    notes = [n for n in notes if z[max(0, np.searchsorted(ft, n["t"] - 0.045)):np.searchsorted(ft, n["t"] + 0.045) + 1].max(initial=-9) >= 1.2]
    have = np.array([n["t"] for n in notes]) if notes else np.array([])
    C = np.abs(librosa.cqt(y, sr=sr, hop_length=256, fmin=librosa.midi_to_hz(48), n_bins=60, bins_per_octave=12))
    amax = np.percentile(C.max(0), 95) + 1e-9; added = []
    for t, k in zip(tt, pk):
        if t > dur - 0.05 or (len(have) and np.min(np.abs(have - t)) < near): continue
        a, b = int((t + 0.02) * sr / 256), int((t + 0.12) * sr / 256) + 1
        if b <= a or a >= C.shape[1]: continue
        seg = C[:, a:b].mean(1); m = 48 + int(np.argmax(seg))
        added.append({"t": round(float(t), 3), "midi": m, "strength": round(float(np.clip(0.35 + 0.65 * seg.max() / amax, 0, 1)), 3)})
    out = sorted(notes + added, key=lambda n: n["t"])
    for i, n in enumerate(out): n["dur"] = round(float(min((out[i + 1]["t"] if i + 1 < len(out) else dur) - n["t"], 3.0)), 3)
    return out


def snap_attacks(y, sr, notes, dur, reach=(0.05, 0.045)):
    """Final timing pass: move every note onto the sharpest broadband attack next to it (2 ms steps), then remove the track's own constant bias."""
    if not notes: return notes
    hop = 32
    S = np.abs(librosa.stft(y, n_fft=512, hop_length=hop)); fl = np.maximum(0, np.diff(np.log(S + 1e-3), axis=1)).sum(0)
    z = (fl - fl.mean()) / (fl.std() + 1e-9); tt = (np.arange(len(z)) + 1) * hop / sr
    pk, _ = find_peaks(z, height=1.5, distance=max(1, int(0.045 * sr / hop))); pt = tt[pk]
    moved = []
    for n in notes:
        if len(pt):
            j = int(np.argmin(np.abs(pt - n["t"]))); d = pt[j] - n["t"]
            if -reach[0] <= d <= reach[1]: moved.append(d); n["t"] = round(float(pt[j]), 3); n["_s"] = 1
    bias = float(np.clip(np.median(moved), -0.03, 0.03)) if len(moved) >= 8 else 0.0
    for n in notes:
        if not n.pop("_s", 0): n["t"] = round(max(0.0, n["t"] + bias), 3)
    out = sorted(notes, key=lambda n: n["t"])
    for i, n in enumerate(out): n["dur"] = round(float(min((out[i + 1]["t"] if i + 1 < len(out) else dur) - n["t"], 3.0)), 3)
    return out


def analyze(path, out=None):
    y, sr = librosa.load(path, sr=SR, mono=True); dur = len(y) / sr
    H, P = librosa.effects.hpss(y, margin=3.0)
    HOP = 512
    oenv = librosa.onset.onset_strength(y=y, sr=sr, hop_length=HOP)
    tempo, beat_f = librosa.beat.beat_track(onset_envelope=oenv, sr=sr, hop_length=HOP)
    beats = librosa.frames_to_time(beat_f, sr=sr, hop_length=HOP); tempo = float(np.atleast_1d(tempo)[0])
    tc = librosa.feature.tempo(onset_envelope=oenv, sr=sr, hop_length=HOP, aggregate=None)
    times = librosa.frames_to_time(np.arange(len(oenv)), sr=sr, hop_length=HOP)
    tempo_curve = [{"t": round(float(t), 3), "bpm": round(float(b), 1)} for t, b in zip(times[::86], tc[::86])]
    rms = librosa.feature.rms(y=y, frame_length=2048, hop_length=HOP)[0]; db = librosa.amplitude_to_db(rms + 1e-6, ref=np.max)
    step = max(1, int(round((sr / HOP) / 20))); loud = {"fps": 20, "db": [round(float(v), 1) for v in db[::step]]}

    # melody: tonal onsets above E4. Bass: tonal onsets below E4 (on the harmonic part, long window for low pitches)
    mel = tonal_events(H, y, sr, 64, 100, 512, 64)
    amps = np.array([m[3] for m in mel]) if mel else np.array([1.0]); amax = np.percentile(amps, 95) + 1e-9
    notes = []
    for i, (t, m, r, a) in enumerate(mel):
        nxt = mel[i + 1][0] if i + 1 < len(mel) else dur
        notes.append({"t": round(t, 3), "dur": round(float(min(nxt - t, 3.0)), 3), "midi": int(m), "strength": round(float(np.clip(0.35 + 0.65 * a / amax, 0, 1)), 3)})
    bas = tonal_events(H, y, sr, 33, 63, 2048, 128, delta=0.3, wait=0.1, min_rise=0.5, win=(0.2, 0.05))
    ba = np.array([b[3] for b in bas]) if bas else np.array([1.0]); bmax = np.percentile(ba, 95) + 1e-9
    bass = [{"t": round(t, 3), "midi": int(m), "strength": round(float(np.clip(0.35 + 0.65 * a / bmax, 0, 1)), 3)} for t, m, r, a in bas]

    # drums on the percussive part. Each drum has its own frequency band; the event time is the start of the steepest energy rise
    # (fast STFT, 2.9 ms steps), so it is sample-accurate rather than "peak of a 23 ms frame".
    # P (HPSS) smears time by ~60 ms, so it only GATES (is something percussive happening here?); the time comes from the raw mix.
    Sy = np.abs(librosa.stft(y, n_fft=512, hop_length=64)); Sp = np.abs(librosa.stft(P, n_fft=512, hop_length=64))
    fr = librosa.fft_frequencies(sr=sr, n_fft=512); tt = librosa.frames_to_time(np.arange(Sy.shape[1]), sr=sr, hop_length=64, n_fft=512)

    def rises(S, lo, hi, min_rise, wait):
        e = np.log(S[(fr >= lo) & (fr < hi)].sum(0) + 1e-3); d = e[3:] - e[:-3]
        pk, _ = find_peaks(d, height=min_rise, prominence=min_rise * 0.6, distance=max(1, int(wait * sr / 64)))
        return [(float(tt[int(k) + 1]), float(np.exp(e[min(len(e) - 1, int(k) + 6)]))) for k in pk]

    def drum(lo, hi, min_rise, wait, gate=True, exclude=None, excl=0.035, p_rise=None):
        ev = rises(Sy, lo, hi, min_rise, wait)
        if gate:
            pr = np.array([t for t, _ in rises(Sp, lo, hi, p_rise or min_rise * 0.7, 0.05)])
            ev = [(t, v) for t, v in ev if len(pr) and np.any((pr > t - 0.11) & (pr < t + 0.03))]
        if exclude is not None and len(exclude): ev = [(t, v) for t, v in ev if np.min(np.abs(np.array(exclude) - t)) >= excl]
        return ev
    def pack(ev):
        if not ev: return []
        a = np.array([v for _, v in ev]); mx = np.percentile(a, 95) + 1e-9
        return [{"t": round(t, 3), "strength": round(float(np.clip(0.35 + 0.65 * v / mx, 0, 1)), 3)} for t, v in ev]
    kk = drum(30, 160, 1.0, 0.12); kick = pack(kk)
    hb = np.array([t for t, _ in rises(Sy, 6000, 10500, 0.9, 0.03)]); sn = [(t, v) for t, v in drum(1800, 5000, 1.5, 0.12, exclude=[t for t, _ in kk]) if len(hb) and np.min(np.abs(hb - t)) < 0.03]; sn = [(t, v) for t, v in sn if v >= 0.5 * np.percentile([w for _, w in sn], 90)] if sn else sn; snare = pack(sn)
    hh = drum(6000, 10500, 1.2, 0.05, gate=False, exclude=[t for t, _ in sn] + [t for t, _ in kk]); hat = pack(hh)

    # recall pass: the tonal detector above is conservative and misses a third to a half of the audible attacks on fast
    # melodies, so the ball would skip notes. Any broadband attack with no note within 50 ms becomes a note; its pitch
    # is the strongest CQT bin right after the attack.
    notes = fill_missed_attacks(y, sr, notes, dur)
    notes = snap_attacks(y, sr, notes, dur)
    has_drums = drumness(y, sr, H, P) >= 0.2
    if not has_drums:  # melody-only track: kick/snare/hat/bass detections are the melody's own transients, not drums
        kick, snare, hat, bass = [], [], [], []

    sustain = [{"t": x["t"], "dur": x["dur"], "midi": x["midi"], "strength": x["strength"]} for x in notes if x["dur"] >= .9]
    mf = librosa.feature.mfcc(y=y, sr=sr, n_mfcc=13, hop_length=HOP); ch = librosa.feature.chroma_cqt(y=y, sr=sr, hop_length=HOP)
    X = np.vstack([librosa.util.normalize(mf, axis=1), ch]); k = int(np.clip(round(dur / 8), 2, 8))
    bd = librosa.frames_to_time(librosa.segment.agglomerative(X, k), sr=sr, hop_length=HOP)
    bounds = [0.0] + [float(b) for b in bd if 1.5 < b < dur - 1.5] + [dur]
    sections = [{"t0": round(a, 3), "t1": round(b, 3), "energy": round(float(np.mean(norm01(rms)[int(a * sr / HOP):int(b * sr / HOP) + 1])), 3)} for a, b in zip(bounds[:-1], bounds[1:])]
    transitions = [{"t": round(b, 3), "strength": 1.0} for b in bounds[1:-1]]
    tl = {"version": 2, "source": Path(path).name, "duration": round(dur, 3), "tempo": round(tempo, 1), "tempoCurve": tempo_curve, "beats": [round(float(b), 3) for b in beats],
          "notes": notes, "bass": bass, "kick": kick, "snare": snare, "hat": hat, "sustain": sustain, "sections": sections, "transitions": transitions, "loudness": loud, "has_drums": bool(has_drums)}
    for lane in ("notes", "bass", "kick", "snare", "hat", "sustain", "transitions"):
        for q, e in enumerate(tl[lane]): e["id"] = f"{lane[:2]}{q}"; e["enabled"] = True
    if out: Path(out).write_text(json.dumps(tl, indent=1), encoding="utf-8")
    return tl


if __name__ == "__main__":
    tl = analyze(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
    print({k: (len(v) if isinstance(v, list) else v) for k, v in tl.items() if k != "loudness"})
