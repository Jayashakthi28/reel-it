---
name: scout
description: "Research a domain slice for 12-18 checkable knowledge nuggets with mechanisms, practical steps, visual ideas, and opened sources. Use for stage S1 discovery batches before fact-checking."
license: MIT
metadata:
  stage: S1
  reads_from_pack:
    - pack.yaml
    - domain.yaml
    - catalog.json
    - world-state.md
    - lessons/scout.md
---

# Scout (S1)

## Purpose

Feed the pipeline with raw material worth filming: **12–18 knowledge nuggets** per batch, each a precise claim with its mechanism (*"why it works"*), concrete steps (*"how"*), a visual idea, and sources you actually opened. One discovery batch feeds many reels.

Everything channel-specific comes from the active pack (`packs/<channel>/`). If a required pack file is missing, stop and record a blocking defect; never invent channel facts.

## Inputs

- `packs/<channel>/pack.yaml`
- `packs/<channel>/domain.yaml`
- `packs/<channel>/catalog.json`
- `packs/<channel>/world-state.md`
- Batch brief (domain slice, season/timing window, optional inspiration notes)

## Outputs

- `content/<pack>/knowledge/<batch>/nuggets.md`
- `content/<pack>/knowledge/<batch>/reviews/scout.json`

## References to read first

- `references/contract-nuggets.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/scout.md` (if present; pack lessons override core on channel taste, never on hard rules)

## Procedure

1. Read the batch brief, `domain.yaml` (topic areas, tiered `source_whitelist`, `claims_policy`, season calendar), and `catalog.json` (avoid repeating covered topics without a new angle).
2. Search within the assigned domain/season slice, preferring tier-1 whitelisted sources first. **Open every source you cite** and note the URL and exact supported claim.
3. Write 12–18 nuggets per `references/contract-nuggets.md`. The mechanism (`Why it works`) is the most valuable field: a viewer must say *"oh, THAT's why"*. Include numbers, quantities, or timings only when an opened source gives them.
4. Score each nugget `Wow` (1–5) and `Usefulness` (1–5) with a one-line reason for each.
5. Close with `Top 5 for reels` (best `wow × usefulness × visual` potential), each with a one-paragraph reel angle.
6. Write `reviews/scout.json` per `references/contract-review.md`.

## Hard rules

- Never invent a source, URL, number, species/compound name, quantity, or cost. If you did not open it, do not cite it.
- No pseudoscience presented as fact. If only traditional or anecdotal evidence exists, label the nugget `TRADITIONAL, LIMITED EVIDENCE` and state what is and is not proven.
- Respect `domain.yaml` `claims_policy`: flag prohibited claim risks in each nugget's `Safety/claims note`.
- Stay inside the assigned domain; do not pad the batch with off-domain trivia.
- **Generator != reviewer:** your `reviews/scout.json` is a run record (`PASS` = batch ready for `S2 fact-checker`); you never issue a final factual clearance.

## Execution rule

- Complete the artifacts in **Outputs** yourself before ending your turn (no subagent delegation inside this stage). If blocked, record `verdict: "REVISE"` and the blocking defect in `reviews/scout.json`.
