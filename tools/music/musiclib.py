"""Analysis + processing helpers for the music stage (loop cutting, sting picking, QA metrics, CLAP)."""
from __future__ import annotations

import os
from dataclasses import dataclass

import librosa
import numpy as np
import pyloudnorm as pyln
from scipy import signal

SR = 48000

# laion/larger_clap_music @ a0b4534 is NOT usable: its text tower is collapsed (pairwise text cos ~0.999,
# audio-text cos < 0.01, logit_scale_a ~1.0), so it cannot rank captions and its zero-shot vocal probability
# sits at ~0.71 for every clip. The general checkpoint from the same family is healthy (logit_scale ~38.7,
# text cos spread -0.3..0.6), so we rank with that instead. Both are Apache-2.0.
CLAP_REPO = "laion/larger_clap_general"                   # Apache-2.0
CLAP_REV = "ada0c23a36c4e8582805bb38fec3905903f18b41"
VOCAL_PROMPTS = [  # zero-shot vocal-presence check, index 0 = instrumental
    "instrumental music with no singing",
    "music with a person singing vocals",
    "a choir singing",
    "a person speaking or chanting words",
]


# ---------------------------------------------------------------- basic metrics
def mono(x: np.ndarray) -> np.ndarray:
    return x.mean(axis=1) if x.ndim == 2 else x


def lufs(x: np.ndarray, sr: int = SR) -> float:
    return float(pyln.Meter(sr).integrated_loudness(x))


def short_term_lufs(x: np.ndarray, sr: int = SR, win: float = 3.0, hop: float = 1.0) -> np.ndarray:
    meter = pyln.Meter(sr, block_size=0.4)
    out = []
    n, h = int(win * sr), int(hop * sr)
    for s in range(0, max(1, len(x) - n + 1), h):
        v = meter.integrated_loudness(x[s:s + n])
        out.append(v if np.isfinite(v) else -70.0)
    return np.array(out)


def clip_count(x: np.ndarray, thr: float = 0.999) -> int:
    return int(np.sum(np.abs(x) >= thr))


def true_peak_db(x: np.ndarray, sr: int = SR) -> float:
    up = signal.resample_poly(x, 4, 1, axis=0)
    return float(20 * np.log10(np.max(np.abs(up)) + 1e-12))


def speech_band_ratio(x: np.ndarray, sr: int = SR) -> float:
    """Share of spectral energy in the 1-4 kHz speech-intelligibility band (0..1)."""
    f, p = signal.welch(mono(x), sr, nperseg=4096)
    tot = p[(f >= 40) & (f <= 16000)].sum() + 1e-20
    return float(p[(f >= 1000) & (f <= 4000)].sum() / tot)


def spectral_centroid_hz(x: np.ndarray, sr: int = SR) -> float:
    return float(np.median(librosa.feature.spectral_centroid(y=mono(x).astype(np.float32), sr=sr)))


def onset_density(x: np.ndarray, sr: int = SR) -> float:
    """Onsets per second: a rough 'busyness' measure (dialogue beds want mid-low)."""
    y = librosa.resample(mono(x).astype(np.float32), orig_sr=sr, target_sr=22050)
    on = librosa.onset.onset_detect(y=y, sr=22050, units="time")
    return float(len(on) / (len(y) / 22050))


# ---------------------------------------------------------------- loop cutting
@dataclass
class LoopCut:
    start: int
    end: int
    xfade: int
    tempo: float
    seam_sim: float


def _features(y22: np.ndarray):
    hop = 512
    chroma = librosa.feature.chroma_cqt(y=y22, sr=22050, hop_length=hop)
    mel = librosa.power_to_db(librosa.feature.melspectrogram(y=y22, sr=22050, hop_length=hop, n_mels=64))
    rms = librosa.feature.rms(y=y22, hop_length=hop)[0]
    return hop, chroma, mel, rms


def _cos(a, b):
    a, b = a.ravel(), b.ravel()
    return float(np.dot(a, b) / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-9))


