# engine/learning — the learning loop (distill + regress + promote)

How a human comment becomes a promoted lesson. Channel-neutral code;
everything per-channel (characters, register, domain, formats, golden cases,
which lessons may change) comes from the pack. Nothing here runs git;
promotion requires explicit project-owner approval.

```bash
node --experimental-strip-types engine/learning/distill.ts [--pack <name>] [--dry-run] [--launcher <kind>]
node --experimental-strip-types engine/learning/regress.ts <proposal-id|--baseline> [--pack <name>] [--launcher <kind>]
node --experimental-strip-types engine/learning/promote.ts <proposal-id> --approved-by "<name>"
```

Roots (`--project-root`, `--plugin-root`, `--content-root`, `--skills-dir`,
`--packs-dir`, `--agents-config`) work exactly as in `../pipeline/`; learning
outputs default to `<content-root>/learning`.

---

## Step by step: one comment → one promoted lesson

1. **Capture the comment, verbatim.** Save it as a dated markdown file in
   `feedback/` or `docs/feedback/` in the project (a pack may also carry
   `feedback/`). Quote exactly; note which reel/story it is about. Reviews are
   picked up automatically; no need to copy gate output.

2. **Distill.**

   - `--dry-run` writes only the composed prompt to
     `<content-root>/learning/<YYYY-MM-DD>-distiller-prompt.md`.
   - Normal mode launches ONE `distiller` agent through the configured engine
     launcher (manual by default: the prompt is printed for your own agent;
     model from the agents config `distiller` stage). The agent writes
     **`<content-root>/learning/<YYYY-MM-DD>-proposed-lessons.md`**.

   What the distiller receives (one prompt):
   - `skills/distiller/SKILL.md`, its skill + pack lessons, pack files it must read;
   - **all current lessons**: `skills/*/references/lessons.md`,
     `packs/<pack>/lessons/*.md` (character cards carry character-scope lessons);
   - **signals grouped by agent**, collected from:
     - every human feedback file (verbatim);
     - every `reviews/*.json` under the content root (verdict + scores + defects + fixes);
     - every `comprehension*.md` under the content root (verdict + evidence excerpt).
   - the required proposal output format below.

3. **Read + trim the proposals.** Keep proposals that are small,
   evidence-backed, not already in lessons, not contradicting existing lessons
   without saying so. Number ids `P1`, `P2`, … (a proposal block starts with
   `## P1`). Editing the proposal file is safe: regression reads what is on
   disk at run time. You may propose `change: remove` with the verbatim
   existing line instead of `change: add`.

   **Proposal format** (one block per proposal; field names are literal):

   ```markdown
   ## P1
   - scope: pack                       # core | pack | character
   - stage: review-listener            # agent whose lessons change
   - target file: packs/<pack>/lessons/review-listener.md   # logical path
   - change: add                       # add | remove (one exact line)
   - line: - **Rule.** <one small specific rule.> **Evidence.** <date, source.>
   - evidence: 2026-12-09 feedback/2026-12-09-....md "quoted evidence"   # dated + quotable
   - pack: <pack>                     # optional
   ```

   **Scope routing**: `core` → `skills/<stage>/references/lessons.md`, true for
   any channel; `pack` → `packs/<channel>/lessons/<stage>.md`, this channel's
   taste/register/domain; `character` → `packs/<channel>/characters/<id>.yaml`.
   Scope down when unsure. A `scope=core` proposal's regression eval runs
   against **every installed pack**'s golden set; `scope=pack` /
   `scope=character` runs the active pack; `regress --baseline` snapshots all
   installed packs. Case ids are prefixed `<pack>:` in multi-pack output.

4. **Regression eval.** First record a baseline of the current lessons, then
   test the proposal:

   ```bash
   node --experimental-strip-types engine/learning/regress.ts --baseline [--pack <pack>]
   node --experimental-strip-types engine/learning/regress.ts P1   [--pack <pack>]
   ```

   - Golden set: the path comes from the pack — `pack.yaml` may declare
     `golden_cases:` / `golden_path:`; otherwise `<pack>/golden/cases.yaml`.
     Schema per case (inputs resolve pack-relative first, e.g.
     `golden/inputs/good.md`):

     ```yaml
     - id: kg-example
       kind: known-good            # known-good | known-bad
       input: golden/inputs/good.md
       agent: review-listener      # agent under test
       expect:
         verdict: PASS
         min_scores: {understanding: 8}   # known-good; optional per-key minimum
       note: provenance
     - id: kb-example
       kind: known-bad
       input: golden/inputs/bad.md
       agent: review-listener
       expect:
         verdict: FAIL
         fail_on: register         # the axis X it must still fail on
       note: provenance
     ```

   - For each case the agent under test runs once. `--baseline` uses
     **current** lessons; `<proposal-id>` copies skills + packs to a temp dir
     and applies the proposal's single-line `add`/`remove` edit to a **temp
     copy** of the target file. The real lessons file is never edited; inputs
     are passed as files, never with any prior verdict.
   - Outputs: `<content-root>/learning/regress-baseline.json`,
     `regress-<id>.json` (full per-case results; printed as a table).
   - Regression needs a non-manual launcher (`command`/`paseo` via config or
     `--launcher`; tests use the fake launcher through the library API).

   **Pass rules** (a proposal is promotable only if `allGreen` is true):
   - *known-bad:* verdict FAIL (REVISE/DROP) **and** still fails on `fail_on`.
     **A known-bad case that starts passing blocks promotion.**
   - *known-good:* verdict PASS; `min_scores` (if listed) are met; **no score
     drops by more than 1 point on any score** vs the `regress-baseline.json`
     run for that case (when a baseline exists).

5. **Promote.** The project owner approves, then:

   ```bash
   node --experimental-strip-types engine/learning/promote.ts P1 --approved-by "<name>"
   ```

   Refused unless `regress-P1.json` is all-green **and** `--approved-by` names
   an approver. On success it applies the `add`/`remove` line edit to the
   target (logical paths resolve through the roots: `skills/...` in the
   plugin, `packs/...` in the project or the plugin's bundled example) and
   appends to **`promotions.md`**: date, proposal id + edit + target + source
   proposal file, evidence, regress file, approver. It does **not** run git;
   the coordinator commits (one promotion = one commit with its evidence, so a
   bad lesson is one revert away).

---

## Files

| File | Concern |
|---|---|
| `distill.ts` | distiller CLI + `runDistill`; signals → ONE prompt → `*-proposed-lessons.md`; `--dry-run` |
| `signals.ts` | collect + group signals by agent: feedback files, `reviews/*.json`, `comprehension*.md` |
| `proposals.ts` | parse + validate proposal blocks; `applyProposal` (exact single-line add/remove); `findProposal` |
| `golden.ts` | pack-driven golden file/input resolution + `cases.yaml` loader/validation |
| `regress.ts` | regression CLI + `runRegress`; per-case launch; known-good/known-bad checks; shadow temp copy |
| `promote.ts` | `promoteProposal`; refuses without all-green + approver; applies edit; appends `promotions.md` |
| `pipeline-config.ts` | shared engine config access for the learning loop |
| `util.ts` | logical paths, walk, slug, pack inference, args, dates |
| `tests/` | `node:test`, fake launcher, temp dirs; no network, no external binary |

## Run tests

```bash
node --test engine/
```
