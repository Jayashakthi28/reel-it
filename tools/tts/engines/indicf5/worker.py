"""IndicF5 worker (reference-clip voice cloning, F5-TTS flow matching + Vocos vocoder).

Model: ai4bharat/IndicF5 (MIT, gated). We deliberately do NOT use trust_remote_code: the repo's
model.py (reviewed 2026-12-05) only wraps f5_tts.infer.utils_infer and torch.compile()s on CPU.
Instead we import the same f5_tts package (pinned git commit, see pyproject.toml) and load the
EMA weights from model.safetensors ourselves, on MPS when available.

Accent and voice come from the reference clip. Only use clips you have the right to clone
(bake-off: clips shipped in github.com/AI4Bharat/IndicF5/prompts; production: recordings you have the
right to clone, with the speaker's consent recorded outside git).

params: {"ref_audio": path, "ref_text": "...", "speed": 1.0, "nfe_step": 32, "cfg_strength": 2.0}
"""

from __future__ import annotations

import json
import sys
import time

import numpy as np
import soundfile as sf


def main() -> None:
    job = json.load(open(sys.argv[1]))
    mcfg = job.get("model", {})
    repo = mcfg.get("repo", "ai4bharat/IndicF5")

    import torch
    from huggingface_hub import hf_hub_download
    from safetensors.torch import load_file
    from f5_tts.infer.utils_infer import infer_process, load_model, load_vocoder, preprocess_ref_audio_text
    from f5_tts.model import DiT

    device = mcfg.get("device") or ("mps" if torch.backends.mps.is_available() else "cpu")
    t0 = time.time()
    vocab = hf_hub_download(repo, "checkpoints/vocab.txt")
    weights = hf_hub_download(repo, "model.safetensors")
    vocoder = load_vocoder(vocoder_name="vocos", device=device)
    model = load_model(DiT, dict(dim=1024, depth=22, heads=16, ff_mult=2, text_dim=512, conv_layers=4),
                       mel_spec_type="vocos", vocab_file=vocab, device=device)
    sd = load_file(weights)
    cleaned = {}
    for k, v in sd.items():
        if not k.startswith("ema_model."):
            continue  # vocoder weights etc.
        k = k[len("ema_model."):].replace("_orig_mod.", "")
        if k in ("initted", "step") or k.startswith("mel_spec."):
            continue
        cleaned[k] = v
    missing, unexpected = model.load_state_dict(cleaned, strict=False)
    missing = [m for m in missing if not m.startswith("mel_spec.")]
    if missing or unexpected:
        raise RuntimeError(f"weight mismatch: missing={missing[:5]} unexpected={unexpected[:5]}")
    model = model.to(device).eval()
    print(f"[indicf5] loaded on {device} in {time.time() - t0:.1f}s ({len(cleaned)} tensors)", file=sys.stderr)

    results = []
    for it in job["items"]:
        p = it["params"]
        torch.manual_seed(int(it.get("seed", 0)))
        t1 = time.time()
        try:
            ref_audio, ref_text = preprocess_ref_audio_text(p["ref_audio"], p["ref_text"], show_info=lambda *a: None)
            audio, sr, _ = infer_process(ref_audio, ref_text, it["text"], model, vocoder, mel_spec_type="vocos",
                                         speed=float(p.get("speed", 1.0)), nfe_step=int(p.get("nfe_step", 32)),
                                         cfg_strength=float(p.get("cfg_strength", 2.0)), device=device,
                                         show_info=lambda *a: None, progress=None)
            audio = np.asarray(audio, dtype=np.float32)
            g = time.time() - t1
            sf.write(it["out"], audio, sr)
            dur = audio.size / sr
            results.append({"id": it["id"], "ok": True, "gen_sec": g, "audio_sec": dur, "sr": sr})
            print(f"[indicf5] {it['id']}: {dur:.2f}s audio in {g:.2f}s (RTF {g / dur:.2f})", file=sys.stderr)
        except Exception as e:
            results.append({"id": it["id"], "ok": False, "error": repr(e)})
            print(f"[indicf5] {it['id']} FAILED: {e!r}", file=sys.stderr)
    json.dump(results, open(job["results"], "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
