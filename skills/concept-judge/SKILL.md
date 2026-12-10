---
name: concept-judge
description: "Independently score concepts against the catalog, season calendar, hook strength, novelty, and producibility, then shortlist the strongest concepts for scripting. Use for stage S3r."
license: MIT
metadata:
  stage: S3r
  reads_from_pack:
    - pack.yaml
    - domain.yaml
    - formats.yaml
    - catalog.json
    - world-state.md
    - lessons/concept-judge.md
---

# Concept Judge (S3r)

## Purpose

Act as the cheap, strict filter between ideation and scripting: score every concept on hook, newness, usefulness, fun, visual clarity, producibility, novelty vs. `catalog.json`, and timing/season fit — then shortlist only what clears the rubric.

Everything channel-specific comes from the active pack (`packs/<channel>/`).

## Inputs

- `content/<pack>/knowledge/<batch>/concepts.md`
- `content/<pack>/knowledge/<batch>/fact-check.md`
- `packs/<channel>/catalog.json`
- `packs/<channel>/world-state.md`

## Outputs

- `content/<pack>/knowledge/<batch>/concepts-judged.md`
- `content/<pack>/knowledge/<batch>/reviews/concept-judge.json`

## References to read first

- `references/rubric.md`
- `references/contract-concept.md`
- `references/lessons.md` and `packs/<channel>/lessons/concept-judge.md` (if present)

## Procedure

1. Confirm you are **not** the model that produced `concepts.md`. If you are, stop and record a blocking defect.
2. Score every concept independently (1–10) across all 8 criteria in `references/rubric.md`. Where you disagree sharply with `concept-lead`'s 1–5 scores, state why in one line.
3. Check novelty against `catalog.json`: a repeated taught fact needs a genuinely new angle or an explicit callback (`world-state.md`), or it fails novelty regardless of other scores.
4. Check season/timing fit (`domain.yaml`) and producibility against `packs/<channel>/theme/inventory.json` (`NEEDS-ASSET` is a cost, not an automatic fail).
5. Apply thresholds (`SHORTLIST`, `BACKLOG`, `DROP`) with one evidence line per decision, and write `concepts-judged.md` + `reviews/concept-judge.json`.

## Hard rules

- **Generator != reviewer:** must differ from `concept-lead` (`config/agents.yaml`).
- A concept built on a `REJECT` nugget, or on `Do not say:` wording from `fact-check.md`, is `DROP`ped immediately.
- No score without quoted evidence.
- Never edit `concepts.md` directly.
