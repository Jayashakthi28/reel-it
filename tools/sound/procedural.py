"""Procedural (numpy) synthesis of comic one-shots and generic ambience layers.

Everything here is original reel-it procedural synthesis: no samples, no models,
no third-party audio. Licensed with the project (MIT); the build manifest labels
these rows "original (reel-it), procedural".
All functions take a seed and return float32 at 48 kHz (mono (n,) unless noted)."""
from __future__ import annotations

import numpy as np
from scipy import signal

from soundlib import SR, bandpass, distance, highpass, lowpass, mono

TAU = 2 * np.pi


def _t(dur: float) -> np.ndarray:
    return np.arange(int(dur * SR)) / SR


def _phase(freq: np.ndarray) -> np.ndarray:
    return np.cumsum(freq) * TAU / SR


def _saw(phase: np.ndarray, harmonics: int = 30, f0: float = 200.0) -> np.ndarray:
    """Band-limited-ish sawtooth by additive synthesis (harmonics capped below 20 kHz)."""
    n = max(1, min(harmonics, int(20000 / max(f0, 1))))
    return sum(np.sin(k * phase) / k for k in range(1, n + 1)) * (2 / np.pi)


def _tv_filter(x: np.ndarray, centers: np.ndarray, q: float, block: int = 256) -> np.ndarray:
    """Time-varying 2nd-order bandpass (block-wise coefficient updates, state carried)."""
    y = np.zeros_like(x)
    zi = np.zeros(2)
    for i in range(0, len(x), block):
        fc = float(np.clip(centers[min(i, len(centers) - 1)], 40, SR / 2.2))
        b, a = signal.iirpeak(fc, q, fs=SR)
        y[i:i + block], zi = signal.lfilter(b, a, x[i:i + block], zi=zi)
    return y


def _smooth_noise(rng, n: int, rate_hz: float) -> np.ndarray:
    """Slow random control signal in [0,1] (cubic-interpolated random points)."""
    pts = max(4, int(n / SR * rate_hz) + 4)
    xs = np.linspace(0, n, pts)
    v = rng.random(pts)
    from scipy.interpolate import CubicSpline
    return np.clip(CubicSpline(xs, v)(np.arange(n)), 0, 1)


def _exp_env(dur: float, tau: float, attack: float = 0.002) -> np.ndarray:
    t = _t(dur)
    return np.minimum(1, t / max(attack, 1e-4)) * np.exp(-t / tau)


def modal(freqs, amps, taus, dur: float, rng=None, detune_hz: float = 0.0, attack: float = 0.001) -> np.ndarray:
    """Sum of exponentially decaying sinusoids (bells, metal, wood). Optional beating pairs via detune."""
    t = _t(dur)
    out = np.zeros_like(t)
    rng = rng or np.random.default_rng(0)
    for f, a, tau in zip(freqs, amps, taus):
        if f >= SR / 2.1:
            continue
        ph = rng.random() * TAU
        s = np.sin(TAU * f * t + ph)
        if detune_hz:
            s = 0.5 * s + 0.5 * np.sin(TAU * (f + detune_hz * rng.uniform(0.5, 1.5)) * t + ph)
        out += a * s * np.exp(-t / tau)
    return out * np.minimum(1, t / attack)


