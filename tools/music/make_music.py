"""Music stage CLI: generate candidates -> score/rank -> finalize (loop-cut, EQ, -18 LUFS, AAC) -> manifest.

    uv run make_music.py generate [--cues bed-playful,sting-hook]   # ACE-Step worker in its own pinned env
    uv run make_music.py score                                     # CLAP + QA gates -> work/scores.json
    uv run make_music.py finalize                                  # best N per cue -> <audio dir>/music/
    uv run make_music.py all

Paths are relative to the repo root. Work files: tools/music/work/ (gitignored);
review material: renders/sound-review/music/ (gitignored).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import yaml

import musiclib as ml

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
CACHE = HERE / ".cache"
ACE_DIR = CACHE / "ACE-Step-1.5"
WORK = HERE / "work"
RAW = WORK / "raw"
# Renderer audio dir: --audio-dir, else REEL_IT_AUDIO_DIR, else the bundled renderer.
DEFAULT_AUDIO_DIR = ROOT / "templates" / "remotion-project" / "public" / "audio"
AUDIO_DIR = Path(os.environ.get("REEL_IT_AUDIO_DIR", DEFAULT_AUDIO_DIR))
OUT_DIR = AUDIO_DIR / "music"
MANIFEST = AUDIO_DIR / "manifest.music.json"
REVIEW = Path(os.environ.get("REEL_IT_REVIEW_DIR", ROOT / "renders" / "sound-review")) / "music"


def set_dirs(audio_dir: Path | None = None) -> None:
    """Re-resolve the output paths (called from main once --audio-dir is known)."""
    global AUDIO_DIR, OUT_DIR, MANIFEST
    if audio_dir is not None:
        AUDIO_DIR = Path(audio_dir).resolve()
    OUT_DIR = AUDIO_DIR / "music"
    MANIFEST = AUDIO_DIR / "manifest.music.json"
CREATED = "2026-12-05"
LICENCE = ("Generated locally with ACE-Step 1.5 (code MIT, weights MIT, outputs usable commercially; "
           "model card states no attribution required).")

TELEMETRY_OFF = {"HF_HUB_DISABLE_TELEMETRY": "1", "GRADIO_ANALYTICS_ENABLED": "False", "DO_NOT_TRACK": "1"}


def load_cfg():
    return yaml.safe_load((HERE / "cues.yaml").read_text())


def ace_commit() -> str:
    return subprocess.check_output(["git", "-C", str(ACE_DIR), "rev-parse", "HEAD"], text=True).strip()


# ------------------------------------------------------------------ generate
def generate(cfg, only: list[str] | None):
    eng, beds = cfg["engine"], cfg["beds"]
    jobs = []
    for cue, c in cfg["cues"].items():
        if only and cue not in only:
            continue
        jobs.append({
            "id": cue, "caption": " ".join(c["caption"].split()), "lyrics": c["lyrics"],
            "bpm": c["bpm"], "keyscale": c["keyscale"], "timesignature": c["timesignature"],
            "duration": c.get("gen_sec", beds["gen_sec"]), "seeds": c["seeds"],
            "dit": eng["dit_params"],
        })
    spec = {"out_dir": str(RAW), "dit": eng["dit"], "lm": eng["lm"], "lm_backend": eng["lm_backend"], "jobs": jobs}
    WORK.mkdir(parents=True, exist_ok=True)
    jp = WORK / "jobs.json"
    jp.write_text(json.dumps(spec, indent=1))
    env = {**os.environ, **TELEMETRY_OFF, "ACESTEP_CHECKPOINTS_DIR": str(CACHE / "checkpoints")}
    env.pop("VIRTUAL_ENV", None)
    cmd = ["uv", "run", "--frozen", "--project", str(ACE_DIR), "python", str(HERE / "engines/acestep/worker.py"), str(jp)]
    print("+", " ".join(cmd), flush=True)
    subprocess.run(cmd, check=True, env=env, cwd=str(WORK))


# ------------------------------------------------------------------ score
def process_candidate(cfg, cue, c, x):
    """Return (processed audio before loudness norm, info dict)."""
    if c["kind"] == "bed":
        cut = ml.find_loop(x, c["bpm"], cfg["beds"]["loop_sec"])
        cut.xfade = int(cut.xfade * cfg["beds"]["crossfade_beats"])
        y = ml.render_loop(x, cut)
        info = {"loop_start_sec": round(cut.start / ml.SR, 3), "loop_end_sec": round(cut.end / ml.SR, 3),
                "detected_bpm": round(cut.tempo, 1), "seam_feature_sim": round(cut.seam_sim, 3)}
        y = ml.speech_dip(y, cfg["output"]["speech_band_dip_db"])
        info.update(ml.seam_score(y))
    else:
        lo, hi = c["target_sec"]
        y, info = ml.pick_sting(x, c["pick"], lo, hi)
    return y, info


def score(cfg):
    clap = ml.Clap()
    vocal_t = clap.text(ml.VOCAL_PROMPTS)
    rows = []
    for cue, c in cfg["cues"].items():
        t_emb = clap.text([" ".join(c["clap_text"].split())])[0]
        for wav in sorted(RAW.glob(f"{cue}__s*.wav")):
            x, sr = sf.read(wav, always_2d=True)
            assert sr == ml.SR, (wav, sr)
            meta = json.loads(wav.with_suffix(".json").read_text())
            y, info = process_candidate(cfg, cue, c, x)
            a_full = clap.audio(x)
            a_cut = clap.audio(y)
            st = ml.short_term_lufs(y) if c["kind"] == "bed" else np.array([0.0])
            st = st[st > -60]
            r = {
                "cue": cue, "kind": c["kind"], "seed": meta["seed"], "raw": wav.name,
                "raw_sec": round(len(x) / sr, 2), "out_sec": round(len(y) / sr, 3),
                "clap": round(clap.score(a_cut, t_emb), 4),
                "clap_full": round(clap.score(a_full, t_emb), 4),
                "vocal_prob": round(max(clap.vocal_prob(a_full, vocal_t), clap.vocal_prob(a_cut, vocal_t)), 3),
                "raw_clipped_samples": ml.clip_count(x),
                "raw_lufs": round(ml.lufs(x), 1),
                "lufs_st_std": round(float(st.std()), 2) if len(st) > 1 else 0.0,
                "lufs_st_range": round(float(st.max() - st.min()), 1) if len(st) > 1 else 0.0,
                "speech_band_ratio": round(ml.speech_band_ratio(y), 3),
                "centroid_hz": round(ml.spectral_centroid_hz(y)),
                "onsets_per_sec": round(ml.onset_density(y), 2),
                **info,
            }
            r["gates"] = gates(r, c)
            r["rank_score"] = rank_score(r)
            rows.append(r)
            print(f"{cue:12s} s{r['seed']:<4} clap={r['clap']:.3f} vocal={r['vocal_prob']:.2f} "
                  f"sb={r['speech_band_ratio']:.2f} st_std={r['lufs_st_std']} seam={r.get('seam_flux_pct')} "
                  f"gates={'OK' if not r['gates'] else ','.join(r['gates'])}", flush=True)
    WORK.mkdir(exist_ok=True)
    (WORK / "scores.json").write_text(json.dumps(rows, indent=1))
    return rows


def gates(r, c) -> list[str]:
    fails = []
    if r["vocal_prob"] > 0.5:
        fails.append("vocals?")
    if r["raw_clipped_samples"] > 50:
        fails.append("clipping")
    if c["kind"] == "bed":
        if r["lufs_st_std"] > 3.0 or r["lufs_st_range"] > 12:
            fails.append("unsteady-loudness")
        if r.get("seam_flux_pct", 0) > 0.985:
            fails.append("audible-seam")
        if r["speech_band_ratio"] > 0.35:
            fails.append("speech-band-heavy")
    else:
        lo, hi = c["target_sec"]
        if not (lo - 0.05 <= r["out_sec"] <= hi + 0.05):
            fails.append("length")
    return fails


def rank_score(r) -> float:
    s = r["clap"] - 0.25 * r["vocal_prob"]
    if r["kind"] == "bed":
        s += 0.05 * r.get("seam_feature_sim", 0) - 0.05 * max(0, r.get("seam_flux_pct", 0) - 0.9) * 10
        s -= 0.01 * max(0, r["lufs_st_std"] - 1.5) + 0.2 * max(0, r["speech_band_ratio"] - 0.25)
    else:
        s += 0.002 * min(r.get("punch_db", 0), 20)
    return round(s - (1.0 if r["gates"] else 0), 4)


# ------------------------------------------------------------------ finalize
def encode_m4a(y: np.ndarray, dst: Path, bitrate: str):
    tmp = WORK / "enc_tmp.wav"
    sf.write(tmp, y.astype(np.float32), ml.SR, subtype="FLOAT")
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(tmp), "-c:a", "aac", "-b:a", bitrate, "-ar", "48000",
                    "-ac", "2", "-movflags", "+faststart", "-map_metadata", "-1", "-fflags", "+bitexact",
                    "-flags:a", "+bitexact", str(dst)], check=True)
    tmp.unlink()


def decode(path: Path) -> np.ndarray:
    out = subprocess.run(["ffmpeg", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "2", "-ar", "48000", "-"],
                         check=True, capture_output=True).stdout
    return np.frombuffer(out, dtype=np.float32).reshape(-1, 2)


def spectrogram_png(y: np.ndarray, title: str, dst: Path):
    import librosa.display
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    m = ml.mono(y).astype(np.float32)
    S = librosa.power_to_db(librosa.feature.melspectrogram(y=m, sr=ml.SR, n_mels=128, fmax=16000), ref=np.max)
    fig, ax = plt.subplots(figsize=(12, 4))
    librosa.display.specshow(S, sr=ml.SR, x_axis="time", y_axis="mel", fmax=16000, ax=ax, cmap="magma")
    ax.axhspan(1000, 4000, color="cyan", alpha=0.08)
    ax.axhline(1000, color="cyan", lw=0.6, ls="--"); ax.axhline(4000, color="cyan", lw=0.6, ls="--")
    ax.set_title(title + "   (dashed = 1-4 kHz speech band)")
    fig.tight_layout(); fig.savefig(dst, dpi=90); plt.close(fig)


def finalize(cfg, rows=None):
    rows = rows or json.loads((WORK / "scores.json").read_text())
    o = cfg["output"]
    commit = ace_commit()
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    REVIEW.mkdir(parents=True, exist_ok=True)
    for f in OUT_DIR.glob("*.m4a"):
        f.unlink()
    items, review = [], []
    for cue, c in cfg["cues"].items():
        cand = sorted([r for r in rows if r["cue"] == cue], key=lambda r: -r["rank_score"])
        passing = [r for r in cand if not r["gates"]]
        keep = passing[:o["keep_per_cue"]] or cand[:1]  # always ship something; flagged in the doc if it failed
        for vi, r in enumerate(keep):
            x, _ = sf.read(RAW / r["raw"], always_2d=True)
            y, _ = process_candidate(cfg, cue, c, x)
            y, tp_pre = ml.normalize(y, o["lufs"], o["true_peak_db"])
            dst = OUT_DIR / f"{cue}-{vi}.m4a"
            encode_m4a(y, dst, o["aac_bitrate"])
            dec = decode(dst)
            meta = json.loads((RAW / r["raw"]).with_suffix(".json").read_text())
            p = meta["params"]
            src = (f"ace-step-1.5@{commit[:12]} dit={cfg['engine']['dit']} lm={cfg['engine']['lm']} "
                   f"prompt='{p['caption']}' lyrics='{p['lyrics'].splitlines()[0]}' bpm={p['bpm']} "
                   f"key='{p['keyscale']}' seed={r['seed']}")
            item = {
                "cue": cue, "kind": "music", "variant": vi, "file": f"music/{dst.name}",
                "durationSec": round(len(y) / ml.SR, 3), "loop": c["kind"] == "bed",
                "lufs": round(ml.lufs(dec[:len(y)]), 1),
                **({"bpm": round(r["detected_bpm"], 1)} if c["kind"] == "bed" else {}),
                "source": src, "licence": LICENCE, "clapScore": r["clap"],
                "sha256": hashlib.sha256(dst.read_bytes()).hexdigest(), "created": CREATED,
            }
            items.append(item)
            # review material
            stem = f"{cue}-{vi}"
            spectrogram_png(y, f"{stem}  seed={r['seed']}  clap={r['clap']:.3f}", REVIEW / f"{stem}.png")
            if c["kind"] == "bed":  # seam check: last 6 s + first 6 s of the loop, back to back
                seam = np.concatenate([y[-6 * ml.SR:], y[:6 * ml.SR]])
                encode_m4a(seam, REVIEW / f"{stem}.seam-check.m4a", "160k")
            review.append({**r, "variant": vi, "file": item["file"], "final_lufs": item["lufs"],
                           "true_peak_before_limit_db": round(tp_pre, 1)})
            print(f"kept {dst.name}: {item['durationSec']}s lufs={item['lufs']} clap={r['clap']}", flush=True)
    total = sum(f.stat().st_size for f in OUT_DIR.glob("*.m4a"))
    assert total < o["max_total_mb"] * 1e6, f"music library {total/1e6:.1f} MB > {o['max_total_mb']} MB"
    MANIFEST.write_text(json.dumps({"version": 1, "items": items}, ensure_ascii=False, indent=1) + "\n")
    (REVIEW / "kept.json").write_text(json.dumps(review, indent=1))
    write_score_table(rows, REVIEW / "scores.md")
    print(f"manifest: {len(items)} items, {total/1e6:.2f} MB -> {MANIFEST}")


def write_score_table(rows, dst: Path):
    cols = ["cue", "seed", "rank_score", "clap", "vocal_prob", "speech_band_ratio", "lufs_st_std", "seam_flux_pct",
            "seam_feature_sim", "detected_bpm", "onsets_per_sec", "punch_db", "out_sec", "gates"]
    lines = ["| " + " | ".join(cols) + " |", "|" + "---|" * len(cols)]
    for r in sorted(rows, key=lambda r: (r["cue"], -r["rank_score"])):
        lines.append("| " + " | ".join(str(r.get(k, "")) if k != "gates" else (",".join(r["gates"]) or "ok")
                                       for k in cols) + " |")
    dst.write_text("\n".join(lines) + "\n")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["generate", "score", "finalize", "all"])
    ap.add_argument("--cues", help="comma-separated subset for generate")
    ap.add_argument("--audio-dir", type=Path, default=None,
                    help="renderer audio dir to write into (default: templates/remotion-project/public/audio, "
                         "or REEL_IT_AUDIO_DIR)")
    a = ap.parse_args()
    set_dirs(a.audio_dir)
    cfg = load_cfg()
    only = a.cues.split(",") if a.cues else None
    if a.cmd in ("generate", "all"):
        generate(cfg, only)
    rows = None
    if a.cmd in ("score", "all"):
        rows = score(cfg)
    if a.cmd in ("finalize", "all"):
        finalize(cfg, rows)


if __name__ == "__main__":
    sys.exit(main())
