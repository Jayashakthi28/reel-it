---
description: "Distill feedback and review signals into scoped lesson proposals and run golden regression eval (S16 -> S17)."
argument-hint: "[--pack <pack>] [--feedback <path>] [--promote <proposal-id> --approved-by <name>]"
---

Run the `reel-it` gated learning loop (`S16` + `S17`):

1. Read `${CLAUDE_PLUGIN_ROOT}/skills/distiller/SKILL.md` and `${CLAUDE_PLUGIN_ROOT}/skills/regression-eval/SKILL.md`.
2. If new owner feedback was provided inline, save it verbatim as a dated file `packs/<pack>/feedback/<YYYY-MM-DD>-<slug>.md` (never paraphrase).
3. Run `S16 distiller`:
   ```bash
   node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/engine/learning/distill.ts" --pack "<pack>"
   ```
   Review the generated `content/<pack>/learning/<YYYY-MM-DD>-proposed-lessons.md` (`P1`, `P2`, …).
4. Run `S17 regression-eval` in an isolated shadow copy (baseline + each proposal):
   ```bash
   node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/engine/learning/regress.ts" --baseline --pack "<pack>"
   node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/engine/learning/regress.ts" P1 --pack "<pack>"
   ```
5. Present `regress-P1.json` (`allGreen`, per-case scores, and exact proposed line edit) to the user. Only after explicit human approval (`--approved-by`), run `promote.ts` — never auto-promote without sign-off.
