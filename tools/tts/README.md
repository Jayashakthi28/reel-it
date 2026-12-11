# tools/tts — the voice stage

Turns a reel script into ONE mixed speech track (`dialogue.wav`), one WAV per voiced scene and
`timing.json` v2. Engines are isolated workers behind one small protocol (`ttslib.run_engine`), so a
swapped vendor, a local model and a stub engine are the same thing to the pipeline.

Nothing here assumes a language: the ASR language, the language word in the engine prompt, the role
names and the filler vocalisations are all configuration (`voices.yaml`), so the same code voices any
language a pack declares.

## Layout
```
synth.py              production CLI (script.json -> dialogue.wav + scene wavs + timing.json v2)
reassemble.py         re-cut + re-assemble a reel from takes ALREADY on disk (no engine, no key, no cost)
mix.py                narration mix (dialogue.wav + timing.json -> narration-mix.wav + mix.plan.json + stems/)
word_times.py         timing.json word onsets from dialogue.wav (local ASR; additive, no engine, no network)
speaker_check.py      ECAPA voice-consistency check across WAVs; --ref mode scores takes for synth.py
ttslib.py             config (+extends), .env/redaction, engine dispatch + cache + budget, post-processing,
                      dialogue alignment, levelling/loudness, room tone, QA
engines.yaml          engine schemas, defaults, pacing profiles, format blocks   <- engines/pacing live here
voices.yaml           the starter cast; `extends: engines.yaml` (a pack ships its own voices.yaml)
voices.example.yaml   example preset: two English characters on Gemini, with ElevenLabs / Sarvam swaps
tests/                test_pipeline.py + fake_dialogue/ stub engine (no model, no network, no cost)
engines/<name>/       one isolated uv project + worker.py per engine (their deps conflict)
  svara/  parler/  indicf5/      local models (weights download on first use, gated ones need HF terms)
  elevenlabs/  gemini/  sarvam/  cloud workers (paid or free-tier; script text leaves your machine)
```

## Setup (one time)
Needs `uv` and `ffmpeg` on `PATH`.
```bash
cd tools/tts
uv sync                                   # the orchestrator env: pyyaml, numpy, soundfile, librosa, mlx-whisper
# a cloud engine needs nothing else: `uv run --project engines/<name> ...` builds its env on first use
```
Put the key for the voice you run in the project-root `.env` (gitignored — never commit a key):
```
GEMINI_API_KEY=...        # the starter cast (engines.gemini)
SARVAM_API_KEY=...        # optional: the Sarvam swap in voices.example.yaml
ELEVENLABS_API_KEY=...    # optional: the ElevenLabs swap in voices.example.yaml
```
A local engine (`svara`, `parler`, `indicf5`) fetches its weights on first use into the Hugging Face
cache; nothing is committed. QA (`--no-qa` turns it off) needs the local ASR model named by
`defaults.qa.asr_repo`; it is loaded from the local cache only and never downloaded behind your back.

## Usage
```bash
cd tools/tts
# plan only: prints requests, characters, speakers and pause classes. No key, no engine, no writes.
uv run synth.py ../../content/<reel>/script.json --dry-run [--plan-out plan.json]

# synthesise: one track + one wav per voiced scene + timing.json v2
uv run synth.py ../../content/<reel>/script.json --out ../my-project/public/reels/<reel>/
uv run synth.py ../../content/<reel>/script.json --out <dir> --voices voices.example.yaml

# narration mix for a designed part: narration-mix.wav + mix.plan.json (+ stems/)
uv run mix.py ../my-project/public/reels/<reel> ../../content/<reel>/script.json

# add the optional word onsets to a finished reel (local ASR, no engine, no network)
uv run word_times.py ../my-project/public/reels/<reel> [--check]
```
Flags worth knowing:
```
--voices F.yaml          use another voices config (voices.example.yaml; a pack's own voices.yaml)
--takes N                takes per scene/item (default engines.<e>.takes, else defaults.takes)
--no-qa                  skip ASR QA (keeps take 0; dialogue alignment uses engine segments or energy)
--no-words               skip the extra local-ASR pass that adds timing.json words/wordsVersion
--no-dialogue            force single-line mode even if the engine supports dialogue
--strategy S             dialogue grouping: multi-speaker | chunked | per-speaker
--merge-same-speaker / --no-merge-same-speaker
                         merge consecutive same-speaker scenes into one turn, split the audio back later
--max-turns N            chunked strategy: scenes per request
--patch                  if the turn-coverage gate finds missing turns, spend ONE extra request for them
--allow-single-line-fallback
                         designed parts only: if the one request cannot be aligned, spend one request per
                         scene (the log states the count) instead of exiting 1
--max-chars N            cloud budget: abort BEFORE the first paid call if this run would exceed N
--no-cache               regenerate instead of reusing cached engine outputs (the cache is still refreshed)
--work DIR / --cache-dir DIR
                         scratch/cache dirs (default renders/voice-work/<reel> and renders/voice-work/cache)
```
`reassemble.py` re-cuts takes that are already on disk with the current cut rules and pacing profile —
no engine, no key, zero cost:
```bash
uv run reassemble.py ../../renders/voice-work/<reel> --script ../../content/<reel>/script.json \
    --out ../../renders/voice-work/<reel>/offline [--pace-profile natural]
```
It refuses to write into the renderer's `public/`, as `--plan-out` does (set `REEL_IT_RENDER_DIR` if your
renderer lives elsewhere).

