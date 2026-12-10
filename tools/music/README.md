# tools/music — music stage (local, licence-clean instrumental beds + stings)

Generates the music cues (`bed-playful`, `bed-warm`, `bed-curious`, `sting-hook`, `sting-end`) with
**ACE-Step 1.5** (code MIT, weights MIT, outputs commercially usable), ranks candidates with
**CLAP** (`laion/larger_clap_general`, Apache-2.0) plus QA gates, cuts seamless 60 s loops, and
writes `<audio dir>/music/*.m4a` + `<audio dir>/manifest.music.json`.

**No audio and no model weights are committed.** The engine checkout and the ~10 GB of weights are
fetched at setup time into a gitignored cache; generated work files are gitignored too.

The five starter cues are deliberately taste-neutral (beds and stings any channel can use). A pack
replaces the captions with its own musical identity and keeps the cue names, so scripts and the
renderer never change.

## Layout
```
cues.yaml               prompts, seeds, BPM/key per cue, output targets   <- change music here
make_music.py           CLI: generate -> score -> finalize (manifest)
musiclib.py             loop finder/crossfade, sting picker, QA metrics, CLAP wrapper
engines/acestep/
  setup.sh              pinned clone (commit ca1e85fe…) + `uv sync --frozen` + pinned HF weights
  worker.py             runs INSIDE the ACE-Step env; models load once, one WAV per (cue, seed)
.cache/                 (gitignored) ACE-Step checkout + ~10 GB checkpoints
work/                   (gitignored) raw candidates, jobs.json, scores.json
```

## Setup (one time)
```bash
cd tools/music
uv sync                              # orchestrator env: librosa, pyloudnorm, torch+transformers (CLAP)
./engines/acestep/setup.sh           # ACE-Step @ pinned commit, its own lockfile, HF weights @ pinned rev
```
Needs `uv`, `git`, `ffmpeg`. Nothing is gated; no tokens needed.
Telemetry: `HF_HUB_DISABLE_TELEMETRY=1`, `GRADIO_ANALYTICS_ENABLED=False`, `DO_NOT_TRACK=1` are set by
the scripts; the worker also runs with `HF_HUB_OFFLINE=1`. We never run ACE-Step's launch scripts
(they `git fetch` for update checks) or its Gradio/API servers, and never let it fall back to ModelScope.

ACE-Step itself is built for Apple Silicon (MLX) or CUDA. The orchestrator (analysis, loop cutting,
loudness, CLAP) is CPU-only and runs anywhere.

## Usage
```bash
uv run make_music.py all                       # generate 4 seeds x 5 cues, score, keep best 2 per cue
uv run make_music.py generate --cues bed-warm  # (re)generate one cue; existing seeds are skipped
uv run make_music.py score && uv run make_music.py finalize
uv run make_music.py all --audio-dir ../my-project/public/audio   # write into another renderer
```
To try new candidates: add seeds or edit the caption in `cues.yaml` (delete matching
`work/raw/<cue>__s<seed>.*` if you changed the prompt), then rerun.

Ranking note: we pin `laion/larger_clap_general`, not `*_music`. The `larger_clap_music` checkpoint at
`a0b4534a14f5` has a collapsed text tower (every caption maps to the same vector), so its scores are noise and
its vocal probability is a constant ~0.71 — every candidate fails the vocal gate.

## What finalize does
- **Beds:** beat-track, pick a bar-aligned window of ~60 s (whole bars at the detected tempo) whose
  2-beat neighbourhoods at start/end are most similar (chroma + mel + RMS), then crossfade the audio
  that follows the loop end into the loop head over 1 beat (equal power) so the wrap is seamless.
  Broad −3 dB peaking cut at 2.2 kHz (Q 0.7) so dialogue sits on top. `loop: true` in the manifest.
- **sting-hook:** strongest onset + ring-out, 1–2 s. **sting-end:** last strong accent + decay,
  starting on an onset 2–3 s earlier. 6 ms fade-in, short cosine fade-out.
- Loudness −18 LUFS integrated (pyloudnorm, BS.1770), true peak ceiling −1.5 dBTP (soft limiter only
  if needed), AAC-LC 128 kb/s 48 kHz stereo `.m4a`, metadata stripped, sha256 in the manifest.
- Gates (a failing candidate is never kept unless nothing passes): CLAP zero-shot vocal probability
  ≤ 0.5, ≤ 50 clipped raw samples, short-term loudness std ≤ 3 LU and range ≤ 12 LU, seam flux below
  the 98.5th percentile of the loop's own frames, speech-band (1–4 kHz) energy share ≤ 0.35;
  stings must land in their length window.
- Review material in `renders/sound-review/music/` (gitignored): `<cue>-<n>.png` mel spectrograms
  (speech band marked), `<bed>-<n>.seam-check.m4a` (last 6 s + first 6 s back to back),
  `scores.md` (all candidates), `kept.json`.

## Mixing notes for the video stage
- Beds are mastered at −18 LUFS; duck them a further 12–15 dB under speech.
- AAC has encoder priming; ffmpeg writes an edit list, but browser `loop` can still click on some
  decoders. If a click is audible, schedule repeats at `durationSec` instead of relying on `loop`.
