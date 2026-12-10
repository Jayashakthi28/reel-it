---
name: cover-designer
description: "Design a catchy 1080x1920 reel cover after reel review: craft 3 plain-word curiosity-gap hook variants (<=6 words, paid off by the reel), score and pick one, write cover-brief.json, render with Remotion Cover still, gate with check-cover, and require an independent reviewer model. Use after S12 reel review."
license: MIT
metadata:
  stage: S12a
  reads_from_pack:
    - pack.yaml
    - language.yaml
    - characters/
    - theme/cover.json
    - theme/theme.json
    - theme/inventory.json
    - lessons/cover-designer.md
---

# Cover Designer (Post-Review Cover Stage)

## Purpose

Turn a `PASS`-reviewed reel into a scroll-stopping **1080×1920** Instagram reel cover that works both in the Reels feed (9:16) and on the profile grid (**4:5** `1080×1350` and **1:1** `1080×1080` centre crops): big plain-word hook text (`≤ 6` words), expressive character pose(s), key prop, high contrast (`≥ 4.5:1`), and comic style consistent with the reel.

Everything channel-specific — language, plain-word rules, palette, fonts, characters, poses, and layout defaults — comes from the active pack (`packs/<channel>/`).

## Inputs

- `content/<pack>/reels/<reel-id>/script.json` + `script.md` (with the reel's **learn-new fact** and `S12` `reel-review.json` `PASS`)
- `packs/<channel>/language.yaml` (spoken register, `plain_words.everyday` / `never_use`)
- `packs/<channel>/theme/cover.json`, `theme.json`, `inventory.json`
- `packs/<channel>/characters/*.yaml` (character poses and visual traits)
- Optional: `renders/<reel-id>.mp4` (when choosing a rendered reel frame as the cover background)

## Outputs

- `content/<pack>/reels/<reel-id>/cover-brief.json` (contains all 3 scored variants, the selected cover spec, and layout/background parameters)
- Rendered cover PNG (`renders/<reel-id>-cover.png` or `out/cover.png` via `render:cover`)
- `content/<pack>/reels/<reel-id>/reviews/cover-designer.json` (generator run record)
- `content/<pack>/reels/<reel-id>/reviews/cover-review.json` (independent vision review by a **different model** than the generator)

## References to read first

- `references/rubric.md`
- `references/contract-cover-brief.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/cover-designer.md` (if present)

## Procedure

1. **Extract the payoff & learn-new anchor:** read `script.md` and `script.json` to identify the exact **learn-new takeaway**, the key visible prop (`theme/inventory.json`), and the most expressive character reaction in the reel. Never promise a twist, number, or claim that the reel does not pay off.
2. **Draft 3 distinct hook variants (`≤ 6` words each):**
   - Tie the hook directly to the reel's learn-new fact using a **curiosity gap** (open question, counter-intuitive contrast, or specific puzzle — never vague clickbait or generic "Wait till the end!").
   - Write in **plain everyday words of the pack's language** (`language.yaml#plain_words`); reject any word in `never_use` or technical jargon that needs a gloss.
   - Vary the angle and composition across the 3 variants (for example: `top-hook` duo, `hero-left` / `hero-right` character + large prop disc, `bottom-hook`, or `reel-frame` background using a crisp extracted frame from `renders/<reel-id>.mp4`).
3. **Score all 3 variants (`1–10` per criterion in `references/rubric.md`):**
   - `clarity_1s` — instantly readable in 1 second at phone profile-grid thumbnail size (`~110 px` wide)
   - `curiosity` — creates a real open loop without giving away the entire answer
   - `honesty` — 100% paid off by the reel's script and cleared facts
   - `brand_fit` — matches the pack's tone, characters, palette, and comic visual style
4. **Pick the winner & write `cover-brief.json`:** select the highest-scoring variant (provided `honesty >= 8` and `clarity_1s >= 7`), record all 3 variants + scores in `cover-brief.json`, and specify layout, character pose(s), prop, and background mode (`"theme"` or `"reel-frame"`).
   - If using `"reel-frame"`, extract a clean, un-blurred frame with `ffmpeg` (avoiding mid-transition frames or clipped captions) and pass `--frame-bg=<path>` or `background.frameSrc`.
5. **Render & run mechanical cover gate (`check-cover`):**
   ```bash
   npm --prefix <plugin_root>/templates/remotion-project run -s render:cover -- <reel-id> \
     --brief content/<pack>/reels/<reel-id>/cover-brief.json \
     --cover-theme packs/<channel>/theme/cover.json \
     --out renders/<reel-id>-cover.png
   npm --prefix <plugin_root>/templates/remotion-project run -s check-cover -- <reel-id> \
     --brief content/<pack>/reels/<reel-id>/cover-brief.json \
     --cover-theme packs/<channel>/theme/cover.json \
     --image renders/<reel-id>-cover.png \
     --json content/<pack>/reels/<reel-id>/reviews/cover-gate.json
   ```
   Verify with `--debug` during layout tuning that hook text and all character faces remain inside both the `1:1` (`1080×1080`) and `4:5` (`1080×1350`) centre crops.
6. **Independent vision review (`reviewer_model !== generator_model`):**
   - Hand `renders/<reel-id>-cover.png` (plus 1:1 and 4:5 crops, or a `--debug` render), `cover-brief.json`, `script.json`, and `reviews/cover-gate.json` to a **different vision-capable model** (`config/agents.yaml`).
   - The reviewer checks 1-second thumbnail legibility, facial expression clarity, crop safety, payoff honesty, and writes `reviews/cover-review.json` (`PASS` or `REVISE` with exact fixes).

## Hard rules

- **Generator != reviewer:** the model reviewing `cover.png` and scoring final approval in `reviews/cover-review.json` **must differ** from the model that wrote `cover-brief.json`.
- **≤ 6 words, plain language, zero clickbait:** every word must be plain in the pack's language (`language.yaml`) and honestly paid off by the reel.
- **Grid-safe mandatory:** hook text and main character face(s) must sit inside the `1:1` (`1080×1080`) and `4:5` (`1080×1350`) centre crops with **zero face/text overlap** and **WCAG contrast ratio ≥ 4.5:1**.
- **Never skip `check-cover`:** a cover cannot ship without a passing `check-cover` run and an independent `cover-review.json` `PASS`.
