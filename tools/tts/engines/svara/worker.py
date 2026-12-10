"""svara-tts-v1 worker (MLX on Apple Silicon).

Model: kenpath/svara-tts-v1 (Apache-2.0), an Orpheus-style Llama-3.2-3B that emits SNAC 24 kHz
audio codes. Prompt format and token constants follow github.com/Kenpath/svara-tts-inference
(tts_engine/constants.py, encoder.py, mapper.py). No trust_remote_code: plain Llama weights
(safetensors) loaded by mlx-lm, SNAC decoder (MIT) from hubertsiuzdak/snac_24khz.

Protocol (shared by all engine workers):
    uv run --project engines/svara python engines/svara/worker.py job.json
    job.json  = {"model": {...}, "items": [{"id", "text", "out", "params": {...}, "seed"}], "results": path}
    params    = {"speaker": "<vendor speaker label>", "tag": "<happy>" | "", "temperature": .., "top_p": .., "repetition_penalty": ..,
                 "prompt_format": "space" | "repo"}
    Style tags understood by the model (demo Space): neutral formal chat clear happy surprise sad fear anger disgust.
Writes 24 kHz mono float WAV to item["out"] and a results JSON list to job["results"].
"""

from __future__ import annotations

import json
import sys
import time

import numpy as np
import soundfile as sf

BOS = 128000
END_OF_TURN = 128009
AUDIO_TOKEN = 156939
START_OF_SPEECH = 128257
END_OF_SPEECH = 128258
START_OF_HUMAN = 128259
END_OF_HUMAN = 128260
START_OF_AI = 128261
AUDIO_TOKENS_START = 128266
SR = 24000


def build_prompt(tokenizer, speaker: str, text: str, fmt: str = "space") -> list[int]:
    """Two layouts exist upstream:
    - "space": the official demo Space (huggingface.co/spaces/kenpath/svara-tts, app.py) and Orpheus:
               SOH, BOS, "<speaker>: <text>", EOT, EOH  -> model emits SOA, SOS, codes...
    - "repo":  github.com/Kenpath/svara-tts-inference encoder.py:
               BOS, SOH, <|audio|>, text, EOH, EOT, SOA, SOS
    """
    ids = tokenizer.encode(f"{speaker}: {text}", add_special_tokens=False)
    if fmt == "repo":
        return [BOS, START_OF_HUMAN, AUDIO_TOKEN, *ids, END_OF_HUMAN, END_OF_TURN, START_OF_AI, START_OF_SPEECH]
    return [START_OF_HUMAN, BOS, *ids, END_OF_TURN, END_OF_HUMAN]


def tokens_to_layers(tokens: list[int]):
    codes = [t - AUDIO_TOKENS_START for t in tokens if t >= AUDIO_TOKENS_START]
    n = (len(codes) // 7) * 7
    codes = codes[:n]
    l1, l2, l3 = [], [], []
    for i in range(n // 7):
        c = codes[7 * i : 7 * i + 7]
        l1.append(c[0])
        l2.append(c[1] - 4096)
        l3.append(c[2] - 2 * 4096)
        l3.append(c[3] - 3 * 4096)
        l2.append(c[4] - 4 * 4096)
        l3.append(c[5] - 5 * 4096)
        l3.append(c[6] - 6 * 4096)
    bad = sum(1 for x in l1 + l2 + l3 if x < 0 or x >= 4096)
    return l1, l2, l3, bad


def main() -> None:
    job = json.load(open(sys.argv[1]))
    mcfg = job.get("model", {})
    repo = mcfg.get("repo", "kenpath/svara-tts-v1")

    import mlx.core as mx
    import torch
    from mlx_lm import load
    from mlx_lm.generate import generate_step
    from mlx_lm.sample_utils import make_logits_processors, make_sampler
    from snac import SNAC

    t0 = time.time()
    model, tokenizer = load(repo)
    # The published checkpoint is fp32 (13.2 GB). Cast in-process; optionally quantise for speed.
    if mcfg.get("dtype", "bfloat16"):
        model.set_dtype(getattr(mx, mcfg.get("dtype", "bfloat16")))
    if mcfg.get("quantize_bits"):
        import mlx.nn as nn

        nn.quantize(model, group_size=64, bits=int(mcfg["quantize_bits"]))
    mx.eval(model.parameters())
    snac = SNAC.from_pretrained(mcfg.get("snac_repo", "hubertsiuzdak/snac_24khz")).eval()
    print(f"[svara] loaded in {time.time() - t0:.1f}s (dtype={mcfg.get('dtype', 'bfloat16')}, q={mcfg.get('quantize_bits')})", file=sys.stderr)

    results = []
    for it in job["items"]:
        p = it.get("params", {})
        text = it["text"].strip()
        tag = p.get("tag") or ""
        if tag:
            text = f"{text} {tag}"
        seed = int(it.get("seed", 0))
        mx.random.seed(seed)
        prompt = mx.array(build_prompt(tokenizer, p.get("speaker", ""), text, p.get("prompt_format", "space")))
        sampler = make_sampler(temp=float(p.get("temperature", 0.7)), top_p=float(p.get("top_p", 0.8)))
        procs = make_logits_processors(
            repetition_penalty=float(p.get("repetition_penalty", 1.1)),
            repetition_context_size=int(p.get("repetition_context_size", 4096)),
        )
        # ~86 tokens per second of audio; cap generation to ~1 s per 6 characters + 6 s.
        max_tokens = int(p.get("max_tokens", min(4096, 86 * (6 + len(it["text"]) // 6))))
        t1 = time.time()
        out: list[int] = []
        try:
            for tok, _ in generate_step(prompt, model, max_tokens=max_tokens, sampler=sampler, logits_processors=procs):
                tok = int(tok)
                if tok == END_OF_SPEECH or (tok in (END_OF_TURN, 128001) and len(out) > 8):
                    break
                out.append(tok)
            l1, l2, l3, bad = tokens_to_layers(out)
            if len(l1) < 4:
                raise RuntimeError(f"model produced too few audio frames ({len(l1)})")
            clamp = lambda xs: [min(max(x, 0), 4095) for x in xs]
            codes = [torch.tensor([clamp(l)], dtype=torch.long) for l in (l1, l2, l3)]
            with torch.inference_mode():
                audio = snac.decode(codes).squeeze().cpu().numpy().astype(np.float32)
            gen = time.time() - t1
            sf.write(it["out"], audio, SR)
            dur = len(audio) / SR
            results.append({"id": it["id"], "ok": True, "gen_sec": gen, "audio_sec": dur, "sr": SR,
                            "tokens": len(out), "hit_max_tokens": len(out) >= max_tokens - 1, "bad_codes": bad})
            print(f"[svara] {it['id']}: {dur:.2f}s audio in {gen:.2f}s (RTF {gen / dur:.2f})", file=sys.stderr)
        except Exception as e:  # report, let the caller decide on retry
            results.append({"id": it["id"], "ok": False, "error": repr(e)})
            print(f"[svara] {it['id']} FAILED: {e!r}", file=sys.stderr)
    json.dump(results, open(job["results"], "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
