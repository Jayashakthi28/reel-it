# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = [
#   "speechbrain==1.0.3",
#   "huggingface_hub<0.26",   # speechbrain 1.0.3 still passes use_auth_token
#   "torch==2.7.1",
#   "torchaudio==2.7.1",      # speechbrain calls torchaudio.list_audio_backends (removed in 2.9)
#   "librosa>=0.10.2",
#   "numpy",
# ]
# ///
"""Speaker-identity consistency check (dev tool, not part of synth.py).

Groups WAVs by a key and reports cosine similarity of ECAPA speaker embeddings
(speechbrain/spkrec-ecapa-voxceleb, Apache-2.0): within each group (is the character's voice
stable across lines?) and between group centroids (do two configs sound like the same person?).

    uv run --script speaker_check.py ../../renders/voice-work/<reel>/takes --glob '*.wav' --key 1
    uv run --script speaker_check.py ../my-project/public/reels/<id> --glob 's*.wav' --key 0

--key N groups by the N-th '__'-separated field of the file stem (default 1 = speaker config).
Rule of thumb from the 2026-12-05 bake-off: same speaker >= ~0.75, different speaker <= ~0.6.

Reference mode (used by synth.py take selection when a character has `reference:` in voices.yaml):
    uv run --script speaker_check.py --ref ref.wav --json out.json --files a.wav b.wav ...
writes {"<file path>": cosine similarity to the reference, ...}.
"""

import argparse
import itertools
import json
from pathlib import Path

import librosa
import numpy as np
import torch
from speechbrain.inference.speaker import EncoderClassifier


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("dir", type=Path, nargs="?")
    ap.add_argument("--glob", default="*.wav")
    ap.add_argument("--key", type=int, default=1)
    ap.add_argument("--ref", type=Path, help="reference wav (reference mode)")
    ap.add_argument("--files", type=Path, nargs="*", default=[], help="wavs to score against --ref")
    ap.add_argument("--json", type=Path, help="write reference-mode scores here")
    a = ap.parse_args()
    enc = EncoderClassifier.from_hparams(source="speechbrain/spkrec-ecapa-voxceleb",
                                         savedir=str(Path.home() / ".cache" / "speechbrain-ecapa"),
                                         run_opts={"device": "cpu"})

    def embed(f: Path) -> np.ndarray:
        y, _ = librosa.load(str(f), sr=16000)
        e = enc.encode_batch(torch.tensor(y)[None]).squeeze().numpy()
        return e / np.linalg.norm(e)

    if a.ref:
        r = embed(a.ref)
        scores = {str(f): round(float(embed(f) @ r), 4) for f in a.files}
        if a.json:
            a.json.write_text(json.dumps(scores, indent=1))
        for f, v in scores.items():
            print(f"  {v:.3f}  {f}")
        return
    if a.dir is None:
        ap.error("give a directory, or --ref with --files")
    emb, groups = {}, {}
    for f in sorted(a.dir.glob(a.glob)):
        emb[f.stem] = embed(f)
        parts = f.stem.split("__")
        groups.setdefault(parts[a.key] if len(parts) > a.key else f.stem, []).append(f.stem)
    print("within-group mean cosine:")
    for g, ks in groups.items():
        sims = [emb[x] @ emb[y] for x, y in itertools.combinations(ks, 2)]
        print(f"  {g:24s} n={len(ks)} {np.mean(sims) if sims else float('nan'):.3f}")
    cent = {g: np.mean([emb[k] for k in ks], 0) for g, ks in groups.items()}
    cent = {g: c / np.linalg.norm(c) for g, c in cent.items()}
    print("between-group centroid cosine:")
    for x, y in itertools.combinations(sorted(cent), 2):
        print(f"  {x:24s} vs {y:24s} {cent[x] @ cent[y]:.3f}")


if __name__ == "__main__":
    main()
