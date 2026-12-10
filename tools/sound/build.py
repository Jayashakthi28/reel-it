"""Pick the best KEEP candidates per cue (CLAP rank + sanity pass + source diversity), master them, encode
AAC .m4a 48 kHz into <audio dir>/{ambience,sfx}/ and write <audio dir>/manifest.sfx.json.

The audio dir defaults to templates/remotion-project/public/audio (the bundled renderer).
Point it elsewhere with --out DIR or REEL_IT_AUDIO_DIR so a project renders from its own copy.

Mastering:
- ambience: stereo, 25 Hz HPF, seamless loop already built in make_candidates, circular peak limiter to -1.5 dBTP,
  integrated loudness -23 LUFS (measured again after AAC decode), 128 kb/s.
- sfx: tight RMS-based trim (-35 dB re loudest 10 ms frame), 2-3 ms fade-in, short fade-out, sample peak -3 dBFS
  (verified after AAC decode, gain corrected if the codec overshoots), mono 160 kb/s (stereo 192 kb/s for
  whoosh/chime/sparkle); lower bitrates made AAC peak overshoot erratic (+/-1.5 dB) on low thuds.

Usage: uv run build.py [--out DIR]
"""
from __future__ import annotations

import argparse
import json
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from scipy.ndimage import maximum_filter1d, uniform_filter1d

from cues import AMBIENCE, AMBIENCE_LUFS, CREATED, KEEP, SFX, SFX_PEAK_DB
from soundlib import (AUDIO_OUT, CACHE, CAND, SR, decode, encode_m4a, fade, highpass, loop_seam_db, loop_step_db,
                      lufs, mono, norm_lufs, peak_db, read_json, rms_db, sha256, stereo, true_peak_db, write_wav)

STEREO_SFX = {"whoosh", "chime", "sparkle"}
DIVERSITY_SLACK = 0.05
LIC = {"CC0": "CC0-1.0", "Public domain": "Public domain",
       "original (reel-it), procedural": "MIT (reel-it procedural synthesis)",
       "Stability AI Community License": "Stability AI Community License"}


def base(cid: str) -> str:
    return cid.split("@")[0]


def select(cue: str, cands: dict, ranking: dict) -> list[str]:
    rows = [(k, ranking[k]) for k in cands if cands[k]["cue"] == cue and k in ranking and ranking[k]["pass"]]
    rows.sort(key=lambda kr: -kr[1]["clap"])
    picked: list[str] = []
    # Prefer a different source file for the next variant unless it scores > DIVERSITY_SLACK below the best
    # same-source alternative (different, non-overlapping segment / seed).
    while rows and len(picked) < KEEP:
        rest = [(k, r) for k, r in rows if k not in picked]
        if not rest:
            break
        diverse = [(k, r) for k, r in rest if all(base(cands[p]["id"]) != base(cands[k]["id"]) for p in picked)]
        best = rest[0]
        pick = diverse[0] if diverse and diverse[0][1]["clap"] >= best[1]["clap"] - DIVERSITY_SLACK else best
        picked.append(pick[0])
    return picked


def tight_trim(x: np.ndarray, rel_db: float = -35.0, pre: float = 0.005, post: float = 0.03) -> np.ndarray:
    m = mono(x)
    hop = int(0.01 * SR)
    n = max(1, len(m) // hop)
    fr = np.array([rms_db(m[i * hop:(i + 1) * hop]) for i in range(n)])
    on = np.where(fr > fr.max() + rel_db)[0]
    a = max(0, on[0] * hop - int(pre * SR))
    b = min(len(m), (on[-1] + 1) * hop + int(post * SR))
    return x[a:b]


def circular_limiter(x: np.ndarray, ceiling_db: float = -1.5, look: float = 0.003, release: float = 0.08) -> np.ndarray:
    """Peak limiter computed on [x, x, x] so the gain curve is continuous across the loop point."""
    thr = 10 ** (ceiling_db / 20)
    tiled = np.concatenate([x, x, x])
    env = maximum_filter1d(np.abs(mono(tiled) if tiled.ndim == 1 else np.abs(tiled).max(axis=1)), int(look * SR) * 2 + 1)
    g = np.minimum(1.0, thr / np.maximum(env, 1e-9))
    g = maximum_filter1d(-g, int(release * SR)) * -1          # hold the minimum for the release time
    g = uniform_filter1d(g, int(look * SR) * 2 + 1)          # smooth
    g = g[len(x):2 * len(x)]
    return x * (g[:, None] if x.ndim == 2 else g)


def decode_m4a(p: Path) -> np.ndarray:
    with tempfile.TemporaryDirectory() as d:
        w = Path(d) / "x.wav"
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-y", "-i", str(p), "-c:a", "pcm_f32le", str(w)],
                       check=True)
        import soundfile as sf
        y, _ = sf.read(w, dtype="float32")
    return y


