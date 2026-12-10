---
name: concept-lead
description: "Turn fact-checked nuggets into 8-12 ranked reel concepts using enabled pack formats, hooks, 2-4 fact units, beat outlines, and prop inventories. Use for stage S3 after fact-checking."
license: MIT
metadata:
  stage: S3
  reads_from_pack:
    - pack.yaml
    - domain.yaml
    - formats.yaml
    - catalog.json
    - world-state.md
    - characters/
    - language.yaml
    - lessons/concept-lead.md
---

# Concept Lead (S3)

## Purpose

Decide what is worth filming before anyone writes a script: **8–12 ranked concepts** built only from fact-checked nuggets, each teaching 2–4 fact units with a scroll-stopping hook and an honest producibility picture.

Everything channel-specific comes from the active pack (`packs/<channel>/`). If a required pack file is missing, stop and record a blocking defect; never invent channel facts.

## Inputs

- `content/<pack>/knowledge/<batch>/fact-check.md`
- `content/<pack>/knowledge/<batch>/nuggets.md`
- `packs/<channel>/catalog.json`
- `packs/<channel>/world-state.md`

## Outputs

- `content/<pack>/knowledge/<batch>/concepts.md`
- `content/<pack>/knowledge/<batch>/reviews/concept-lead.json`

## References to read first

- `references/contract-concept.md`
- `references/format-overview.md` and the enabled `references/format-*.md` files
- `references/lessons.md` and `packs/<channel>/lessons/concept-lead.md` (if present)

## Procedure

1. Read `fact-check.md` verdicts first. Build only on `VERIFIED` / `FIX` nuggets using their broadcast-safe wording; use `TRADITIONAL` nuggets only with their honest evidence framing; never use `REJECT` nuggets.
2. Read `catalog.json` and `world-state.md`: avoid repeating a taught fact without a genuinely new angle, and note natural callback opportunities.
3. For each concept, choose an enabled format from `packs/<channel>/formats.yaml` and follow its beat structure (roles, not names).
4. Write the hook as the first 3 seconds: spoken line in the pack's register (`language.yaml`) + visual opening on a concrete object with a number or an action in progress.
5. List 2–4 fact units (`claim -> why it works -> what to do`), each tied to a nugget id and fact-check item, marked `NEW` or `KNOWN`.
6. List every on-screen object/prop and mark anything missing from `packs/<channel>/theme/inventory.json` as `NEEDS-ASSET`. Score 1–5 (`hook`, `newness`, `usefulness`, `fun`, `visual`, `producibility`), state the save/share reason, single ask type, and top risk.
7. Rank all concepts and recommend a Top 3 with format/topic variety. Write `reviews/concept-lead.json`.

## Hard rules

- Concepts only — no scripts beyond the hook line.
- Every fact unit must cite a fact-check item and include both its mechanism and a concrete "what to do".
- Length follows `packs/<channel>/formats.yaml`; longer is allowed only when the fact units earn it.
- **Generator != reviewer:** `S3r concept-judge` must run on a different model (`config/agents.yaml`).

## Execution rule

- Do the work yourself in this session (no nested delegation). Write both outputs before ending your turn.
