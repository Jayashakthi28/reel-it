# Contract: review.json (every stage)

**Producer:** every stage agent · **Consumers:** the runner, the next stage, the distiller (S16)
**Paths:** `content/<pack>/reels/<reel-id>/reviews/<stage>.json`; batch stages: `content/<pack>/knowledge/<batch>/reviews/<stage>.json`; final panel: `content/<pack>/reels/<reel-id>/reel-review.json`

Every stage writes one `review.json` per run. It is the interface between stages and the evidence base for the learning loop — so it must be factual, quotable, and complete even when the verdict is bad.

## Schema

| Field | Type | Rule |
|---|---|---|
| `stage` | string | Stage id, e.g. `"S1"`, `"S5"`, `"S3r"`, `"S12"` |
| `artifact` | string | Path to the artifact this review covers |
| `reviewer_model` | string | Model that produced the reviewed work or the gate verdict (state which in `summary`) |
| `round` | integer >= 1 | Increment on every redo of the same artifact |
| `scores` | object | Stage/rubric-specific numeric scores; counts allowed |
| `verdict` | enum | `PASS` · `REVISE` · `DROP` (generator stages: `PASS` = artifact complete/ready for review; reviewer stages: rubric verdict) |
| `line_fixes[]` | array | `{line_ref, current, replacement, reason}` — exact rewrites, in the pack's spoken register for spoken lines; never general advice |
| `defects[]` | array | `{id, severity: "blocking"\|"non_blocking", owning_stage, location, evidence, message}` — `owning_stage` is the stage that must fix it, `location` is a line ref / timecode / frame, `evidence` is a quote |
| `tokens` | object | `{input, output, total}` from the runner/session ledger, or `null` values — never invented |
| `cost` | object | `{currency, amount, source}` or `null` — never invented |
| `created_at` | string | Date, `YYYY-MM-DD` |
| `summary` | string | Two or three sentences: what was checked and what the verdict rests on |

## Rules

- **Generator != reviewer:** a reviewer stage's model must differ from the generator's (`config/agents.yaml`). A generator's own `review.json` is a run record, not a gate pass.
- Fix `blocking` defects first; `REVISE` allows at most 3 rounds before `DROP`.
- Defects are routed by `owning_stage` — reviewers never edit another stage's artifact directly.
