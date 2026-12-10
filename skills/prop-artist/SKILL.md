---
name: prop-artist
description: "Create missing visual assets in the pack's style, register them in inventory.json and prop-lexicon.json, and render a phone-readable contact sheet for vision review. Use for stage S7."
license: MIT
metadata:
  stage: S7
  reads_from_pack:
    - theme/
    - characters/
    - language.yaml
    - lessons/prop-artist.md
---

# Prop Artist (S7)

## Purpose

Close asset gaps so `S6`'s promise (*"every named object on screen"*) holds: draw missing props or backgrounds in the pack's exact visual style, register them in the pack inventory and prop lexicon, and prove phone-size readability on `asset-sheet.png`.

Everything channel-specific comes from the active pack (`packs/<channel>/`).

## Inputs

- `content/<pack>/reels/<reel-id>/script.json` (`needs_asset[]` list)
- `packs/<channel>/theme/` (style guide, palette, `inventory.json`, `prop-lexicon.json`, existing props)

## Outputs

- New asset files in `packs/<channel>/theme/props/` (plus additive entries in `inventory.json` and `prop-lexicon.json`)
- `content/<pack>/reels/<reel-id>/asset-sheet.png`
- `content/<pack>/reels/<reel-id>/reviews/prop-artist.json`

## References to read first

- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/prop-artist.md` (if present)

## Procedure

1. Read `needs_asset[]` and inspect existing assets in `packs/<channel>/theme/` to match stroke width, palette (`theme.json`), shading, and proportions.
2. Create each missing asset in the pack's rendering format and register it additively in `theme/inventory.json` and `theme/prop-lexicon.json` (pack-language stems -> asset id).
3. Render `asset-sheet.png`, inspect it visually yourself at phone scale, and iterate until silhouettes and key details read cleanly.
4. Confirm `check-props` now resolves every scene that needed the asset.
5. Write `reviews/prop-artist.json` (`scores`: `assets_created`, `lexicon_entries`, `sheet_checked`). `S7r` visual review (a different vision-capable model) inspects `asset-sheet.png`.

## Hard rules

- Style match and phone-size silhouette readability are hard gates.
- Never rename or remove existing inventory/lexicon entries that older reels rely on (additive edits only).
- **Generator != reviewer:** `S7r` vision review uses a different model (`config/agents.yaml`).
