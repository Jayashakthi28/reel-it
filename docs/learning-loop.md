# Learning loop (S16 → S17 → promotion)

`reel-it` improves its own stage instructions over time **without silent drift**. Every change is proposed from quoted evidence, regression-tested against golden cases across installed packs, and promoted only after explicit human approval.

## 1. Lesson scoping

Every lesson carries a dated evidence line (`YYYY-MM-DD`) and one of three scopes:

| Scope | Target file | What belongs here |
|---|---|---|
| `core` | `skills/<stage>/references/lessons.md` | Generic craft rules true for **every** channel (e.g., *"Every practice shown must state its reason in the same or next line"*) |
| `pack` | `packs/<channel>/lessons/<stage>.md` | Channel taste, register, domain specifics (e.g., *"Use conversational kitchen idioms, never textbook jargon"*) |
| `character` | `packs/<channel>/characters/<id>.yaml` | Traits, catchphrases, or register bounds for one character |

When unsure, **scope down** (`character` or `pack` before `core`). Core changes affect every pack and are therefore tested against every installed pack's golden set.

## 2. Step-by-step flow

### Step 1 — Capture signals
The distiller collects signals from:
- Human feedback files (`packs/<pack>/feedback/*.md` or `docs/feedback/*.md`, quoted verbatim)
- Every `reviews/*.json` and `reel-review.json` defect/score under `content/<pack>/`
- Every `comprehension*.md` blind retelling report under `content/<pack>/`
- *(Roadmap S15)* Engagement digests (views, likes, comments, saves, shares)

### Step 2 — Distill proposals (`S16 distiller`)
Run `engine/learning/distill.ts` (or invoke the `distiller` skill / `/reel-it:learn`):
```bash
node --experimental-strip-types engine/learning/distill.ts --pack <pack> [--dry-run]
```
The distiller groups signals by owning stage and writes `content/<pack>/learning/<YYYY-MM-DD>-proposed-lessons.md` containing small, single-line `add` or `remove` proposal blocks (`## P1`, `## P2`, …), each with `scope`, `stage`, `target file`, `change`, `line`, and dated `evidence`. **The distiller proposes only — it never edits a lessons file directly.**

### Step 3 — Regression eval (`S17 regression-eval`)
Before any proposal can be promoted, test a baseline and then test the proposal in an isolated temp copy (shadow repo):
```bash
node --experimental-strip-types engine/learning/regress.ts --baseline --pack <pack>
node --experimental-strip-types engine/learning/regress.ts P1 --pack <pack>
```
- **Scope = `pack` or `character`:** runs against the active pack's `golden/cases.yaml`.
- **Scope = `core`:** runs against **every** installed pack's `golden/cases.yaml`.

Pass criteria (`allGreen === true`):
- **`known-good` cases:** must `PASS`, meet every listed `min_scores`, and drop by no more than `1` point on any score compared to `regress-baseline.json`.
- **`known-bad` cases:** must `FAIL` (`REVISE` / `DROP`) **and** still fail on their named `fail_on` axis. A known-bad case that starts passing blocks promotion.

### Step 4 — Human approval & promotion
Once `regress-<id>.json` reports `allGreen: true`, a human reviewer approves the change and runs:
```bash
node --experimental-strip-types engine/learning/promote.ts P1 --approved-by "<name>"
```
`promote.ts` refuses to run unless `allGreen === true` and `--approved-by` is provided. It applies the single-line edit to the target lessons file and appends an audit record to `content/<pack>/learning/promotions.md`. Each promotion is committed cleanly in git so any bad lesson can be reverted in one commit.
