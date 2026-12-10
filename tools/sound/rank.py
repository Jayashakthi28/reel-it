"""Score every candidate with CLAP (text-audio cosine vs the cue's prompts) + sanity checks.
Writes .cache/candidates/ranking.json. Run after make_candidates.py.

Sanity checks:
- source overs: a third-party clip decoding above +1 dBFS (clipped/glitched original)
- clipping: runs of >=3 consecutive samples pinned at the clip's own peak (flat tops), per second
- silence/dropouts (ambience): share of 100 ms frames more than 30 dB below the median frame
- contamination (zero-shot CLAP, 5 s windows): P(speech), P(music), P(traffic), P(dog) vs. the cue's own prompt;
  ambiences fail on speech/music/traffic/dog > 0.35 in any window, sfx fail on speech > 0.5.

Usage: HF_HUB_OFFLINE=1 uv run --group clap rank.py [cue ...]
"""
from __future__ import annotations

import json
import sys

import numpy as np

from clap import MUSIC, SPEECH, TRAFFIC, Clap
from cues import AMBIENCE, SFX
from soundlib import CACHE, CAND, SR, decode, mono, read_json, rms_db

DOG = ["a dog barking"]
CLEAN = ["birds chirping", "wind blowing", "insects buzzing", "farm animals", "nature ambience", "silence"]


def clip_runs_per_sec(x: np.ndarray) -> float:
    m = np.abs(mono(x))
    pk = m.max()
    if pk <= 0:
        return 0.0
    hot = m >= pk * (1 - 1e-6)
    # count runs of >= 3 identical-magnitude peak samples (true flat tops; a 50 Hz sine never does this)
    d = np.diff(np.concatenate([[0], hot.astype(int), [0]]))
    starts, ends = np.where(d == 1)[0], np.where(d == -1)[0]
    return float(np.sum((ends - starts) >= 3)) / (len(m) / SR)


def dropout_share(x: np.ndarray) -> float:
    m = mono(x)
    hop = SR // 10
    fr = np.array([rms_db(m[i:i + hop]) for i in range(0, len(m) - hop, hop)])
    return float(np.mean(fr < np.median(fr) - 30))


def contamination(c: Clap, x: np.ndarray, prompt: str, hop: float = 5.0) -> dict[str, float]:
    # "target" includes generic clean-nature labels so that birdsong does not get pushed into "music" by the softmax
    groups = {"target": [prompt, *CLEAN], "speech": SPEECH, "music": MUSIC, "traffic": TRAFFIC, "dog": DOG}
    labels = [l for g in groups.values() for l in g]
    E = c.audio_windows(mono(x), hop=hop)
    S = E @ c.text(labels).T * 100
    P = np.exp(S - S.max(1, keepdims=True))
    P /= P.sum(1, keepdims=True)
    out, i = {}, 0
    for g, ls in groups.items():
        out[g] = round(float(P[:, i:i + len(ls)].sum(1).max()), 3)
        i += len(ls)
    return out


def main(argv: list[str]) -> None:
    cands = read_json(CAND / "candidates.json", {})
    rank_p = CAND / "ranking.json"
    ranking = read_json(rank_p, {})
    cues = argv or sorted({v["cue"] for v in cands.values()})
    c = Clap()
    for cue in cues:
        prompts = AMBIENCE[cue] if cue in AMBIENCE else SFX[cue][0]
        for key, v in sorted(cands.items()):
            if v["cue"] != cue:
                continue
            x = decode(CACHE / v["wav"])
            amb = v["kind"] == "ambience"
            r = {"clap": round(c.score(x, prompts), 4), "clipRunsPerSec": round(clip_runs_per_sec(x), 2)}
            r["contamination"] = contamination(c, x, prompts[0])
            reasons = []
            if np.max(np.abs(x)) < 1e-4:
                reasons.append("silent")
            if not amb and not v["id"].startswith("proc-") and np.max(np.abs(x)) > 1.12:
                # decoded third-party source exceeds +1 dBFS: clipped/glitched original (e.g. USGS crow click)
                reasons.append(f"source overs {20 * np.log10(np.max(np.abs(x))):+.1f} dBFS")
            if r["clipRunsPerSec"] > 2:
                reasons.append(f"clipping ({r['clipRunsPerSec']}/s flat-top runs)")
            if amb:
                r["dropoutShare"] = round(dropout_share(x), 3)
                if r["dropoutShare"] > 0.05:
                    reasons.append(f"dropouts {r['dropoutShare']:.0%}")
                for g in ("speech", "music", "traffic", "dog"):
                    if r["contamination"][g] > 0.35:
                        reasons.append(f"{g} p={r['contamination'][g]}")
            elif r["contamination"]["speech"] > 0.5:
                reasons.append(f"speech p={r['contamination']['speech']}")
            r["pass"] = not reasons
            r["reasons"] = reasons
            ranking[key] = r
        rows = sorted(((k, r) for k, r in ranking.items() if k.startswith(cue + "/")), key=lambda kr: -kr[1]["clap"])
        print(f"== {cue}")
        for k, r in rows:
            print(f"   {r['clap']:.3f} {'PASS' if r['pass'] else 'FAIL'} {k:<40} {r['contamination']} {'; '.join(r['reasons'])}")
        rank_p.write_text(json.dumps(ranking, indent=1))


if __name__ == "__main__":
    main(sys.argv[1:])
