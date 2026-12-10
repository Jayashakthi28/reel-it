"""ACE-Step 1.5 worker: runs INSIDE the pinned ACE-Step env (see setup.sh), never imported by the orchestrator.

    uv run --project <cache>/ACE-Step-1.5 python worker.py jobs.json

jobs.json = {"out_dir": "...", "dit": "acestep-v15-turbo", "lm": "acestep-5Hz-lm-1.7B",
             "jobs": [{"id": "bed-playful", "caption": "...", "lyrics": "[Instrumental]", "bpm": 100,
                       "keyscale": "D major", "timesignature": "4", "duration": 80,
                       "seeds": [11, 12], "dit": {...overrides}}]}
Writes <out_dir>/<id>__s<seed>.wav (48 kHz stereo float) and <id>__s<seed>.json (all params + LM metadata).
"""
import json
import os
import sys
import time
from pathlib import Path

# Telemetry / phone-home off before any HF / gradio import. Weights must already be local.
os.environ.setdefault("HF_HUB_DISABLE_TELEMETRY", "1")
os.environ.setdefault("GRADIO_ANALYTICS_ENABLED", "False")
os.environ.setdefault("DO_NOT_TRACK", "1")
os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
os.environ.setdefault("PYTORCH_ENABLE_MPS_FALLBACK", "1")

import soundfile as sf  # noqa: E402
import torch  # noqa: E402

from acestep.handler import AceStepHandler  # noqa: E402
from acestep.inference import GenerationConfig, GenerationParams, generate_music  # noqa: E402
from acestep.llm_inference import LLMHandler  # noqa: E402


def main(jobs_path: str) -> None:
    spec = json.loads(Path(jobs_path).read_text())
    out_dir = Path(spec["out_dir"])
    out_dir.mkdir(parents=True, exist_ok=True)
    ckpt = os.environ["ACESTEP_CHECKPOINTS_DIR"]
    project_root = str(Path(ckpt).parent)

    t0 = time.time()
    dit = AceStepHandler()
    msg, ok = dit.initialize_service(
        project_root=project_root,
        config_path=spec.get("dit", "acestep-v15-turbo"),
        device="auto",
        use_mlx_dit=spec.get("use_mlx_dit", True),
        prefer_source="huggingface",
    )
    print(msg, flush=True)
    if not ok:
        sys.exit("DiT init failed")
    llm = None
    if spec.get("lm"):
        llm = LLMHandler()
        msg, ok = llm.initialize(checkpoint_dir=ckpt, lm_model_path=spec["lm"], backend=spec.get("lm_backend", "mlx"), device="auto")
        print(msg, flush=True)
        if not ok:
            sys.exit("LM init failed")
    print(f"[worker] models ready in {time.time() - t0:.1f}s", flush=True)

    for job in spec["jobs"]:
        for seed in job["seeds"]:
            stem = f"{job['id']}__s{seed}"
            wav_path = out_dir / f"{stem}.wav"
            if wav_path.exists():
                print(f"[worker] skip {stem} (exists)", flush=True)
                continue
            p = dict(
                caption=job["caption"],
                lyrics=job.get("lyrics", "[Instrumental]"),
                instrumental=True,
                vocal_language="unknown",
                bpm=job.get("bpm"),
                keyscale=job.get("keyscale", ""),
                timesignature=job.get("timesignature", ""),
                duration=float(job["duration"]),
                seed=int(seed),
                thinking=llm is not None and job.get("thinking", True),
                use_cot_caption=False,  # keep OUR caption (the LM rewrite may add vocals/references)
                use_cot_language=False,
                use_cot_metas=False,  # we fix bpm/key/timesig ourselves
            )
            p.update(job.get("dit", {}))
            params = GenerationParams(**p)
            config = GenerationConfig(batch_size=1, use_random_seed=False, seeds=[int(seed)], audio_format="wav")
            t1 = time.time()
            res = generate_music(dit, llm, params, config, save_dir=str(out_dir / "_tmp"))
            if not res.success:
                print(f"[worker] FAIL {stem}: {res.error}", flush=True)
                continue
            audio = res.audios[0]
            wav = audio["tensor"].float().cpu().numpy().T  # [samples, channels]
            sf.write(wav_path, wav, audio["sample_rate"], subtype="FLOAT")
            meta = {
                "id": job["id"], "seed": seed, "params": p, "sample_rate": audio["sample_rate"],
                "gen_sec": round(time.time() - t1, 1),
                "lm_metadata": _jsonable((res.extra_outputs or {}).get("lm_metadata")),
            }
            (out_dir / f"{stem}.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1))
            print(f"[worker] wrote {stem} in {meta['gen_sec']}s", flush=True)
            if torch.backends.mps.is_available():
                torch.mps.empty_cache()


def _jsonable(x):
    try:
        json.dumps(x)
        return x
    except TypeError:
        return str(x)[:2000]


if __name__ == "__main__":
    main(sys.argv[1])
