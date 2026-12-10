# Contract: TTS engine worker (`tools/tts/`)

Every voice engine lives at `tools/tts/engines/<name>/` with its own `pyproject.toml` and `worker.py`. `ttslib` writes a `job_<name>.json` file in the work directory and runs:

```bash
uv run --quiet --project tools/tts/engines/<name> python tools/tts/engines/<name>/worker.py job_<name>.json
```

## Environment & security

- **Logging:** workers log progress to `stderr` only and never print API keys, headers, or URLs containing secrets.
- **Secrets:** provider API keys come exclusively from environment variables (or a project-local `.env`, gitignored).
- **Engine & cast config:** engines and pacing profiles live in `tools/tts/engines.yaml` + `packs/<channel>/voices.yaml`, never hard-coded in workers.

## `job.json`

```jsonc
{
  "model": { "language_code": "en", "language_name": "English" },
  "results": "/abs/results.json",
  "items": [
    {
      "id": "s3__t0",
      "text": "...may contain [laughs]...",
      "out": "/abs/s3__t0.wav",
      "seed": 1234,
      "mode": "dialogue",               // "dialogue" | "narration"
      "pause_class": "beat",            // comma | beat | dramatic | scene
      "pause_ms": 450,
      "breath": false,
      "direction_en": "warm, curious",  // <= 120 chars
      "params": { "speaker": "...", "direction": "..." }
    }
  ]
}
```

For `dialogue: true` engines, items may instead carry `"turns": [{ "scene_id", "text", "params", "direction_en" }]` and `"dialogue_params": { "scene_prompt": "..." }`.

## `results.json`

```jsonc
[
  {
    "id": "s3__t0",
    "ok": true,
    "out": "/abs/s3__t0.wav",
    "sr": 24000,
    "gen_sec": 2.4,
    "chars": 84,
    "error": null,
    "segments": [{ "scene_id": "s1", "start": 0.12, "end": 2.30 }]
  }
]
```

- Failed items return `"ok": false` with an `"error"` string. Quota errors (`429` / quota exhausted) trigger configured fallback (`fallback_model`) or loud failure without silent per-scene explosion unless `--allow-single-line-fallback` is passed.
- Workers report `chars` for cost/budget tracking; `synth.py` caches takes by content-addressed SHA-256 key.

## `S9g` mandatory audio gates

1. **Turn-coverage gate:** ASR alignment checks every dialogue scene against `defaults.dialogue.coverage_min` (e.g. `0.75`); dropped turns fail loudly (repairable via `--patch`).
2. **Cut safety & CLIP GATE:** cuts land in the longest quiet run (>= 25 dB below speech) preserving pre-roll and tail margins; every voiced clip's first and last 20 ms must be `<= 0.04` RMS/peak (`clip_gate`). Failures exit `1` and write no `timing.json`.
3. **Line continuity:** consecutive same-speaker slices of one take keep the take's own natural gap (`same_take_gap_cap_sec`) with no inserted artificial pause.
4. **Two-sided pacing gate:** checks words/sec floor and ceiling, non-speech %, longest unlisted silence, and `atempo_factor == 1.0`.
5. **Seam jitter check:** flags same-speaker seams exceeding `jitter_gate_db`.
