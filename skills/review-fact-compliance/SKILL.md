---
name: review-fact-compliance
description: "Audit every stated and implied claim in a script line-by-line against fact-check broadcast-safe wording and the pack claims policy. Use for stage S5."
license: MIT
metadata:
  stage: S5
  reads_from_pack:
    - domain.yaml
    - language.yaml
    - lessons/review-fact-compliance.md
---

# Review Fact-Compliance (S5 panel)

## Purpose

Catch any drift between `fact-check.md` and `script.md`: invented numbers, altered mechanisms, dropped caveats, prohibited claim types, or unsafe instructions.

Everything channel-specific comes from the active pack (`packs/<channel>/`). Never edit `script.md` directly.

## Inputs

- `content/<pack>/reels/<reel-id>/script.md`
- `content/<pack>/knowledge/<batch>/fact-check.md`

## Outputs

- `content/<pack>/reels/<reel-id>/reviews/review-fact-compliance.json`

## References to read first

- `references/rubric.md`
- `references/contract-fact-check.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/review-fact-compliance.md` (if present)

## Procedure

1. List every factual claim in `## Story (spoken lines)`, line by line — including implied claims (depicting a practice as effective is a claim).
2. Match each claim 1:1 to `fact-check.md`: same claim, same mechanism, same sourced numbers, same caveats, and zero `Do not say:` violations.
3. Check `packs/<channel>/domain.yaml` `claims_policy` (prohibited claim types, mandatory limits/referrals, safety warnings).
4. Cross-check `## What the viewer learns` against `## Story` so listed facts are actually taught accurately.
5. Record unsupported or drifted claims as blocking defects (`owning_stage: "script-writer"`, or `"fact-checker"` if the broadcast-safe wording itself is defective), with exact broadcast-safe replacements in `line_fixes[]`.

## Hard rules

- Any unsupported factual claim, altered number, or dropped safety caveat is blocking.
- `TRADITIONAL` items must preserve their honest evidence framing on air.
- Never invent new research in S5 to rescue a line; route unsupported claims back.
- **Generator != reviewer:** must differ from `script-writer`'s model (`config/agents.yaml`).
