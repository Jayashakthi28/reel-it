# /// script
# requires-python = ">=3.12,<3.13"
# dependencies = [
#   "speechbrain==1.0.3",
#   "huggingface_hub<0.26",
#   "torch==2.7.1",
#   "torchaudio==2.7.1",
#   "librosa>=0.10.2",
#   "numpy",
# ]
# ///
"""Who is speaking when? (dev tool for multi-speaker TTS QA; same ECAPA model as tools/tts/speaker_check.py)

Slides a window over a dialogue WAV, embeds each window with ECAPA and labels it with the closest
reference voice. Use it to catch speaker swaps / voice drift in Gemini dialogue output, which returns
no per-turn metadata.

    uv run --script speaker_timeline.py dialogue.wav --ref speaker_a=a.wav --ref speaker_b=b.wav [--seg segs.json]

With --seg (a JSON list of {scene_id,start,end} and an "expect" map scene_id->speaker), it also prints
per-segment similarity to each reference and whether the expected speaker wins.
"""

import argparse
import json
from pathlib import Path

import librosa
import numpy as np
import torch
from speechbrain.inference.speaker import EncoderClassifier


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("wav", type=Path)
    ap.add_argument("--ref", action="append", required=True, help="name=path.wav (repeatable)")
    ap.add_argument("--win", type=float, default=1.5)
    ap.add_argument("--hop", type=float, default=0.5)
    ap.add_argument("--seg", type=Path, help='{"segments":[{scene_id,start,end}], "expect":{scene_id: name}}')
    a = ap.parse_args()
    enc = EncoderClassifier.from_hparams(source="speechbrain/spkrec-ecapa-voxceleb",
                                         savedir=str(Path.home() / ".cache" / "speechbrain-ecapa"),
                                         run_opts={"device": "cpu"})

    def emb(y):
        e = enc.encode_batch(torch.tensor(y, dtype=torch.float32)[None]).squeeze().numpy()
        return e / np.linalg.norm(e)

    refs = {}
    for r in a.ref:
        name, path = r.split("=", 1)
        refs[name] = emb(librosa.load(path, sr=16000)[0])
    names = list(refs)
    y, sr = librosa.load(str(a.wav), sr=16000)
    rms = librosa.feature.rms(y=y, frame_length=400, hop_length=160)[0]
    thr = np.percentile(20 * np.log10(rms + 1e-9), 95) - 30
    line = []
    w, h = int(a.win * sr), int(a.hop * sr)
    for s in range(0, max(1, len(y) - w + 1), h):
        seg = y[s: s + w]
        fr = 20 * np.log10(rms[s // 160: (s + w) // 160] + 1e-9)
        if (fr > thr).mean() < 0.4:
            line.append(".")
            continue
        e = emb(seg)
        sims = [float(e @ refs[n]) for n in names]
        line.append(names[int(np.argmax(sims))][0].upper())
    print(f"timeline ({a.hop}s per char, '.'=silence; {', '.join(f'{n[0].upper()}={n}' for n in names)}):")
    for i in range(0, len(line), 20):
        print(f"  {i * a.hop:6.1f}s  {''.join(line[i:i + 20])}")
    if a.seg:
        spec = json.load(open(a.seg))
        ok = 0
        for sg in spec["segments"]:
            yy = y[int(sg["start"] * sr): int(sg["end"] * sr)]
            e = emb(yy)
            sims = {n: round(float(e @ refs[n]), 3) for n in names}
            best = max(sims, key=sims.get)
            exp = spec["expect"].get(sg["scene_id"])
            ok += best == exp
            print(f"  {sg['scene_id']:>4} {sg['start']:6.2f}-{sg['end']:6.2f} expect={exp:8s} got={best:8s} {sims}")
        print(f"  speaker attribution: {ok}/{len(spec['segments'])} segments match")


if __name__ == "__main__":
    main()
