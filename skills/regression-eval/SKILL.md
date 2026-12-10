---
name: regression-eval
description: "Run golden-set regression evaluation (S17) against proposed lessons in an isolated shadow copy, verify allGreen pass rules across packs, and gate human-approved promotion. Use after S16 distiller."
license: MIT
metadata:
  stage: S17
  reads_from_pack:
    - golden/cases.yaml
    - pack.yaml
---

# Regression Eval (S17)

## Purpose

Ensure a proposed lesson improves future output **without breaking what already works**. Replay every golden case (`known-good` and `known-bad`) in an isolated shadow copy before any lesson edit touches the live repository.

## Inputs

- `content/<pack>/learning/<YYYY-MM-DD>-proposed-lessons.md` (proposal `P1`, `P2`, …)
- `packs/<pack>/golden/cases.yaml` (for `scope=pack` / `character`, or **every** installed pack's `golden/cases.yaml` when `scope=core`)
- Optional baseline: `content/<pack>/learning/regress-baseline.json`

## Outputs

- `content/<pack>/learning/regress-baseline.json` (on `--baseline`)
- `content/<pack>/learning/regress-<proposal-id>.json`
- On approved promotion: target lessons file updated + `content/<pack>/learning/promotions.md` appended

## References to read first

- `references/eval-rules.md`
- `references/lessons.md`

## Procedure

1. Resolve `<plugin_root>` (`${CLAUDE_PLUGIN_ROOT}` in Claude Code, or two directories above this `SKILL.md`).
2. **Baseline (if missing or stale):**
   ```bash
   node --experimental-strip-types <plugin_root>/engine/learning/regress.ts --baseline --pack <pack>
   ```
3. **Evaluate proposal `P<n>` in shadow copy:**
   ```bash
   node --experimental-strip-types <plugin_root>/engine/learning/regress.ts P<n> --pack <pack>
   ```
   The runner copies the repository to a temporary directory, applies the single-line `add`/`remove` edit to the temp copy only, runs each golden case **without** revealing expected verdicts/notes to the agent under test, and writes `regress-P<n>.json`.
4. **Check `allGreen`:**
   - Every `known-good` case must `PASS`, meet `min_scores`, and not drop by `> 1` point vs. `regress-baseline.json`.
   - Every `known-bad` case must `FAIL` (`REVISE` / `DROP`) **and** still fail on its named `fail_on` axis.
5. **Human-approved promotion:** present `regress-P<n>.json` and the exact diff to the project owner. Only after explicit approval, run:
   ```bash
   node --experimental-strip-types <plugin_root>/engine/learning/promote.ts P<n> --approved-by "<approver-name>"
   ```

## Hard rules

- Never edit live `lessons.md` files during evaluation; always run in the isolated shadow copy.
- Never leak `cases.yaml` `expect` or `note` fields into the agent prompt during evaluation.
- Never promote without `allGreen === true` **and** explicit `--approved-by` human sign-off.
- Do not run `git commit` inside the automated runner; the human/coordinator commits promotions cleanly so each promoted lesson is one revert away.