Exit codes: 0 ok · 1 failed scenes, a designed part whose one request failed alignment, a CLIP GATE
failure (a segment edge holds speech) or a missed PACING GATE (no timing.json is written; an earlier run's
file is only removed once this run has really started synthesising) · 2 bad input · 3 budget guard tripped.

### Tests
```bash
uv run python tests/test_pipeline.py       # 58 tests, ~50 s
uv run --with pytest pytest tests/ -q      # the same tests under pytest
```
Offline: a stub engine, no model weights, no network, no cost. Outputs go to
`renders/voice-work/test-v2/fake/` (gitignored). The suite covers the quality gates, dialogue alignment,
the pacing gate, the cache/budget/quota logic, the mix and the narration path end to end.

### Outputs
- `dialogue.wav`: the whole reel's speech on one track, 48 kHz mono, starting at t=0 with a 0.3 s lead-in,
  mastered to the format's target: `comic` −16 LUFS / ≤ −1.5 dBTP, `serial-narrated` −14 LUFS / −1.0 dBTP.
  The video plays only this.
- `timing.json` v2:
  `{"version": 2, "audio": "dialogue.wav", "totalSec": .., "scenes": {"s1": {"startSec": .., "durationSec": ..}}}`.
  `startSec`/`durationSec` are the scene's **speech span** on the track; `startSec` strictly increases.
  `speaker: none` scenes get silence of `durationSec` or `defaults.none_scene_sec`. Optional additive field
  (`wordsVersion: 1`): `scenes.<id>.words: [{"t": <seconds>, "w": "<word>"}]`.
- `<scene-id>.wav`: each voiced scene alone (comic keeps 80 ms of edge silence, `serial-narrated` a tail
  scaled to the designed pause), same gain as on the track.
- `narration-mix.wav` + `mix.plan.json` (+ `stems/`): only when `mix.py` runs. The mix reads
  `dialogue.wav` and `timing.json` and never rewrites either. `--room-tone auto` trusts a `qa.json` only
  when you name it (`--qa PATH`, or `--work <voice work dir>`); otherwise it measures the track's floor, so
  a stale `qa.json` can never add or suppress a bed.
- Work files in `renders/voice-work/<reel>/`: `raw/` engine outputs and slices, `takes/` processed clips,
  `jobs/` worker job/result JSON, `quota_state.json` (per-model daily quota counter plus each model's
  `exhausted_until` deadline after a 429), and `qa.json`: mode,
  every take (seed, cache hit, chars, ASR text, CER, pitch SD, similarity, score, rejection reason,
  `edges`/`clip_gate`), dialogue chunks, the alignment method and every cut's margins, the timeline with the
  gap before each scene and the designed-pause error, `clip_gate`, `jitter` (per-seam level/pitch step),
  the room-tone report, levelling/loudness measurements and the per-model cost summary.

## Quality gates (all of them are kept, none are optional)
| Gate | What it enforces | Where |
|---|---|---|
| **Turn-coverage** | every dialogue take's ASR words are fuzzy-aligned per scene (character level, tolerant of dialect/ASR spelling); a take with a missing or garbled turn is rejected, never shipped | `dialogue_chunk`, `ttslib.turn_coverage` |
| **Clip gate** | the first/last 20 ms of every shipped segment must be below 4 % of the clip's peak (RMS/peak): a cut may never chop a word onset or tail. Failing it fails the build and lists the scene | `ttslib.clip_gate`, `assemble` |
| **Cut safety** | every turn cut lands at an energy minimum in a real silence (>= 25 dB below speech), with >= 80 ms after the earlier word and >= 60 ms before the later one. If there is no quiet point, it refuses to cut and falls back instead of chopping | `ttslib.safe_cut`, `cuts_from_words_detailed` |
| **Per-speaker strategy** | one request per character (or the configured grouping), each take gated and scored | `plan_dialogue_requests` |
| **Pacing profiles** | a profile sets pause classes, turn gaps and a TWO-SIDED words/s gate; the default `natural` is a human pace and never time-stretches (atempo is config and off) | `defaults.pacing`, `synth.pacing_metrics` |
| **Jitter check** | level (dB) and pitch (semitones) step across every seam is measured; a same-speaker seam above `jitter_gate_db` is flagged in `qa.json` and the log | `ttslib.seam_jump`, `assemble` |
| **Quota tracking** | the cloud worker counts requests PER MODEL per day (`$TTS_QUOTA_STATE`), fails an exhausted model without sending, and the runner retries those items on `fallback_model` only | `engines/gemini/worker.py`, `EngineRunner` |
| **Cache** | the cache key is everything that changes the audio (engine, model block incl. language, seed, text/turns, params, breath) and nothing else, so editing a pause or a mode re-uses a paid take | `ttslib.cache_key` |
| **Budget** | cloud characters are capped per run (`--max-chars`), checked before the first call; cached items are free | `EngineRunner` |
| **Reassemble offline** | cut/pace changes can be re-verified on takes already on disk, at zero cost | `reassemble.py` |