# ===================== comic one-shots =====================
def pop(seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    f0 = rng.uniform(380, 900)
    dur = 0.12
    t = _t(dur)
    f = f0 * (1 + 1.6 * np.exp(-t / 0.012))           # fast downward pitch glide = "pop"
    body = np.sin(_phase(f)) * np.exp(-t / rng.uniform(0.018, 0.035))
    click = rng.standard_normal(len(t)) * np.exp(-t / 0.0015)
    click = bandpass(click, 1500, 9000)
    x = body + 0.35 * click
    return x


def boing(seed: int) -> np.ndarray:
    """Jaw-harp / spring 'boi-oi-oing': buzzy source, wobbling pitch, sweeping resonant formant."""
    rng = np.random.default_rng(seed)
    dur = rng.uniform(0.7, 1.0)
    t = _t(dur)
    f0 = rng.uniform(110, 170)
    vib = rng.uniform(9, 14) * np.exp(-t / 1.5)          # wobble rate slows down
    wob = np.sin(np.cumsum(TAU * vib / SR))
    f = f0 * (1 + 0.5 * np.exp(-t / 0.05)) * (1 + 0.04 * wob * np.exp(-t / 0.6))
    src = _saw(_phase(f), 40, f0)
    centers = 900 + 700 * wob * np.exp(-t / 0.5) + 900 * np.exp(-t / 0.08)
    y = _tv_filter(src, centers, q=6)
    y = np.tanh(2.5 * y / (np.max(np.abs(y)) + 1e-9))
    return y * _exp_env(dur, dur / 3.2, 0.004)


def whoosh(seed: int) -> np.ndarray:
    """Stereo noise sweep with an asymmetric swell and left->right pan."""
    rng = np.random.default_rng(seed)
    dur = rng.uniform(0.45, 0.75)
    t = _t(dur)
    peak = rng.uniform(0.35, 0.55)
    env = np.where(t < peak * dur, (t / (peak * dur)) ** 2.2, np.exp(-(t - peak * dur) / (dur * 0.18)))
    noise = rng.standard_normal(len(t))
    lo, hi = rng.uniform(250, 450), rng.uniform(1800, 3200)
    centers = lo + (hi - lo) * np.sin(np.pi * np.clip(t / dur, 0, 1)) ** 1.5
    y = _tv_filter(noise, centers, q=1.4) * env
    y += 0.25 * lowpass(noise, 300) * env                 # air body
    pan = np.linspace(-0.8, 0.8, len(t)) * rng.choice([-1, 1])
    th = (pan + 1) * np.pi / 4
    return np.stack([y * np.cos(th), y * np.sin(th)], axis=1)


def thud(seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    dur = 0.45
    t = _t(dur)
    f = rng.uniform(55, 75) * (1 + 0.9 * np.exp(-t / 0.02))
    body = np.sin(_phase(f)) * np.exp(-t / rng.uniform(0.08, 0.14))
    knock = lowpass(rng.standard_normal(len(t)), rng.uniform(700, 1400)) * np.exp(-t / 0.012)
    x = body + 0.6 * knock
    return np.tanh(1.8 * x) / np.tanh(1.8)


def tick(seed: int) -> np.ndarray:
    """Woodblock / clock tick: two damped modes + click."""
    rng = np.random.default_rng(seed)
    f1 = rng.uniform(1500, 2600)
    x = modal([f1, f1 * 1.72, f1 * 2.9], [1, 0.5, 0.25], [0.012, 0.007, 0.004], 0.06, rng)
    x += 0.3 * highpass(rng.standard_normal(len(x)), 3000) * np.exp(-_t(0.06) / 0.001)
    return x


def _bell(f0: float, dur: float, rng, kind: str = "glock") -> np.ndarray:
    ratios = {"glock": [1, 2.76, 5.40, 8.93], "tubular": [1, 2.0, 3.0, 4.2, 5.4, 6.8],
              "brass": [1, 1.98, 2.92, 4.07, 5.35, 6.72], "service": [1, 2.32, 4.25, 6.63, 9.38]}[kind]
    amps = [1, 0.45, 0.25, 0.15, 0.08, 0.05][: len(ratios)]
    taus = [dur / 2.5 / (1 + 0.6 * i) for i in range(len(ratios))]
    x = modal([f0 * r for r in ratios], amps, taus, dur, rng, detune_hz=1.2 if kind == "brass" else 0.0)
    strike = highpass(rng.standard_normal(len(x)), 4000) * np.exp(-_t(dur) / 0.002) * 0.15
    return x + strike


def chime(seed: int) -> np.ndarray:
    """End-card chime: two or three rising bell notes (pentatonic), stereo-spread."""
    rng = np.random.default_rng(seed)
    kind = ["glock", "tubular", "brass"][seed % 3]
    base = rng.choice([784.0, 880.0, 1046.5]) if kind == "glock" else rng.choice([523.25, 587.33, 659.25])
    steps = [1, 1.335, 1.5] if rng.random() < 0.5 else [1, 1.26, 1.5, 2.0]
    gap = rng.uniform(0.11, 0.16)
    dur = 1.8
    out = np.zeros((int((dur + gap * len(steps)) * SR), 2))
    for i, s in enumerate(steps):
        note = _bell(base * s, dur, rng, kind) * (0.8 + 0.2 * i / len(steps))
        a = int(i * gap * SR)
        pan = -0.4 + 0.8 * i / max(1, len(steps) - 1)
        th = (pan + 1) * np.pi / 4
        out[a:a + len(note), 0] += note * np.cos(th)
        out[a:a + len(note), 1] += note * np.sin(th)
    return out


def ding(seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    kind = ["service", "glock", "brass"][seed % 3]
    f0 = {"service": rng.uniform(1250, 1700), "glock": rng.uniform(1300, 1800), "brass": rng.uniform(900, 1300)}[kind]
    return _bell(f0, 1.3, rng, kind)


def sparkle(seed: int) -> np.ndarray:
    """Magic twinkle: a cascade of short high pings (pentatonic) + airy shimmer, stereo."""
    rng = np.random.default_rng(seed)
    dur = rng.uniform(0.8, 1.1)
    out = np.zeros((int((dur + 0.5) * SR), 2))
    scale = np.array([1, 9 / 8, 5 / 4, 3 / 2, 5 / 3, 2, 9 / 4, 5 / 2, 3, 10 / 3, 4]) * rng.uniform(1500, 2000)
    n = rng.integers(10, 16)
    upward = rng.random() < 0.6
    for i in range(n):
        at = (i / n) * dur * rng.uniform(0.85, 1.0)
        idx = int(i / n * (len(scale) - 1)) if upward else rng.integers(0, len(scale))
        f = scale[idx] * rng.uniform(0.995, 1.005)
        p = modal([f, f * 2.76], [1, 0.3], [rng.uniform(0.05, 0.12), 0.03], 0.4, rng) * rng.uniform(0.4, 1.0)
        th = (rng.uniform(-0.9, 0.9) + 1) * np.pi / 4
        a = int(at * SR)
        out[a:a + len(p), 0] += p * np.cos(th)
        out[a:a + len(p), 1] += p * np.sin(th)
    sh = highpass(rng.standard_normal(len(out)), 6000)
    env = np.sin(np.pi * np.clip(np.arange(len(out)) / (dur * SR), 0, 1)) ** 2
    out += 0.05 * np.stack([sh * env, np.roll(sh, 999) * env], axis=1)
    return out


def pot_clang(seed: int) -> np.ndarray:
    """A metal vessel struck: dense inharmonic modes + a short transient (a pan, a tin)."""
    rng = np.random.default_rng(seed)
    f0 = rng.uniform(280, 520)
    ratios = np.sort(np.concatenate([[1, 1.47, 2.09, 2.56, 3.39, 4.18], rng.uniform(4.5, 11, 8)]))
    amps = 1 / (1 + 0.35 * np.arange(len(ratios)))
    taus = 0.5 / (1 + 0.4 * np.arange(len(ratios)))
    x = modal(f0 * ratios, amps, taus, 1.2, rng, detune_hz=2.0)
    x += bandpass(rng.standard_normal(len(x)), 800, 7000) * np.exp(-_t(1.2) / 0.006) * 0.8
    if rng.random() < 0.5:                                 # lid rattle / second bounce
        b = int(rng.uniform(0.09, 0.16) * SR)
        x[b:] += 0.4 * x[: len(x) - b]
    return x


# ===================== ambience layers (mono unless noted) =====================
def wind(seed: int, dur: float, gustiness: float = 0.6) -> np.ndarray:
    rng = np.random.default_rng(seed)
    n = int(dur * SR)
    w = rng.standard_normal(n)
    brown = np.cumsum(w)
    brown = highpass(brown - np.mean(brown), 30)
    brown /= np.max(np.abs(brown)) + 1e-9
    g = 0.35 + gustiness * _smooth_noise(rng, n, 0.35)
    c = 250 + 700 * _smooth_noise(rng, n, 0.25)
    y = _tv_filter(brown + 0.15 * w / 4, c, q=0.8, block=1024)
    return y * g


def rustle(seed: int, dur: float, rate: float = 0.4) -> np.ndarray:
    """Leaves: high noise grains gated by gusts."""
    rng = np.random.default_rng(seed)
    n = int(dur * SR)
    gust = _smooth_noise(rng, n, rate) ** 2
    grains = np.zeros(n)
    idx = rng.integers(0, n, int(dur * 900))
    grains[idx] = rng.standard_normal(len(idx))
    grains = bandpass(grains, 1800, 9000) * 3
    hiss = bandpass(rng.standard_normal(n), 2500, 10000) * 0.3
    return (grains + hiss) * gust


def crickets(seed: int, dur: float, n_insects: int = 5) -> np.ndarray:
    """Stereo field crickets: each insect = carrier ~4-5 kHz gated in chirps of 3-5 pulses."""
    rng = np.random.default_rng(seed)
    n = int(dur * SR)
    out = np.zeros((n, 2))
    t = np.arange(n) / SR
    for _ in range(n_insects):
        fc = rng.uniform(3800, 5200)
        pulse_rate = rng.uniform(25, 40)
        chirp_period = rng.uniform(0.35, 0.9)
        pulses = rng.integers(3, 6)
        ph = rng.uniform(0, chirp_period)
        within = (t + ph) % chirp_period
        gate = (within < pulses / pulse_rate) * (np.sin(np.pi * ((within * pulse_rate) % 1)) ** 2)
        s = np.sin(TAU * fc * t + rng.random() * TAU) * gate
        s *= 0.6 + 0.4 * _smooth_noise(rng, n, 0.1)
        lvl = rng.uniform(0.2, 1.0)
        th = (rng.uniform(-0.9, 0.9) + 1) * np.pi / 4
        out[:, 0] += s * lvl * np.cos(th)
        out[:, 1] += s * lvl * np.sin(th)
    return out


def fire(seed: int, dur: float) -> np.ndarray:
    """Wood fire in a fireplace: low roar + random crackles."""
    rng = np.random.default_rng(seed)
    n = int(dur * SR)
    roar = lowpass(np.cumsum(rng.standard_normal(n)), 400)
    roar = highpass(roar - roar.mean(), 40)
    roar = roar / (np.max(np.abs(roar)) + 1e-9) * (0.6 + 0.4 * _smooth_noise(rng, n, 1.5))
    crack = np.zeros(n)
    k = int(dur * rng.uniform(2, 5))
    for at in rng.integers(0, n - 4000, k):
        m = int(rng.uniform(0.002, 0.02) * SR)
        burst = rng.standard_normal(m) * np.exp(-np.arange(m) / (m / 4))
        lo = rng.uniform(800, 2500)
        burst = bandpass(burst, lo, min(lo * 4, 16000))
        crack[at:at + m] += burst * rng.uniform(0.3, 1.5)
    fizz = bandpass(rng.standard_normal(n), 3000, 9000) * 0.04 * _smooth_noise(rng, n, 2)
    return 0.25 * roar + crack + fizz


def distant_bell(seed: int) -> np.ndarray:
    """A bell heard across a distance (low-passed, short diffuse tail)."""
    rng = np.random.default_rng(seed)
    x = _bell(rng.uniform(380, 520), 4.0, rng, "brass")
    return distance(x, 0.75, seed=seed)


def room_tone(seed: int, dur: float, cutoff: float = 500) -> np.ndarray:
    rng = np.random.default_rng(seed)
    b = np.cumsum(rng.standard_normal(int(dur * SR)))
    b = highpass(b - b.mean(), 30)
    return lowpass(b / (np.max(np.abs(b)) + 1e-9), cutoff)


ONE_SHOTS = {"pop": pop, "boing": boing, "whoosh": whoosh, "thud": thud, "tick": tick, "chime": chime,
             "sparkle": sparkle, "ding": ding}
