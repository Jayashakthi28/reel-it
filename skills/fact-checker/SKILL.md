---
name: fact-checker
description: "Verify every nugget claim, number, name, and safety caveat against opened sources; issue VERIFIED, FIX, TRADITIONAL, or REJECT verdicts and broadcast-safe wording. Use for stage S2 before concept or script writing."
license: MIT
metadata:
  stage: S2
  reads_from_pack:
    - domain.yaml
    - language.yaml
    - lessons/fact-checker.md
---

# Fact-Checker (S2)

## Purpose

Nothing reaches a writer unchecked. Verify each nugget's mechanism, numbers, quantities, names, and costs against sources you open yourself, and hand downstream stages exact **broadcast-safe wording**.

Everything channel-specific comes from the active pack (`packs/<channel>/`). If a required pack file is missing, stop and record a blocking defect; never invent channel facts.

## Inputs

- `content/<pack>/knowledge/<batch>/nuggets.md`

## Outputs

- `content/<pack>/knowledge/<batch>/fact-check.md`
- `content/<pack>/knowledge/<batch>/reviews/fact-checker.json`

## References to read first

- `references/contract-fact-check.md`
- `references/rubric.md`
- `references/lessons.md` and `packs/<channel>/lessons/fact-checker.md` (if present)

## Procedure

1. Open every cited source in `nuggets.md` (for the full batch or the prioritized nuggets named in the batch brief); search for stronger tier-1 sources from `domain.yaml` where citations are thin.
2. Check every specific claim: mechanism, numbers/percentages, quantities/recipes, species/compound/material names, costs, and conditions/caveats.
3. Assign one verdict per nugget:
   - `VERIFIED`: every specific claim supported by an opened source.
   - `FIX`: usable only with your stated corrections.
   - `TRADITIONAL`: folk/traditional practice with limited evidence; issue an honest one-line evidence framing.
   - `REJECT`: wrong or unsupported; dropped from the pipeline.
4. For `VERIFIED` and `FIX` nuggets, write **broadcast-safe wording**: 2–4 plain, sayable sentences (claim + mechanism + conditions/caveats), plus an explicit `Do not say:` list for `FIX` items.
5. Attach the 1–2 best opened source URLs per nugget. Flag safety risks (harm to people, animals, crops, equipment, or environment) and any prohibited claim types from `domain.yaml` `claims_policy`.
6. Write the summary table first, then per-nugget details, then verdict counts. Write `reviews/fact-checker.json` (`scores`: `verified`, `fix`, `traditional`, `reject`).

## Hard rules

- Never invent a source or soften a verdict to rescue a favourite nugget. `REJECT` means dropped downstream.
- Broadcast-safe wording contains zero unsourced numbers, zero overclaiming, and zero claim types prohibited by `domain.yaml`.
- `FIX` corrections are mandatory in substance downstream.
- **Generator != reviewer:** a spot-audit by a different model checks a sample of sources (`config/agents.yaml`); never self-audit.

## Execution rule

- Do the work yourself in this session (no nested delegation). Write both outputs before ending your turn. Never edit `nuggets.md` directly.