def find_loop(x: np.ndarray, target_bpm: float, loop_sec: float = 60.0, min_start: float = 3.0,
              sr: int = SR) -> LoopCut:
    """Pick a bar-aligned [start, end) of ~loop_sec whose seam (end -> start) is most similar."""
    y = librosa.resample(mono(x).astype(np.float32), orig_sr=sr, target_sr=22050)
    tempo, beats = librosa.beat.beat_track(y=y, sr=22050, start_bpm=target_bpm, units="time", tightness=200)
    tempo = float(np.atleast_1d(tempo)[0])
    # accept half/double-time detections
    for m in (0.5, 2.0):
        if abs(tempo * m - target_bpm) < abs(tempo - target_bpm):
            tempo *= m
    beat_sec = 60.0 / tempo
    hop, chroma, mel, rms = _features(y)
    fps = 22050 / hop
    win = int(2 * beat_sec * fps)  # compare 2 beats after start vs 2 beats after end
    dur = len(y) / 22050
    best = None
    for a in beats:
        if a < min_start:
            continue
        for b in beats:
            L = b - a
            if not (loop_sec - 3 <= L <= loop_sec + 3) or b + 2 * beat_sec > dur - 0.5:
                continue
            bars = L / (4 * beat_sec)
            if abs(bars - round(bars)) > 0.12:  # keep whole bars so the groove phase matches
                continue
            ia, ib = int(a * fps), int(b * fps)
            if ib + win >= chroma.shape[1]:
                continue
            sim = (0.45 * _cos(chroma[:, ia:ia + win], chroma[:, ib:ib + win])
                   + 0.35 * _cos(mel[:, ia:ia + win] + 80, mel[:, ib:ib + win] + 80)
                   + 0.20 * (1 - abs(np.log((rms[ia:ia + win].mean() + 1e-6) / (rms[ib:ib + win].mean() + 1e-6)))))
            score = sim - 0.01 * abs(L - loop_sec)
            if best is None or score > best[0]:
                best = (score, a, b, sim)
    if best is None:  # fall back to a plain cut
        a = min_start
        b = min(a + loop_sec, dur - beat_sec - 0.5)
        best = (0.0, a, b, 0.0)
    _, a, b, sim = best
    return LoopCut(int(a * sr), int(b * sr), int(beat_sec * sr), tempo, float(sim))


def render_loop(x: np.ndarray, cut: LoopCut) -> np.ndarray:
    """x[start:end] with the audio that follows `end` equal-power crossfaded into the head => seamless wrap."""
    out = x[cut.start:cut.end].copy()
    n = min(cut.xfade, len(x) - cut.end)
    t = np.linspace(0, np.pi / 2, n)[:, None]
    out[:n] = x[cut.start:cut.start + n] * np.sin(t) + x[cut.end:cut.end + n] * np.cos(t)
    return out


def seam_score(loop: np.ndarray, sr: int = SR) -> dict:
    """How audible is the wrap? Spectral flux at the seam vs the loop's own flux distribution."""
    y = mono(loop).astype(np.float32)
    wrapped = np.concatenate([y[-sr * 2:], y[:sr * 2]])
    S = np.abs(librosa.stft(wrapped, n_fft=1024, hop_length=256))
    flux = np.sqrt((np.diff(np.log1p(S * 50), axis=1).clip(min=0) ** 2).sum(axis=0))
    seam_i = (sr * 2) // 256
    seam_flux = flux[max(0, seam_i - 2):seam_i + 3].max()
    Sall = np.abs(librosa.stft(y, n_fft=1024, hop_length=256))
    fall = np.sqrt((np.diff(np.log1p(Sall * 50), axis=1).clip(min=0) ** 2).sum(axis=0))
    pct = float((fall < seam_flux).mean())  # 0.5 = as ordinary as a typical frame; >0.98 = a jolt
    jump = float(np.max(np.abs(loop[-1] - loop[0])))
    return {"seam_flux_pct": round(pct, 3), "seam_sample_jump": round(jump, 4)}


# ---------------------------------------------------------------- stings
def pick_sting(x: np.ndarray, mode: str, lo: float, hi: float, sr: int = SR) -> tuple[np.ndarray, dict]:
    y = librosa.resample(mono(x).astype(np.float32), orig_sr=sr, target_sr=22050)
    hop = 256
    env = librosa.onset.onset_strength(y=y, sr=22050, hop_length=hop)
    rms = librosa.feature.rms(y=y, frame_length=1024, hop_length=hop)[0]
    t = librosa.frames_to_time(np.arange(len(env)), sr=22050, hop_length=hop)
    peaks = librosa.util.peak_pick(env, pre_max=8, post_max=8, pre_avg=20, post_avg=20, delta=0.3, wait=10)
    if len(peaks) == 0:
        peaks = np.array([int(np.argmax(env))])
    strong = [p for p in peaks if env[p] >= 0.5 * env[peaks].max()]
    if mode == "hit":
        p = max(peaks[t[peaks] < max(2.0, t[-1] - hi)], key=lambda q: env[q], default=strong[0])
        start = t[p] - 0.03
        peak_rms = rms[p:p + int(0.3 * 22050 / hop)].max()
        tail = np.where(rms[p:] < peak_rms * 10 ** (-24 / 20))[0]
        end = t[p] + (t[tail[0]] - t[0] if len(tail) else hi)
        end = float(np.clip(end, start + lo, start + hi))
    else:  # ending: last strong onset = final accent; start ~ (target) earlier, on an onset
        p = strong[-1]
        peak_rms = rms[p:p + int(0.3 * 22050 / hop)].max()
        tail = np.where(rms[p:] < peak_rms * 10 ** (-30 / 20))[0]
        ring = min(t[tail[0]] - t[0] if len(tail) else 1.2, 1.4)
        end = t[p] + max(ring, 0.6)
        want = (lo + hi) / 2
        cands = [q for q in peaks if lo <= end - t[q] <= hi]
        start = (t[min(cands, key=lambda q: abs(end - t[q] - want))] - 0.03) if cands else end - want
    s0, s1 = max(0, int(start * sr)), min(len(x), int(end * sr))
    seg = x[s0:s1].copy()
    fi, fo = int(0.006 * sr), int(min(0.35, 0.3 * (s1 - s0) / sr) * sr)
    seg[:fi] *= np.linspace(0, 1, fi)[:, None]
    seg[-fo:] *= (np.cos(np.linspace(0, np.pi / 2, fo)) ** 2)[:, None]
    pre = rms[max(0, p - 20):max(1, p - 2)].mean() + 1e-6
    punch = float(20 * np.log10(rms[p:p + 8].max() / pre))
    return seg, {"start_sec": round(s0 / sr, 3), "end_sec": round(s1 / sr, 3), "punch_db": round(punch, 1)}


