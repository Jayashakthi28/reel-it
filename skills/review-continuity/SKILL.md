---
name: review-continuity
description: "Audit a script against world-state.md, catalog.json, and character cards for canon conflicts, unangled repeats, callback opportunities, and role/register fidelity. Use for stage S5."
license: MIT
metadata:
  stage: S5
  reads_from_pack:
    - world-state.md
    - catalog.json
    - characters/
    - formats.yaml
    - lessons/review-continuity.md
---

# Review Continuity (S5 panel)

## Purpose

Maintain one continuous channel world: this script must agree with everything previously published and earn its place in `catalog.json`.

Everything channel-specific comes from the active pack (`packs/<channel>/`). Never edit `script.md` directly.

## Inputs

- `content/<pack>/reels/<reel-id>/script.md`
- `packs/<channel>/world-state.md`
- `packs/<channel>/catalog.json`
- `packs/<channel>/characters/*.yaml`

## Outputs

- `content/<pack>/reels/<reel-id>/reviews/review-continuity.json`

## References to read first

- `references/rubric.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/review-continuity.md` (if present)

## Procedure

1. Read `world-state.md` (locations, cast, running gags, learned-so-far, open threads), all `characters/*.yaml`, and recent `catalog.json` entries.
2. Check every canon touchpoint (identities, locations, prior knowledge, established gags/props). Any contradiction is blocking.
3. Check fact novelty vs. `catalog.json`: any already-taught fact must carry a new angle or explicit callback.
4. Check callback opportunities: flag natural missed callbacks as non-blocking defects with exact suggested lines; never force an awkward callback.
5. Check role and register fit against each speaker's character card.

## Hard rules

- `world-state.md` and `catalog.json` are the sole canon; if the script contradicts them, the script loses.
- Never invent canon or callbacks outside `world-state.md`.
- **Generator != reviewer:** must differ from `script-writer`'s model (`config/agents.yaml`).
