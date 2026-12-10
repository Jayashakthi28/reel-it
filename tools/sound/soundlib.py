"""Shared DSP + IO helpers for the sound-library builder. 48 kHz float32 numpy arrays, shape (n,) or (n, 2)."""
from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path

import numpy as np
import pyloudnorm as pyln
import soundfile as sf
from scipy import signal

SR = 48_000
HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
CACHE = HERE / ".cache"
RAW = CACHE / "raw"            # downloaded third-party originals (gitignored)
DECODED = CACHE / "decoded"    # 48 kHz float WAV copies of RAW
CAND = CACHE / "candidates"    # per-cue candidate WAVs + candidates.json


def _env_path(name: str, default: Path) -> Path:
    v = os.environ.get(name)
    return Path(v).resolve() if v else default


# Where the built library goes. Default: the bundled renderer's public dir; point it at a
# project's own renderer with REEL_IT_AUDIO_DIR (build.py also takes --out).
AUDIO_OUT = _env_path("REEL_IT_AUDIO_DIR", REPO / "templates" / "remotion-project" / "public" / "audio")
MANIFEST = AUDIO_OUT / "manifest.sfx.json"
REVIEW = _env_path("REEL_IT_REVIEW_DIR", REPO / "renders" / "sound-review")


# ---------- IO ----------
def decode(path: Path, sr: int = SR) -> np.ndarray:
    """Decode any audio file with ffmpeg to float32 at `sr`. Keeps channel count (mono -> (n,), stereo -> (n,2))."""
    path = Path(path)
    out = DECODED / (hashlib.sha1(str(path).encode()).hexdigest()[:16] + f"_{sr}.wav")
    if not out.exists():
        out.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(path),
                        "-ar", str(sr), "-c:a", "pcm_f32le", str(out)], check=True)
    x, _ = sf.read(out, dtype="float32", always_2d=False)
    if x.ndim == 2 and x.shape[1] > 2:
        x = x[:, :2]
    return x


def write_wav(path: Path, x: np.ndarray, sr: int = SR) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    sf.write(path, x.astype(np.float32), sr, subtype="FLOAT")


def encode_m4a(wav: Path, out: Path, bitrate: str) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(wav), "-c:a", "aac",
                    "-b:a", bitrate, "-ar", str(SR), "-movflags", "+faststart",
                    "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:a", "+bitexact", str(out)], check=True)


def sha256(path: Path) -> str:
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def read_json(p: Path, default=None):
    return json.loads(Path(p).read_text()) if Path(p).exists() else default


# ---------- channel / level helpers ----------
def mono(x: np.ndarray) -> np.ndarray:
    return x.mean(axis=1) if x.ndim == 2 else x


def stereo(x: np.ndarray) -> np.ndarray:
    return np.stack([x, x], axis=1) if x.ndim == 1 else x


def db(x: float) -> float:
    return 20 * np.log10(max(float(x), 1e-12))


def peak_db(x: np.ndarray) -> float:
    return db(np.max(np.abs(x)))


def true_peak_db(x: np.ndarray) -> float:
    """4x-oversampled peak (approximation of ITU-R BS.1770 true peak)."""
    y = signal.resample_poly(x, 4, 1, axis=0)
    return db(np.max(np.abs(y)))


def lufs(x: np.ndarray, sr: int = SR) -> float:
    return float(pyln.Meter(sr).integrated_loudness(x))


def norm_lufs(x: np.ndarray, target: float, sr: int = SR) -> np.ndarray:
    return x * 10 ** ((target - lufs(x, sr)) / 20)


def norm_peak(x: np.ndarray, target_db: float) -> np.ndarray:
    return x * 10 ** ((target_db - peak_db(x)) / 20)


def gain(x: np.ndarray, g_db: float) -> np.ndarray:
    return x * 10 ** (g_db / 20)


def rms_db(x: np.ndarray) -> float:
    return db(np.sqrt(np.mean(np.square(x)) + 1e-20))


# ---------- envelopes / edits ----------
def fade(x: np.ndarray, fin: float = 0.005, fout: float = 0.03, sr: int = SR) -> np.ndarray:
    x = x.copy()
    ni, no = int(fin * sr), int(fout * sr)
    if ni:
        w = np.sin(np.linspace(0, np.pi / 2, ni)) ** 2
        x[:ni] *= w[:, None] if x.ndim == 2 else w
    if no:
        w = np.cos(np.linspace(0, np.pi / 2, no)) ** 2
        x[-no:] *= w[:, None] if x.ndim == 2 else w
    return x


def trim(x: np.ndarray, thresh_db: float = -45.0, pad: float = 0.01, sr: int = SR) -> np.ndarray:
    """Trim leading/trailing material quieter than `thresh_db` relative to the peak (10 ms frames)."""
    m = np.abs(mono(x))
    hop = int(0.01 * sr)
    n = len(m) // hop
    if n == 0:
        return x
    fr = m[: n * hop].reshape(n, hop).max(axis=1)
    on = np.where(fr > np.max(fr) * 10 ** (thresh_db / 20))[0]
    if not len(on):
        return x
    a = max(0, on[0] * hop - int(pad * sr))
    b = min(len(m), (on[-1] + 1) * hop + int(pad * sr))
    return x[a:b]


