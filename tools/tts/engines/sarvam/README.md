# Sarvam Bulbul engine worker

A cloud TTS worker for [Sarvam AI Bulbul](https://docs.sarvam.ai/api-reference-docs/text-to-speech/convert). Worker
protocol: see `ttslib.run_engine` and the worker docstring.

    uv run --quiet --project engines/sarvam python engines/sarvam/worker.py job.json   # called by ttslib.run_engine

- **Key:** `SARVAM_API_KEY` from the environment (`synth.py` loads the project-root `.env`). The worker sends it only in
  the `api-subscription-key` header and never logs it.
- **Dependencies:** `httpx` only. WAV handling uses the stdlib `wave` module.
- **Models:** `bulbul:v3` (37 speakers, all languages) and `bulbul:v4-flash` (224 `<name>_<lang>_<style>` personas,
  a fixed set per language). Pick the model and speaker that the vendor's voice list shows for your language; the API
  rejects any other model name. There is no "bulbul:v4" non-flash.
- **Language:** practical for Indic languages and Indian English. `language_code` comes from
  `defaults.language.code` (a BCP-47 tag such as `en-IN` or `hi-IN`); a plain ISO 639-1 tag is widened to `-IN` by the
  worker only when the API needs it. This engine is not the right choice for, say, Spanish.
- **Single lines only.** Bulbul has no dialogue mode, so the voices.yaml entry must say `dialogue: false`. Dialogue
  items come back `ok: false`.
- **Not supported, so handled in the worker:**
  - Inline `[tags]` (`[laughs]` …) are stripped. Bulbul documents no non-verbal tags and no SSML.
  - `direction` is ignored and logged. There is no style prompt or emotion parameter.
  - `seed` is ignored. The API has no seed, so repeated calls give different takes.
- **Expressive controls** (put them in voices.yaml `params`, or in the `emotion:`/`pace:` tables):
  `pace` 0.5–2.0, `pitch` −0.5–0.5, `loudness` 0.1–2.5, `temperature` 0.01–1.0 (default 0.6), and `dict_id`
  (a pronunciation dictionary). `params.model` overrides the engine model for each voice, so one character can use v4-flash.
- **Model config** (`engines.sarvam.model`): `name`, `language_code`, `speech_sample_rate` (48000),
  `enable_preprocessing` (false), `timeout_sec`, `max_retries`, `base_url`.
- **Limits:** 2,500 chars per REST request (longer text is split at sentence ends, then the WAVs are joined) and
  150 req/min on pay-as-you-go. The worker retries 429 and 5xx with exponential backoff.
- **Cost:** `chars` in results.json is the count of characters sent. Pay-as-you-go prices excluding GST are
  ₹30 per 10K characters for v3 and ₹20 per 10K for v4-flash (verify on the pricing page before relying on it).
- **Latency:** usually 2–10 s per line, but single calls took 35–237 s at times. Calls run one at a time. The API is
  not deterministic: the same request gives a different take each time.
