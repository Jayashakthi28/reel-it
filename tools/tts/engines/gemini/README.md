# Gemini TTS engine worker

Paid cloud TTS through the Gemini API (a Google AI Studio key). It implements the worker protocol in
`ttslib.run_engine`: single lines, **2-speaker dialogue items** (`dialogue: true`) and inline tags
(`tags: true`).

```
uv run --quiet --project engines/gemini python engines/gemini/worker.py job.json   # called by ttslib.run_engine
```

- **Dependencies:** `httpx` (pinned), `numpy` and `soundfile`. Plain REST; no Google SDK.
- **Key:** set `GEMINI_API_KEY` in the env (synth.py loads the project-root `.env`). The worker sends it only
  as the `x-goog-api-key` header and never puts it in a URL, a log line or an error message.

## Request APIs
| `model.api` | endpoint | models | voices | style |
|---|---|---|---|---|
| `interactions` (default for 3.8) | `POST /v1beta/interactions` | gemini-3.8-flash-tts, gemini-3.8-flash-lite-tts | 30 generic voices + language-specific library voices (`<lang>-<region>-*`) | per-turn `speech_metadata.style` annotation, kept separate from the transcript |
| `generate_content` | `POST /v1beta/models/<m>:generateContent` | all, and **required for 2.5 / 3.1** | 30 generic only (a language-specific voice id is rejected) | written into the prompt text |

**Which model.** `gemini-3.8-flash-tts` is the default for dialogue: it is the model Google recommends for
acting and dialogue, and it is what `engines.gemini.model` selects. `gemini-3.8-flash-lite-tts` is the quota
fallback (`engines.gemini.fallback_model`); the worker never switches on its own — `ttslib.EngineRunner`
retries the failed items on the fallback model only after a quota rejection, with its own cache key.

**Language.** `job.model.language_code` (injected from `defaults.language.code`) and
`job.model.language_name` are set by the voices config. `language_name` is what the `generate_content`
prompt says ("Read the following English line aloud"), so a wrong value makes the model read the
instruction; leave it empty to send no language word. Library voice ids are listed per language:
`GET /v1beta/voices?language_code=<tag>`.

**Quota is counted per model.** `quota_per_day` (10 on the free tier) is checked against the counter in
`$TTS_QUOTA_STATE` (set by `ttslib.EngineRunner` to `<work>/quota_state.json`, reset on a new date) *before*
a request is sent, so an exhausted model fails the item without spending anything; the runner can then spend
another model's quota. Each result carries `quota: {model, used_today, limit_per_day, exhausted_until}` and
the worker logs `quota <model>: N/10 used today`.

**A 429 is the truth, the counter can lag it.** A daily-quota rejection ("limit: 10 requests per day …
retry in 7h15m", or a long `Retry-After`) records `exhausted_until` = now + the retry time it named, or the
next `quota_reset_local` (default `13:30` local) when it names none. That deadline survives the midnight
counter reset, and every later batch for that model fails up front with
`quota exhausted until <time>` **without sending a request**, so a run never spends quota it already knows
is gone — it reports the time and lets the runner move to the fallback model. `qa.json` carries the same
`exhausted_until` per model.

## Params (from voices.yaml)
- `voice`: the voice name — one of the 30 generic voices (e.g. `Charon`, `Kore`) or a language-specific
  library voice id. Use a vendor library voice or your own; never a cloned id of a person who has not consented.
- `speaker_name`: the name used for this character in dialogue requests (e.g. `Speaker A`).
- `persona`: sent once per character per request.
- `style`: from the emotion table.
- `pace_style`: from the pace table.
- `direction`: the script's `delivery.direction`.

Style string = `persona; style; pace_style; direction`. For a dialogue item, `dialogue_params.scene_prompt` is put on the first turn.

**Tags:** the contract's `[laughs]` etc. map to `<laugh>`, `<chuckles>`, `<sighs>`, `<gasp>`, `<whispers>`
and `<throat-clearing>` on 3.8. `[hmm]` becomes a filler phrase (`<short pause> mmm…` by default; a pack
overrides it with `model.filler: {hmm: "..."}`). The 2.5/3.1 square-bracket markup uses `[laughing]`,
`[sigh]` and so on. Unknown tags are dropped, never spoken.

## Results extras
On top of the protocol fields, each result also carries:
- `usage` {in, out tokens}, `cost_usd`, `attempts`, `audio_sec`, `finish_reason`, `warnings`
- `segments`: per-turn spans estimated from silence gaps, or `null` when the number of gaps ≠ turns−1 or a span has an implausible length.
  Gemini itself returns no timestamps.

## Gotchas (measured)
- **Free-tier key: 10 requests/day/model.** A 429 then carries `Retry-After` of hours.
  - The worker fails such items at once (`max_wait_sec`) and skips the rest of the batch without sending more requests.
  - Failed requests (HTTP 400) also count against the quota.
  - On the free tier, Google may use prompts and outputs to improve its products. Enable billing for production.
- **`seed` is accepted but does nothing:** the same request and seed gave different audio both times. Take-to-take
  variation is large for the generic voices; language-specific library voices were steadier.
- **Latency:** usually 5–25 s per request; one 6-turn dialogue took 199 s after a connect timeout and one retry.
  The worker default is 240 s, but the example preset sets 600 s per attempt and `max_retries: 1` (at most 2
  attempts) inside a 1500 s job kill switch, because one long part is a single ~115 s request.
- **No `system_instruction`:** the Interactions API rejects it for TTS ("Developer instruction is not enabled"),
  so the scene prompt goes in the style.
- **Truncation guard:** an item whose audio length is outside 0.035–0.35 s per character of text, or whose finish
  reason is not STOP, is regenerated once. This never triggered in testing.

## Tools
- `speaker_timeline.py`: ECAPA sliding-window speaker labelling. It checks whether each dialogue turn was
  spoken by the right character.