def seg(x: np.ndarray, start: float, dur: float, sr: int = SR) -> np.ndarray:
    a = int(start * sr)
    return x[a: a + int(dur * sr)]


def loop_crossfade(x: np.ndarray, length: float, xfade: float = 2.0, sr: int = SR) -> np.ndarray:
    """Return exactly `length` s that loops seamlessly: needs len(x) >= length+xfade.
    out[:X] = x[:X]*fade_in + x[L:L+X]*fade_out (equal power), out[X:L] = x[X:L].
    The sample after out[L-1]=x[L-1] is out[0]≈x[L], so the wrap is continuous."""
    L, X = int(length * sr), int(xfade * sr)
    assert len(x) >= L + X, f"need {(L + X) / sr:.1f}s, have {len(x) / sr:.1f}s"
    out = x[:L].copy()
    t = np.linspace(0, np.pi / 2, X)
    fi, fo = np.sin(t) ** 2, np.cos(t) ** 2
    if x.ndim == 2:
        fi, fo = fi[:, None], fo[:, None]
    # equal-power for uncorrelated material (ambience) -> sqrt weights
    out[:X] = x[:X] * np.sqrt(fi) + x[L:L + X] * np.sqrt(fo)
    return out


def loop_seam_db(x: np.ndarray, sr: int = SR, win: float = 0.2) -> float:
    """RMS level jump (dB) across the wrap point: |rms(last win) - rms(first win)|. Small = seamless
    (a scattered event starting right at 0 s can raise this legitimately; see loop_step_db)."""
    n = int(win * sr)
    return abs(rms_db(x[-n:]) - rms_db(x[:n]))


def loop_step_db(x: np.ndarray) -> float:
    """Sample step across the wrap (last -> first sample) relative to the 99th percentile of normal sample steps.
    <= 0 dB means the wrap is no bigger a jump than ordinary signal motion (no click)."""
    m = mono(x)
    return db(np.max(np.abs(np.atleast_1d(m[0] - m[-1]))) / (np.percentile(np.abs(np.diff(m)), 99) + 1e-12))


def place(bed: np.ndarray, clip: np.ndarray, at: float, g_db: float = 0.0, pan: float = 0.0, sr: int = SR,
          wrap: bool = True) -> None:
    """Mix `clip` into stereo `bed` in place at time `at` with gain and constant-power pan (-1..1).
    With wrap=True, material running past the end wraps to the start (keeps loops seamless)."""
    c = mono(clip) * 10 ** (g_db / 20)
    th = (pan + 1) * np.pi / 4
    st = np.stack([c * np.cos(th), c * np.sin(th)], axis=1)
    a = int(at * sr) % len(bed)
    n = min(len(st), len(bed))
    first = min(n, len(bed) - a)
    bed[a:a + first] += st[:first]
    if wrap and n > first:
        bed[: n - first] += st[first:n]


def lowpass(x: np.ndarray, hz: float, order: int = 4, sr: int = SR) -> np.ndarray:
    sos = signal.butter(order, hz, "low", fs=sr, output="sos")
    return signal.sosfilt(sos, x, axis=0)


def highpass(x: np.ndarray, hz: float, order: int = 4, sr: int = SR) -> np.ndarray:
    sos = signal.butter(order, hz, "high", fs=sr, output="sos")
    return signal.sosfilt(sos, x, axis=0)


def bandpass(x: np.ndarray, lo: float, hi: float, order: int = 2, sr: int = SR) -> np.ndarray:
    sos = signal.butter(order, [lo, hi], "band", fs=sr, output="sos")
    return signal.sosfilt(sos, x, axis=0)


def distance(x: np.ndarray, amount: float = 0.5, sr: int = SR, seed: int = 0) -> np.ndarray:
    """Cheap 'far away' treatment: lowpass + a short diffuse tail (noise-burst convolution)."""
    rng = np.random.default_rng(seed)
    y = lowpass(mono(x), 7000 - 4500 * amount)
    n = int(0.6 * sr)
    ir = rng.standard_normal(n) * np.exp(-np.arange(n) / (0.12 * sr))
    ir = lowpass(ir, 4000)
    ir /= np.sqrt(np.sum(ir ** 2))
    wet = signal.fftconvolve(y, ir)[: len(y)]
    return (1 - amount) * y + amount * 0.7 * wet


def onsets(x: np.ndarray, sr: int = SR, thresh_db: float = -20.0, min_gap: float = 0.25) -> list[tuple[float, float]]:
    """Very simple event finder: returns (start, end) seconds of regions louder than thresh_db rel. peak."""
    m = np.abs(mono(x))
    hop = int(0.01 * sr)
    n = len(m) // hop
    fr = m[: n * hop].reshape(n, hop).max(axis=1)
    on = fr > fr.max() * 10 ** (thresh_db / 20)
    ev, i = [], 0
    while i < n:
        if on[i]:
            j = i
            while j < n and (on[j] or (j + int(min_gap / 0.01) < n and on[j:j + int(min_gap / 0.01)].any())):
                j += 1
            ev.append((i * 0.01, j * 0.01))
            i = j
        i += 1
    return ev
