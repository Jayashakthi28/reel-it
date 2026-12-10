# 0007 — Cover designer stage (`S12a`): Remotion still, grid-crop gate, and independent cover review

- **Status:** Proposed
- **Date:** 2026-12-11
- **Deciders:** project owner (requested), F1 cover-designer agent
- **Refines:** 0002 (staged content pipeline with review gates and reusable channel packs)

## Context

Instagram Reels display at `9:16` (`1080×1920`) in the Reels feed, `4:5` (`1080×1350`) in the profile grid, and `1:1` (`1080×1080`) in square centre thumbnails. Generating a cover ad-hoc from a random video frame either crops heads/captions on the profile grid or produces illegible thumbnail text. At the same time, clickbait hooks that the reel does not pay off hurt retention and trust.

## Decision

1. **Add post-review cover stage (`S12a cover-designer`)** running after `S12` (`reel-reviewer` `PASS`) and before `S13` (human review).
2. **Pack-driven Remotion still composition (`Cover` in `templates/remotion-project`):**
   - Renders a `1080×1920` cover PNG from `script.json`, `packs/<channel>/theme/cover.json`, and `cover-brief.json` (or defaults derived from `script.json`), supporting both pack SVG backgrounds (`"theme"`) and extracted reel frames (`"reel-frame"`).
   - Shared pure-TypeScript layout math (`src/lib/cover.ts`) places the hook card, expressive character faces, and key prop inside the `1:1` (`1080×1080`) and `4:5` (`1080×1350`) centre crops, with an optional `--debug` crop/box overlay.
3. **Mechanical gate (`check-cover`):** fails the build unless hook length `<= 6` words, hook + faces stay inside the `1:1` and `4:5` grid-safe bounds, hook font size `>= minGlyphPx`, WCAG 2.1 contrast ratio `>= 4.5` for text vs backing, zero text/face overlap, and the output PNG is `1080×1920` within file-size limits.
4. **3-variant scoring + `reviewer_model !== generator_model`:** `skills/cover-designer` drafts 3 plain-word curiosity-gap variants tied to the reel's learn-new fact, scores them on `clarity_1s`, `curiosity`, `honesty`, and `brand_fit`, writes `cover-brief.json`, and hands the rendered PNG + grid crops to a different vision-capable model (`reviews/cover-review.json`).

## Options considered

- **Option A — Extract a raw frame from `reel.mp4` with ffmpeg only:** zero layout control, small dialogue captions remain visible, heads or text frequently get clipped by 1:1 / 4:5 profile-grid crops.
- **Option B — Remotion `Cover` still + `cover.json` theme defaults + `check-cover` gate (chosen):** keeps comic character/prop fidelity, enforces contrast and 1:1/4:5 grid crops in code, and still allows an extracted reel frame as an optional background layer.

## Consequences

- **Positive:** every reel ships with a thumbnail-legible, grid-safe, honest cover and deterministic geometry/contrast verification.
- **Negative:** adds one still render and one independent vision review call per reel after `S12`.

## Links

- `skills/cover-designer/SKILL.md`
- `packs/example/theme/cover.json`
- `templates/remotion-project/src/Cover.tsx`
- `templates/remotion-project/scripts/check-cover.mts`
