---
name: sound-designer
description: "Plan and build the audio mix (ambience, prop/transition SFX, music bed ducking, room tone, and -14 LUFS mastering) from script.json and pack sound config. Use for stage S10."
license: MIT
metadata:
  stage: S10
  reads_from_pack:
    - sound/
    - pack.yaml
    - lessons/sound-designer.md
---

# Sound Designer (S10)

## Purpose

Turn `dialogue.wav`, `timing.json`, and `script.json` cues into a cohesive mix (`sound-plan.json` and `voice/narration-mix.wav`): smooth ambience across scenes, ducked music beds under speech, punchy SFX on prop entrances/bursts/transitions, zero digital silence holes, and broadcast loudness (−14 LUFS integrated, −1 dBTP).

Everything channel-specific (music bed selection by emotion, background ambience map, custom prop SFX) comes from `packs/<channel>/sound/`.

## Inputs

- `content/<pack>/reels/<reel-id>/script.json`
- `content/<pack>/reels/<reel-id>/voice/dialogue.wav`
- `content/<pack>/reels/<reel-id>/voice/timing.json`
- `packs/<channel>/sound/sound-design.json` (and cue manifests)

## Outputs

- `content/<pack>/reels/<reel-id>/sound-plan.json`
- `content/<pack>/reels/<reel-id>/voice/narration-mix.wav`
- `content/<pack>/reels/<reel-id>/reviews/sound-designer.json`

## References to read first

- `references/sound-rules.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/sound-designer.md` (if present)

## Procedure

1. Resolve pack sound config (`packs/<channel>/sound/sound-design.json`) merged over renderer/mixer defaults.
2. Verify every cue referenced by `script.json` (`meta.music`, scene `audio.sfx`, `audio.ambience`) exists in the available cue manifests (`manifest.sfx.json` / `manifest.music.json`). Missing cues are flagged, never invented.
3. Run the mix planner (`tools/tts/mix.py`, resolving `tools/tts/` relative to the plugin/skill root) passing `--audio-dir` and `--sound-design` for the active pack.
4. Verify no digital silence holes exist in turn gaps or designed holds: the music bed and room-tone/ambience fill every pause cleanly, ducked under speech (`0.15 s` attack, `0.4 s` release).
5. Confirm master loudness targets (−14 LUFS integrated, −1.0 dBTP true peak) and write `sound-plan.json` + `reviews/sound-designer.json`.

## Hard rules

- **No digital silence:** every turn gap and pause must carry room tone, ambience, or music bed.
- **Duck under every spoken word:** dialogue sits at `0 dB`; music never fights the voice.
- **Cue discipline:** 1–3 deliberate SFX/music hints per reel; end sting lands on the end card.
- **Missing cues fail loudly or skip with explicit warning:** never fabricate audio files.
