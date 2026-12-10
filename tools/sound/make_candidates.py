"""Generate candidates per cue into .cache/candidates/<cue>/<id>.wav (+ candidates.json).

Sources, in order of preference:
1. pre-generated Stable Audio Open output, if any is present in .cache/sao/<cue>/ (no
   generator ships here: this branch only consumes files produced elsewhere and needs
   that model's own licence);
2. procedural synthesis (procedural.py) — always available, always original;
3. CC0 / public-domain recordings fetched by fetch.py (Kenney packs, Wikimedia PD).

Ambiences are layered composites of procedural beds (and, for a pack that adds its own
sources, of recordings), built as seamless loops.

Usage: uv run make_candidates.py [cue ...]
"""
from __future__ import annotations

import json
import sys

import numpy as np

import procedural as P
from cues import AMBIENCE, AMBIENCE_SEC, AMBIENCE_XFADE, SFX
from soundlib import (CACHE, CAND, RAW, SR, decode, distance, fade, gain, highpass, loop_crossfade, lowpass, mono,
                      norm_peak, onsets, place, read_json, rms_db, stereo, trim, write_wav)

LOCK = read_json(RAW / "sources.lock.json", {})
ORIGINAL = {"licence": "original (reel-it), procedural", "url": "tools/sound/procedural.py"}


# ---------------- provenance ----------------
def comp_commons(key: str) -> dict:
    e = LOCK[f"commons:{key}"]
    return {"source": e["title"], "url": e["page"], "licence": e["licence"] if e["licence"] != "Public domain"
            else "Public domain", "author": e["author"], "sha256": e["sha256"]}


def comp_kenney(pack: str, f: str) -> dict:
    e = LOCK[f"kenney:{pack}/{f}"]
    return {"source": f"Kenney {pack}/{f}", "url": e["page"], "licence": "CC0", "author": e["author"],
            "sha256": e["sha256"]}


def raw(key: str) -> np.ndarray:
    return decode(next((RAW / "commons").glob(f"{key}.*")))


def kenney(pack: str, f: str) -> np.ndarray:
    return decode(RAW / "kenney" / pack / f)


def licence_of(components: list[dict]) -> str:
    lic = sorted({c["licence"] for c in components})
    return " + ".join(lic)


# ---------------- helpers ----------------
def level(x: np.ndarray, target_rms_db: float) -> np.ndarray:
    return gain(x, target_rms_db - rms_db(x))


def bed(x: np.ndarray, n: int, rng, xf: float = 0.6, skip: tuple[float, float] | None = None) -> np.ndarray:
    """Endless-ish texture of n samples from x by splicing random segments with equal-power crossfades.
    `skip` = (start,end) seconds of x to avoid (e.g. a passing car). Used for pack recordings."""
    x = stereo(x)
    if skip:
        a, b = int(skip[0] * SR), int(skip[1] * SR)
        x = np.concatenate([x[:a], x[b:]])
    X = int(xf * SR)
    out = np.zeros((n + X, 2))
    pos = 0
    w = np.linspace(0, np.pi / 2, X)
    fi, fo = (np.sin(w) ** 2)[:, None], (np.cos(w) ** 2)[:, None]
    while pos < n:
        L = int(min(len(x) - 1, rng.uniform(6, 14) * SR))
        s = rng.integers(0, max(1, len(x) - L))
        chunk = x[s:s + L].copy()
        chunk[:X] *= np.sqrt(fi) if pos else 1
        chunk[-X:] *= np.sqrt(fo)
        end = min(len(out), pos + len(chunk))
        out[pos:end] += chunk[: end - pos]
        pos += len(chunk) - X
    return out[:n]


def events(x: np.ndarray, maxlen: float, k: int, rng=None, thresh_db: float = -18, min_gap: float = 0.15,
           min_len: float = 0.05) -> list[tuple[float, np.ndarray]]:
    """Up to k non-overlapping loud windows (start, clip) of at most maxlen s, loudest first."""
    m = mono(x)
    evs = [(a, b) for a, b in onsets(m, thresh_db=thresh_db, min_gap=min_gap) if b - a >= min_len]
    scored = []
    for a, b in evs:
        s = max(0.0, a - 0.02)
        clip = m[int(s * SR): int((s + maxlen) * SR)]
        scored.append((rms_db(m[int(a * SR):int(min(b, a + maxlen) * SR)]), s, clip))
    scored.sort(key=lambda t: -t[0])
    out, used = [], []
    for _, s, clip in scored:
        if any(abs(s - u) < maxlen for u in used):
            continue
        used.append(s)
        out.append((s, clip))
        if len(out) == k:
            break
    return out


