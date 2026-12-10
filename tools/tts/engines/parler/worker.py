"""Indic Parler-TTS worker (+ MMS-TTS baseline).

- ai4bharat/indic-parler-tts (Apache-2.0, gated: accept terms on HF). Text prompt + free-text
  description that controls speaker, pitch, pace, expressivity. Output 44.1 kHz (DAC codec).
- facebook/mms-tts-* (CC-BY-NC-4.0) - NON-COMMERCIAL. Bake-off baseline only, never production.

No trust_remote_code. Same job protocol as engines/svara/worker.py.
params (parler): {"description": "..."}; params (mms): {"engine": "mms"}
model:           {"engine": "parler" | "mms", "device": "mps" | "cpu"}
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
    engine = mcfg.get("engine", "parler")

    import torch

    device = mcfg.get("device") or ("mps" if torch.backends.mps.is_available() else "cpu")
    t0 = time.time()
    if engine == "mms":
        from transformers import AutoTokenizer, VitsModel

        repo = mcfg.get("repo", "facebook/mms-tts-tam")
        model = VitsModel.from_pretrained(repo).to("cpu").eval()
        tok = AutoTokenizer.from_pretrained(repo)
        sr = model.config.sampling_rate
    else:
        from parler_tts import ParlerTTSForConditionalGeneration
        from transformers import AutoTokenizer

        repo = mcfg.get("repo", "ai4bharat/indic-parler-tts")
        model = ParlerTTSForConditionalGeneration.from_pretrained(repo, torch_dtype=torch.float32).to(device).eval()
        tok = AutoTokenizer.from_pretrained(repo)
        desc_tok = AutoTokenizer.from_pretrained(model.config.text_encoder._name_or_path)
        sr = model.config.sampling_rate
    print(f"[{engine}] loaded on {device} in {time.time() - t0:.1f}s", file=sys.stderr)

    results = []
    for it in job["items"]:
        p = it.get("params", {})
        torch.manual_seed(int(it.get("seed", 0)))
        t1 = time.time()
        try:
            with torch.inference_mode():
                if engine == "mms":
                    inputs = tok(it["text"], return_tensors="pt")
                    audio = model(**inputs).waveform.squeeze().cpu().numpy()
                else:
                    d = desc_tok(p["description"], return_tensors="pt").to(device)
                    t = tok(it["text"], return_tensors="pt").to(device)
                    gen = model.generate(
                        input_ids=d.input_ids, attention_mask=d.attention_mask,
                        prompt_input_ids=t.input_ids, prompt_attention_mask=t.attention_mask,
                        do_sample=True, temperature=float(p.get("temperature", 1.0)),
                    )
                    audio = gen.to(torch.float32).cpu().numpy().squeeze()
            audio = np.asarray(audio, dtype=np.float32)
            if audio.size < sr * 0.3:
                raise RuntimeError(f"too short output ({audio.size} samples)")
            g = time.time() - t1
            sf.write(it["out"], audio, sr)
            dur = audio.size / sr
            results.append({"id": it["id"], "ok": True, "gen_sec": g, "audio_sec": dur, "sr": sr})
            print(f"[{engine}] {it['id']}: {dur:.2f}s audio in {g:.2f}s (RTF {g / dur:.2f})", file=sys.stderr)
        except Exception as e:
            results.append({"id": it["id"], "ok": False, "error": repr(e)})
            print(f"[{engine}] {it['id']} FAILED: {e!r}", file=sys.stderr)
    json.dump(results, open(job["results"], "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