`--dry-run` and `--patch` are the other two cost guards: a plan or a single repair request, never a blind
retry storm.

## Dialogue strategy
`defaults.dialogue.strategy` (or `--strategy`):
- `multi-speaker` (default): a designed (narrated) part is ONE request; a comic run is split at
  `dialogue_max_chars`. Cheapest.
- `per-speaker`: one single-speaker request per character, whatever the reel's length. Most resilient on
  long two-hander reels (a dropped turn in a 30-turn request is real), and what `voices.example.yaml` uses.
- `chunked`: consecutive voiced runs split every `max_turns` scenes.
Every dialogue take still passes the turn-coverage gate; `--patch` spends one extra request for the
missing turns (with neighbouring context) and splices them in.

## Language, roles and voices
Engines and pacing are `engines.yaml`; the cast is `voices.yaml`, which extends it. A pack ships one
`voices.yaml` next to its character cards and inherits the rest:
```yaml
defaults:
  language: {code: en, name: English}   # ASR language + the language named in engine prompts
  qa: {asr_repo: mlx-community/whisper-large-v3-mlx, asr_language: null}  # null = language.code
  roles:                                # a scene with no `mode` takes its role's default in a designed
    speaker_a: {default_mode: narration} # format; any other format is dialogue
    speaker_b: {default_mode: dialogue}
engines: {gemini: {...}, elevenlabs: {...}, sarvam: {...}, svara: {...}, ...}
voices:                                 # one block per role: engine + params + emotion/pace tables
  speaker_a: {engine: gemini, params: {voice: Charon, speaker_name: Speaker A, ...}}
```
- A role is only a name: `speaker_a`/`speaker_b` here, anything a pack wants elsewhere; add a line under
  `defaults.roles` (in `engines.yaml`, or the pack's own defaults) and a voice block under `voices`.
- `language.code` is passed to the ASR and to the vendors; `language.name` is the word in the prompt
  ("Read the following English line aloud"), so a wrong value makes the model read the instruction.
- A filler vocalisation (`[hmm]`) is config too: `engines.gemini.model.filler: {hmm: "mmm…"}`.
- Use vendor library voices or your own recordings. A **cloned voice** is one person's voice: it needs
  their written consent and must never be committed. Keep such a config outside git.

## Engine notes (short form; each directory has its own README)
| Engine | Type | Dialogue | Tags | Notes |
|---|---|---|---|---|
| `gemini` | cloud | yes (2 speakers) | yes | the starter cast; flash-tts for acting, flash-lite as the quota fallback; free tier = 10 requests/day/model |
| `elevenlabs` | cloud | yes | yes | premade library voices only; free tier is non-commercial |
| `sarvam` | cloud | no | no | Indic languages and Indian English; single lines only |
| `svara` | local | no | yes (vendor tags) | Apache-2.0, MLX; weights fetch on first use |
| `parler` | local | no | no | Indic Parler-TTS, gated; includes an MMS baseline that is NON-COMMERCIAL |
| `indicf5` | local | no | no | reference-clip cloning: only clips you have the right to clone |

## Where the pieces come from
The renderer's own frame maths (`TRANSITION_FRAMES`, `END_CARD_FRAMES`, `pauseMsFor`, `layoutTimeline`) is
mirrored in `mix.video_layout()`; the composition is the source of truth, and `--total-sec` is the escape
hatch when those constants move. `mix.py` takes the levels from the renderer's `sound-design.json`
(`--sound-design`, or `REEL_IT_SOUND_DESIGN`) and the library from its `public/audio`
(`--audio-dir`, or `REEL_IT_AUDIO_DIR`); build it with `tools/sound` and `tools/music`.
A pack usually ships a *partial* `sound/sound-design.json` (cue names and per-pack levels). Pass it as
`--sound-design`: `mix.py` merges it onto the renderer's file (nested keys key by key, a list of entries
item by item), so the pack only writes what it changes. A level neither file sets fails fast in `_num`,
naming the key.

## Known limits
- QA needs `mlx-whisper` (Apple Silicon). Without it, run with `--no-qa`: takes are then chosen by the clip
  gate only, and dialogue alignment uses engine segments or the energy split.
- The words/s pacing numbers are language- and style-dependent: calibrate a pack's profile from a real take
  rather than trusting the defaults.
- The clip gate and jitter check measure; the pacing gate enforces. A flagged jitter seam is reported, not
  failed (a deliberate dramatic break is allowed to move the level).
- Very short SFX (under ~0.4 s) measure below the LUFS gate's floor, so any cue a mix places at a designed
  level should be a little longer than that.
