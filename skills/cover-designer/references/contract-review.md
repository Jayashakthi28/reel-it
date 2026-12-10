# Contract: review.json (every stage)

**Producer:** every stage agent · **Consumers:** the runner, the next stage, the distiller (S16)
**Paths:** `content/<pack>/reels/<reel-id>/reviews/cover-designer.json` (generator run record), `content/<pack>/reels/<reel-id>/reviews/cover-review.json` (independent reviewer verdict)

Every stage writes one `review.json` per run. It is the interface between stages and the evidence base for the learning loop — so it must be factual, quotable, and complete even when the verdict is bad.

## Schema

| Field | Type | Rule |
|---|---|---|
| `stage` | string | Stage id, e.g. `"S12a"` |
| `artifact` | string | Path to the artifact this review covers (`cover-brief.json` / `renders/<reel-id>-cover.png`) |
| `reviewer_model` | string | Model that produced the reviewed work or the gate verdict (state which in `summary`) |
| `round` | integer >= 1 | Increment on every redo of the same artifact |
| `scores` | object | `{ clarity_1s, curiosity, honesty, brand_fit }` (1–10) |
| `verdict` | enum | `PASS` · `REVISE` · `DROP` |
| `line_fixes[]` | array | `{line_ref, current, replacement, reason}` — exact rewrites for `cover-brief.json` fields |
| `defects[]` | array | `{id, severity: "blocking"\|"non_blocking", owning_stage, location, evidence, message}` |
| `tokens` | object | `{input, output, total}` from the runner/session ledger, or `null` values — never invented |
| `cost` | object | `{currency, amount, source}` or `null` — never invented |
| `created_at` | string | Date, `YYYY-MM-DD` |
| `summary` | string | Two or three sentences: what was checked and what the verdict rests on |

## Rules

- **Generator != reviewer:** `reviews/cover-review.json` must come from a different model than the generator that authored `cover-brief.json`.
- Fix `blocking` defects first; at most 3 revision rounds.