def master_ambience(x: np.ndarray, out: Path) -> dict:
    x = highpass(stereo(x), 25)
    for _ in range(3):
        x = norm_lufs(x, AMBIENCE_LUFS)
        if true_peak_db(x) <= -1.0:
            break
        x = circular_limiter(x, -1.5)
    with tempfile.TemporaryDirectory() as d:
        w = Path(d) / "a.wav"
        for _ in range(3):
            write_wav(w, x)
            encode_m4a(w, out, "128k")
            y = decode_m4a(out)
            err = AMBIENCE_LUFS - lufs(y)
            if abs(err) <= 0.2:
                break
            x = x * 10 ** (err / 20)
    return {"durationSec": round(len(y) / SR, 3), "lufs": round(lufs(y), 1), "truePeakDb": round(true_peak_db(y), 1),
            "loopSeamDb": round(loop_seam_db(y), 2), "loopStepDb": round(loop_step_db(y), 1),
            "samples": len(y), "sourceSamples": len(x)}


def master_sfx(x: np.ndarray, cue: str, out: Path) -> dict:
    x = x if cue in STEREO_SFX else mono(x)
    x = highpass(x, 25)
    x = tight_trim(x)[: int(SFX[cue][1] * SR)]
    dur = len(x) / SR
    x = fade(x, 0.002 if cue in ("tick", "pop") else 0.003, min(0.06, max(0.008, dur * 0.2)))
    x = x * 10 ** ((SFX_PEAK_DB - 0.2 - peak_db(x)) / 20)
    with tempfile.TemporaryDirectory() as d:
        w = Path(d) / "s.wav"
        for _ in range(4):
            write_wav(w, x)
            encode_m4a(w, out, "192k" if x.ndim == 2 else "160k")  # <=128k makes AAC peaks erratic on thuds
            y = decode_m4a(out)
            pk = peak_db(y)
            if SFX_PEAK_DB - 0.5 <= pk <= SFX_PEAK_DB:
                break
            x = x * 10 ** ((SFX_PEAK_DB - 0.15 - pk) / 20)
    return {"durationSec": round(len(y) / SR, 3), "peakDb": round(pk, 2), "lufs": round(lufs(y), 1)
            if len(y) > 0.4 * SR else None}


def main(argv: list[str] | None = None) -> None:
    ap = argparse.ArgumentParser(description="Master + encode the sound library and write manifest.sfx.json.")
    ap.add_argument("--out", type=Path, default=AUDIO_OUT,
                    help="audio dir to write into (default: %(default)s; also REEL_IT_AUDIO_DIR)")
    args = ap.parse_args(argv)
    audio_out, manifest = args.out.resolve(), args.out.resolve() / "manifest.sfx.json"
    cands = read_json(CAND / "candidates.json", {})
    ranking = read_json(CAND / "ranking.json", {})
    items, report = [], []
    keep_files = set()
    for cue in [*AMBIENCE, *SFX]:
        picks = select(cue, cands, ranking)
        if not picks:
            print(f"!! {cue}: no passing candidate")
            report.append({"cue": cue, "error": "no passing candidate"})
            continue
        for variant, key in enumerate(picks):
            c, r = cands[key], ranking[key]
            amb = c["kind"] == "ambience"
            rel = f"{'ambience' if amb else 'sfx'}/{cue}-{variant}.m4a"
            out = audio_out / rel
            x = decode(CACHE / c["wav"])
            m = master_ambience(x, out) if amb else master_sfx(x, cue, out)
            keep_files.add(out)
            lic = " + ".join(dict.fromkeys(LIC.get(p.strip(), p.strip()) for p in c["licence"].split("+")))
            item = {"cue": cue, "kind": c["kind"], "variant": variant, "file": rel, "durationSec": m["durationSec"],
                    "loop": amb}
            item.update({"lufs": m["lufs"]} if amb else {"peakDb": m["peakDb"]})
            item.update({"source": c["source"], "licence": lic, "clapScore": r["clap"], "sha256": sha256(out),
                         "created": CREATED, "candidate": key,
                         "components": [{k: v for k, v in comp.items() if k != "sha256"} for comp in c["components"]]})
            items.append(item)
            report.append({"cue": cue, "variant": variant, "candidate": key, **m, "clap": r["clap"]})
            extra = f"seam {m['loopSeamDb']} dB step {m['loopStepDb']} dB TP {m['truePeakDb']}" if amb else ""
            print(f"{rel:<34} {m['durationSec']:>6.2f}s clap={r['clap']:.3f} "
                  f"{'LUFS ' + str(m['lufs']) if amb else 'peak ' + str(m['peakDb'])} {extra}  <- {key}")
    # remove stale outputs in our directories only
    for sub in ("ambience", "sfx"):
        for f in (audio_out / sub).glob("*.m4a"):
            if f not in keep_files:
                f.unlink()
    manifest.parent.mkdir(parents=True, exist_ok=True)
    manifest.write_text(json.dumps({"version": 1, "items": items}, indent=1, ensure_ascii=False) + "\n")
    (CAND / "build_report.json").write_text(json.dumps(report, indent=1))
    total = sum(f.stat().st_size for f in keep_files)
    print(f"wrote {manifest} ({len(items)} items), library size {total / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
