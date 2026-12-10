---
name: voice-director
description: "Plan per-line voice delivery, character voice bindings, pronunciation fixes, natural pacing (no speed-up), and a dry-run-verified single-request TTS plan. Use for stage S8."
license: MIT
metadata:
  stage: S8
  reads_from_pack:
    - voices.yaml
    - language.yaml
    - characters/
    - pack.yaml
    - lessons/voice-director.md
---

# Voice Director (S8)

## Purpose

Decide how every line in `script.json` is spoken before spending TTS requests: map speakers to pack voices, write concise acting/delivery notes, apply pronunciation fixes from `language.yaml`, and verify via dry-run that the take uses `reel-natural` pacing with **zero speed-up** (`atempo = 1.0`).

Everything channel-specific comes from the active pack (`packs/<channel>/`).

## Inputs

- `content/<pack>/reels/<reel-id>/script.json`
- `packs/<channel>/voices.yaml` (or active engine defaults in `tools/tts/engines.yaml`)
- `packs/<channel>/language.yaml` (`pronunciation_fixes`)
- `packs/<channel>/characters/*.yaml`

## Outputs

- `content/<pack>/reels/<reel-id>/voice-plan.json`
- `content/<pack>/reels/<reel-id>/reviews/voice-director.json`

## References to read first

- `references/contract-tts-worker.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/voice-director.md` (if present)

## Procedure

1. Read `script.json` line by line with each scene's `speaker`, `mode`, `pause_class`, and `pause_after_ms`.
2. Build the speaker map from `packs/<channel>/voices.yaml` and character cards. Keep quoted dialogue inside narration in the narrator's voice unless the configured engine supports multi-speaker in the active strategy.
3. Select the `pace_profile`: default is **`reel-natural`** (`story-slow` only for long-form narrative stories). Read turn gaps, pause classes, pause budget, and two-sided gate targets from the active voice preset's `defaults.pacing` block — never hard-code numbers or copy thresholds into scripts.
4. Keep delivery notes (`direction` / `direction_en`, ≤ 120 chars) concise and meaning-focused (mood and pace only; omit long persona blocks that trigger voice drift).
5. Run the pronunciation pass against `packs/<channel>/language.yaml#pronunciation_fixes` and record any applied fixes.
6. Run `synth.py --dry-run` (resolving `tools/tts/` relative to the plugin/skill root) to verify request count (`1` request per reel in continuous mode, or the configured per-speaker strategy count — never unplanned single-line explosion) and confirm `post.tempo = 1.0` (no `atempo`).
7. Write `voice-plan.json` and `reviews/voice-director.json`.

## Hard rules

- **Natural pace (no speed-up):** `post.tempo` stays `1.0`. Never enable `atempo` or shorten turn gaps to squeeze a long script into a target runtime — shorten the script instead (`S4`).
- **One continuous take, cut only at sentence boundaries:** never plan a pause inside a sentence; consecutive same-speaker slices within one sentence keep the take continuous.
- **Fill turn gaps with the audio bed:** coordinate with `S10 sound-designer` so music/ambience carries smoothly across speaker-change gaps rather than leaving digital silence.
- **At most ONE designed hold per reel, <= 2 s**, placed only after a landing line or punchline.
- **Two-sided pacing gate:** rushed takes fail `S9g` just like slow ones.
- **Secrets hygiene:** refer to voices by pack keys; never print API keys or consent-bound identifiers.