def windows(x: np.ndarray, length: float, k: int, active_db: float = -12) -> list[tuple[float, np.ndarray]]:
    """k evenly spread windows of `length` s from the part of x within active_db of its loudest second."""
    m = mono(x)
    sec = [rms_db(m[i:i + SR]) for i in range(0, len(m) - SR, SR // 2)]
    top = max(sec)
    act = [i * 0.5 for i, v in enumerate(sec) if v > top + active_db]
    act = [a for a in act if a + length <= len(m) / SR]
    if not act:
        return []
    picks = np.unique(np.linspace(0, len(act) - 1, k).astype(int))
    return [(act[i], m[int(act[i] * SR): int((act[i] + length) * SR)]) for i in picks]


# ---------------- registry ----------------
class Out:
    def __init__(self):
        self.items = read_json(CAND / "candidates.json", {})

    def add(self, cue: str, cid: str, x: np.ndarray, source: str, components: list[dict], **extra):
        p = CAND / cue / f"{cid}.wav"
        write_wav(p, x)
        self.items[f"{cue}/{cid}"] = {"cue": cue, "id": cid, "kind": "ambience" if cue in AMBIENCE else "sfx",
                                      "wav": str(p.relative_to(CACHE)), "source": source,
                                      "licence": licence_of(components), "components": components, **extra}

    def save(self):
        (CAND / "candidates.json").write_text(json.dumps(self.items, indent=1, ensure_ascii=False))


# ---------------- SFX candidates ----------------
def sfx_candidates(cue: str, out: Out) -> None:
    maxlen = SFX[cue][1]
    # 1) Stable Audio Open output, if present. No generator ships in this repo, so this branch only
    #    consumes .cache/sao/ files someone produced outside it.
    for f in sorted((CACHE / "sao" / cue).glob("*.wav")) if (CACHE / "sao" / cue).exists() else []:
        meta = read_json(f.with_suffix(".json"), {})
        out.add(cue, f"sao-{f.stem}", trim(decode(f))[: int(maxlen * SR)], meta.get("source", "stable-audio-open"),
                [{"source": meta.get("source", ""), "licence": "Stability AI Community License",
                  "url": "https://stability.ai/license"}])
    # 2) procedural
    if cue in P.ONE_SHOTS:
        for seed in range(1, 6):
            x = P.ONE_SHOTS[cue](seed)
            out.add(cue, f"proc-s{seed}", x[: int(maxlen * SR)],
                    f"procedural tools/sound/procedural.py:{P.ONE_SHOTS[cue].__name__} seed={seed}", [ORIGINAL])
    # 3) CC0 / PD recordings
    rec: list[tuple[str, np.ndarray, dict]] = []
    if cue == "thud":
        for f in ["impactSoft_heavy_000.ogg", "impactSoft_heavy_001.ogg", "impactPunch_heavy_000.ogg"]:
            rec.append((f"kenney-{f[:-4]}", kenney("impact-sounds", f), comp_kenney("impact-sounds", f)))
    elif cue == "tick":
        for f in ["tick_001.ogg", "tick_002.ogg", "click_002.ogg"]:
            rec.append((f"kenney-{f[:-4]}", kenney("interface-sounds", f), comp_kenney("interface-sounds", f)))
    elif cue == "pop":
        for f in ["drop_002.ogg"]:
            rec.append((f"kenney-{f[:-4]}", kenney("interface-sounds", f), comp_kenney("interface-sounds", f)))
    elif cue == "ding":
        for f in ["glass_001.ogg"]:
            rec.append((f"kenney-{f[:-4]}", kenney("interface-sounds", f), comp_kenney("interface-sounds", f)))
        for s, c in events(raw("bell_15cm"), 1.5, 2, thresh_db=-20, min_gap=1.0):
            rec.append((f"bell_15cm@{s:.2f}", c, comp_commons("bell_15cm")))
    elif cue == "chime":
        for f in ["impactBell_heavy_000.ogg", "impactBell_heavy_001.ogg"]:
            rec.append((f"kenney-{f[:-4]}", kenney("impact-sounds", f), comp_kenney("impact-sounds", f)))
    for cid, clip, comp in rec:
        clip = mono(clip)[: int(maxlen * SR)]
        out.add(cue, cid.replace(" ", "_"), fade(clip, 0.003, min(0.08, len(clip) / SR / 5)),
                f"{comp['url']}" + (f" (segment @{cid.split('@')[1]}s)" if "@" in cid else ""), [comp])


# ---------------- ambience composites ----------------
def _finish_bed(layers: list[np.ndarray]) -> np.ndarray:
    """Sum equal-length stereo layers of (L+X) samples and make a seamless L-sample loop."""
    mix = sum(stereo(lay) for lay in layers)
    return loop_crossfade(mix, AMBIENCE_SEC, AMBIENCE_XFADE)


def _scatter(buf, clips, rng, n_range, g_range, pan=0.8, min_space=2.0):
    if not clips:
        raise ValueError("no clips to scatter")
    n = rng.integers(*n_range)
    times = np.sort(rng.uniform(0, AMBIENCE_SEC, n))
    for i, t in enumerate(times):
        if i and t - times[i - 1] < min_space:
            continue
        # g_range = target PEAK level in dBFS for the event (transients are levelled by peak, not RMS)
        place(buf, norm_peak(mono(clips[rng.integers(len(clips))]), rng.uniform(*g_range)), t, 0.0, rng.uniform(-pan, pan))


def amb(cue: str, seed: int) -> tuple[np.ndarray, list[dict], str]:
    """Build one ambience candidate: a composite of procedural layers (and pack recordings)."""
    rng = np.random.default_rng(seed)
    N = int((AMBIENCE_SEC + AMBIENCE_XFADE) * SR)
    D = N / SR
    comps: list[dict] = [ORIGINAL]
    desc = []

    if cue == "kitchen":
        fire = level(P.fire(seed, D), -30)
        room = level(P.room_tone(seed, D, 350), -40)
        buf = _finish_bed([fire, room])
        clangs = [level(P.pot_clang(seed * 10 + i), -34) for i in range(3)]
        _scatter(buf, clangs, rng, (2, 4), (-24, -18), pan=0.5, min_space=4)
        desc += ["procedural fire", "procedural room tone", "sparse procedural vessel clangs"]
    elif cue == "room":
        tone = level(P.room_tone(seed, D, 400), -36)
        air = level(lowpass(P.wind(seed, D, 0.15), 900), -44)
        buf = _finish_bed([tone, air])
        desc += ["procedural room tone", "filtered procedural air"]
    elif cue == "outdoor":
        wind = level(P.wind(seed, D, 0.9), -29)
        leaves = level(lowpass(P.rustle(seed, D, 0.35), 8000), -36)
        insects = level(highpass(P.crickets(seed, D, 3), 3000), -42)
        buf = _finish_bed([wind, leaves, insects])
        desc += ["procedural wind + leaf rustle", "light procedural insects"]
    elif cue == "night":
        insects = level(P.crickets(seed, D, 6), -30)
        air = level(P.wind(seed, D, 0.2), -42)
        buf = _finish_bed([insects, air])
        bells = [distance(P.distant_bell(seed * 10 + i), 0.8, seed=seed) for i in range(2)]
        _scatter(buf, bells, rng, (1, 2), (-24, -18), pan=0.4, min_space=9)
        desc += ["procedural crickets", "distant procedural bell"]
    else:
        raise KeyError(cue)
    # de-duplicate components
    seen, uniq = set(), []
    for c in comps:
        k = c.get("url", "") + c.get("source", "")
        if k not in seen:
            seen.add(k)
            uniq.append(c)
    return buf, uniq, ", ".join(dict.fromkeys(desc))


def amb_candidates(cue: str, out: Out, n: int = 5) -> None:
    for seed in range(1, n + 1):
        x, comps, desc = amb(cue, seed)
        out.add(cue, f"comp-s{seed}", x, f"composite tools/sound/make_candidates.py:amb('{cue}', seed={seed}) [{desc}]",
                comps)


def main(argv: list[str]) -> None:
    cues = argv or [*AMBIENCE, *SFX]
    out = Out()
    for cue in cues:
        for k in [k for k in out.items if k.startswith(cue + "/")]:
            del out.items[k]
        for f in (CAND / cue).glob("*.wav") if (CAND / cue).exists() else []:
            f.unlink()
        (amb_candidates if cue in AMBIENCE else sfx_candidates)(cue, out)
        print(f"{cue}: {sum(1 for k in out.items if k.startswith(cue + '/'))} candidates")
        out.save()


if __name__ == "__main__":
    main(sys.argv[1:])