# ---------------------------------------------------------------- processing
def speech_dip(x: np.ndarray, db: float, sr: int = SR, f0: float = 2200, q: float = 0.7) -> np.ndarray:
    """RBJ peaking EQ: broad cut centred in the speech band so the voice sits on top of the bed."""
    if db == 0:
        return x
    A = 10 ** (db / 40)
    w0 = 2 * np.pi * f0 / sr
    alpha = np.sin(w0) / (2 * q)
    b = np.array([1 + alpha * A, -2 * np.cos(w0), 1 - alpha * A])
    a = np.array([1 + alpha / A, -2 * np.cos(w0), 1 - alpha / A])
    # filtfilt on a loop: pad circularly so the seam stays seamless
    pad = sr
    xx = np.concatenate([x[-pad:], x, x[:pad]], axis=0)
    yy = signal.filtfilt(b / a[0], a / a[0], xx, axis=0)
    return yy[pad:-pad]


def normalize(x: np.ndarray, target_lufs: float, tp_db: float, sr: int = SR) -> tuple[np.ndarray, float]:
    g = 10 ** ((target_lufs - lufs(x, sr)) / 20)
    y = x * g
    tp = true_peak_db(y, sr)
    if tp > tp_db:  # soft-knee peak limiting on the rare transient: tanh above the ceiling
        ceil = 10 ** (tp_db / 20)
        y = np.where(np.abs(y) > 0.7 * ceil, np.sign(y) * (0.7 * ceil + 0.3 * ceil * np.tanh((np.abs(y) - 0.7 * ceil) / (0.3 * ceil))), y)
    return y, tp


# ---------------------------------------------------------------- CLAP
class Clap:
    def __init__(self):
        import torch
        from transformers import ClapModel, ClapProcessor
        os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
        self.torch = torch
        self.dev = "mps" if torch.backends.mps.is_available() else "cpu"
        self.model = ClapModel.from_pretrained(CLAP_REPO, revision=CLAP_REV, use_safetensors=False).to(self.dev).eval()
        self.proc = ClapProcessor.from_pretrained(CLAP_REPO, revision=CLAP_REV)
        # Zero-shot temperature: the contrastive logit scale the checkpoint was trained with (not a magic 100).
        self.logit_scale = float(np.clip(self.model.logit_scale_a.exp().item(), 10.0, 100.0))

    def text(self, texts: list[str]) -> np.ndarray:
        with self.torch.no_grad():
            inp = self.proc(text=texts, return_tensors="pt", padding=True).to(self.dev)
            e = self.model.get_text_features(**inp)
        e = e / e.norm(dim=-1, keepdim=True)
        return e.cpu().numpy()

    def audio(self, x: np.ndarray, sr: int = SR, chunk: float = 10.0) -> np.ndarray:
        y = mono(x).astype(np.float32)
        if sr != 48000:
            y = librosa.resample(y, orig_sr=sr, target_sr=48000)
        n = int(chunk * 48000)
        chunks = [y[i:i + n] for i in range(0, max(1, len(y) - n // 2), n)] or [y]
        with self.torch.no_grad():
            inp = self.proc(audio=chunks, sampling_rate=48000, return_tensors="pt").to(self.dev)
            e = self.model.get_audio_features(**inp)
        e = e / e.norm(dim=-1, keepdim=True)
        m = e.mean(dim=0)
        return (m / m.norm()).cpu().numpy()

    def score(self, a: np.ndarray, t: np.ndarray) -> float:
        return float(a @ t)

    def vocal_prob(self, a: np.ndarray, vocal_text_emb: np.ndarray) -> float:
        logits = self.logit_scale * (vocal_text_emb @ a)
        p = np.exp(logits - logits.max())
        p /= p.sum()
        return float(1 - p[0])
