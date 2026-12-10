# tools/ — the media tools a reel is built with

Four small pipelines the agent stages call, each in its own `uv` project so their dependencies never
collide. They read and write files, not APIs between each other: a script goes in, audio comes out, and
every step can be re-run alone.

| Tool | Turns | Into | Notes |
|---|---|---|---|
| [`tts/`](tts/README.md) | `script.json` | `dialogue.wav`, one WAV per scene, `timing.json` v2 (+ the narration mix) | six interchangeable engines (3 cloud, 3 local) behind one worker protocol; ASR QA, clip gate, pacing gate |
| [`measure/`](measure/README.md) | a rendered video (+ `script.json`) | a PASS/FLAG report per pacing check, `--json` for the machine | Python + ffmpeg only, no install step |
| [`sound/`](sound/README.md) | nothing (it builds a library) | `<renderer>/public/audio/{ambience,sfx}/` + `manifest.sfx.json` | procedural synthesis + CC0/PD recordings, licence-checked at fetch time |
| [`music/`](music/README.md) | `cues.yaml` | `<renderer>/public/audio/music/` + `manifest.music.json` | ACE-Step 1.5 locally, CLAP ranking + QA gates, 60 s seamless beds and stings |

Nothing here commits media. Every `.m4a`/`.wav` is generated or fetched locally into a gitignored cache,
and the outputs go into a renderer's `public/` directory (`templates/remotion-project/public/audio` by
default; every tool takes `--out`/`--audio-dir` or `REEL_IT_AUDIO_DIR` to write somewhere else).

## Requirements
`uv`, `ffmpeg`/`ffprobe` (Homebrew: `brew install ffmpeg`), and a Python 3.12 that `uv` can manage.
`measure/` needs nothing but `python3` and `ffmpeg`. TTS QA and word onsets need `mlx-whisper`, which is
Apple Silicon only; everywhere else the voice stage runs with `--no-qa`.

## A full audio pass, in order
```bash
# 1. the sound library (once per library change; no audio is committed)
cd tools/sound && uv sync && uv run fetch.py && uv run make_candidates.py \
  && HF_HUB_OFFLINE=1 uv run --group clap rank.py && uv run build.py

# 2. the music beds (once per library change; ~10 GB of weights fetched at setup)
cd tools/music && uv sync && ./engines/acestep/setup.sh && uv run make_music.py all

# 3. the voice track
cd tools/tts && uv sync
uv run synth.py ../../content/<reel>/script.json --dry-run      # plan: requests, chars, pauses
uv run synth.py ../../content/<reel>/script.json --out ../my-project/public/reels/<reel>/
uv run mix.py ../my-project/public/reels/<reel> ../../content/<reel>/script.json   # designed parts

# 4. after the render: measure the pacing
python3 tools/measure/pacing.py renders/<reel>.mp4 --script content/<reel>/script.json \
    --pack packs/example --json renders/<reel>.pacing.json
```

## Tests
```bash
cd tools/tts    && uv run python tests/test_pipeline.py          # 58 tests, stub engine, offline
cd tools/measure&& uv run --with pytest python -m pytest test_pacing.py -q
cd tools/sound  && uv run python test_sound.py                   # generators, loops, licence labels, a mini build
cd tools/music  && uv run python -m py_compile make_music.py musiclib.py engines/acestep/worker.py
```
All of them run with no model weights, no network and no vendor key. The music stage has no unit suite of
its own: its scoring and mastering functions are exercised by a real `make_music.py all` run, which needs
the ~10 GB engine, so the check above is only a syntax/import check.

## Conventions
- **Config over code.** Language, roles, voices, engines, pacing, cue vocabulary and levels are config
  (`voices.yaml`, `cues.yaml`, `sources.yaml`, the renderer's `sound-design.json`). A pack supplies its own
  copy; no prompt, voice id or level is hard-coded in logic.
- **Licences.** No media in git. Third-party audio must be CC0 or public domain and is re-checked at fetch
  time; generated audio is labelled in the manifest with its provenance.
- **Secrets.** Keys come from the project-root `.env` (gitignored) or the environment, are sent only in a
  header, and every log line goes through `ttslib.redact()`. Never commit a key, a token, or a cloned-voice id.
- **Telemetry off.** The workers set `HF_HUB_DISABLE_TELEMETRY`, `DO_NOT_TRACK` and the vendor-specific
  opt-outs before importing a model library.
