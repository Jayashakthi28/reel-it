# ElevenLabs engine worker

Cloud TTS worker for the voice stage. Worker protocol: see `ttslib.run_engine` and the worker docstring.

```
# normally called by synth.py (ttslib.run_engine); by hand:
cd tools/tts
set -a; . ../../.env; set +a          # ELEVENLABS_API_KEY; never echo it
uv run --quiet --project engines/elevenlabs python engines/elevenlabs/worker.py job.json [--dry-run]
```
`--dry-run` makes no API call. It prints the exact text (with tags) and the character count per item, and writes
`<results>.dryrun.json`, so the real results file is never overwritten.

## What it does
| item | endpoint | notes |
|---|---|---|
| single line (`text`) | `POST /v1/text-to-speech/{voice_id}/with-timestamps` | `voice_settings` from params |
| dialogue (`turns`) | `POST /v1/text-to-dialogue/with-timestamps` | one request per ≤1,900 chars; `voice_segments` → results `segments` (per `scene_id`, seconds) |

- Output is `pcm_24000` written as 16-bit mono WAV (44.1 kHz needs the Pro plan; `synth.py` resamples).
- `chars` in results = the response header `character-cost`, which matched the account's usage counter exactly in
  testing. It is usually a little below `len(text)` including tags.
- Retries 429/5xx up to 3× with backoff; 4xx fails the item with `HTTP <code>: <API message>`.
- The key is only ever in the `xi-api-key` header. Nothing logs headers, bodies with the key or full request objects.

## Params (`voices.yaml` → `params`)
`voice_id` (required), `model_id`, `language_code`, `stability`, `similarity_boost`, `style`, `speed`,
`use_speaker_boost`, `direction`, `previous_text`, `next_text`.
- **eleven_v4 / eleven_v3 accept only `stability` and `similarity_boost`.** The worker drops `style`, `speed` and
  `use_speaker_boost` for them and logs a note. ElevenLabs: "Style and Speed sliders are not available in Eleven v4".
  So pace cannot be set on the engine; it has to come from the text (or atempo in post).
- **Dialogue takes one settings block** for the whole request (`stability`, `similarity`). The worker takes it from
  `dialogue_params` or else from the first turn's params. `dialogue_params.scene_prompt` has no API equivalent and is ignored.

## Model config (`engines.elevenlabs.model`)
`model_id` (default `eleven_v4`), `language_code` (from `defaults.language.code`), `output_format` (`pcm_24000`),
`apply_text_normalization`, `tags` (true: pass `[laughs]`-style tags through; false: strip them),
`direction` (`"tag"` | `"off"`), `direction_max_chars` (60), `voice_settings_keys`, `dialogue_max_chars` (1900),
`api_base`, `timeout_sec`, `max_retries`.

### `direction` → audio tag
With `direction: "tag"`, `params.direction` (the script's `delivery.direction` or the emotion table's value) is
prepended as a free-form audio tag: `"teasing, amused"` → `[teasing, amused] <text>`. The v4 docs use descriptive
tags like `[Warm, conversational tone, faint amusement]`. The tag is billed and is not spoken (Whisper heard no
extra words in 15 tagged turns). In one measured run it raised the character's pitch and hurt CER without adding
pitch variation, so the example preset ships `direction: "off"` until someone listens.

## Voices: use premade library voices only
- A vendor **premade library voice** is fine (it is a licensed stock voice, not a person's clone).
- A **cloned voice id** belongs to one real person: it needs that person's written consent, and it must never be
  committed to this repo. Keep it in your own config, outside git.
- Library voices through the API require a paid plan (`HTTP 402 Free users cannot use library voices via the API`).
- Voice Design / cloning through the API requires a paid plan (`HTTP 403 ... only available on a paid plan`).
- Free-tier output is non-commercial and must carry attribution. 10,000 billed chars per month; a reel is about 650–800.
