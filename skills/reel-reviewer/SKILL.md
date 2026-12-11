---
name: reel-reviewer
description: "Final multimodal review of a rendered reel: inspect contact sheets visually, audit audio watch-through and pacing.py measurements, verify retention/CTA rules, and route defects to owning stages. Use for stage S12."
license: MIT
metadata:
  stage: S12
  reads_from_pack:
    - pack.yaml
    - theme/
    - world-state.md
    - lessons/reel-reviewer.md
---

# Reel Reviewer (S12)

## Purpose

Watch and audit the finished render as both a first-time viewer and a QA engineer: does the picture match the spoken line at every frame, does the audio hold together cleanly, do mechanical and pacing checks pass, and when anything fails, which stage owns the fix?

Everything channel-specific comes from the active pack (`packs/<channel>/`).

## Inputs

- Rendered video (`renders/<reel-id>.mp4`)
- `content/<pack>/reels/<reel-id>/script.md`
- `content/<pack>/reels/<reel-id>/script.json`
- `content/<pack>/reels/<reel-id>/contact-sheet.png` + speaker-change tiles
- Mechanical gate reports + `voice/timing.json`
- The pack's `acceptance:` block (the prompt quotes it) — **these are the numbers**, not the ones in this skill

## Outputs

- `content/<pack>/reels/<reel-id>/reel-review.json`

## References to read first

- `references/rubric.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/reel-reviewer.md` (if present)

## Procedure

1. **Independence check:** confirm your model differs from the `script-writer`, `scene-director`, and `voice-producer` models (`config/agents.yaml`). If not, stop and record a blocking defect.
2. **Visual pass (vision required):** inspect `contact-sheet.png` and speaker-change tiles frame by frame. Verify picture matches narration, every named object is visible, no text clipping or character overlap, smooth speaker changes (no flicker/ghosting), and pack theme consistency (`theme/theme.json`).
3. **Watch-through & pacing pass:** run `tools/measure/pacing.py` (resolved relative to `<plugin_root>`):
   ```bash
   python3 <plugin_root>/tools/measure/pacing.py <render.mp4> \
     --script content/<pack>/reels/<reel-id>/script.json \
     --lang-config packs/<channel>/language.yaml \
     --json content/<pack>/reels/<reel-id>/reviews/pacing.json
   ```
   Then judge every measured value against **the pack's `acceptance:` block quoted in this prompt** —
   speech fill, longest pause, designed holds, visible-change interval, distinct setups, words per
   second and turns per minute as the pack declares them. Do not substitute a number from memory or
   from a reference reel; if the pack declares no acceptance block, say so and use the rubric's
   fallback bands, marked as fallbacks. Remember the **two-sided rule**: rushed delivery fails just
   like slow delivery — never recommend speed-up (`atempo`) or shortening native turn gaps.
4. **Mechanical pass:** review `S6g`, `S9g`, `S10`, and `S11` (`check-continuity`, loudness, bounds, props) gate outputs without re-running paid/quota stages.
5. **Retention audit (`RA-1`–`RA-16`, defined in `skills/scene-director/SKILL.md`) & CTA timestamps:** verify hook channels by 1.5 s, hard cuts only at speaker change or designed pause, CTA visible while spoken, and **exactly 1 spoken ask** after the payoff and a `>= 0.5 s` hold (no follow ask inside the reel). Record every ask timestamp and percentage of runtime.
6. Route every defect in `reel-review.json` (`defects[]`) to its `owning_stage` (`script-writer`, `scene-director`, `prop-artist`, `voice-director`, `sound-designer`, `renderer`) with exact timecode/frame evidence.

## Hard rules

- **Vision is mandatory:** a text-only pass is not a visual review; if you cannot view images, stop and record a blocking defect.
- **Route, never fix:** never modify `script.md`, `script.json`, or renders yourself.
- **Generator != reviewer:** never review your own generation.
- **Numbers come from the pack:** every threshold you apply is quoted from the pack's `acceptance:` block. A fixed number elsewhere in this skill or in a rubric is a fallback, and you say so when you use it.
- **A render is not deliverable without PASS:** a `REVISE` render with open blocking defects is never described as ready to publish, whatever the surrounding stages say.
- Never invent measurements (`pacing.py` / `timing.json` / contact sheet only).
