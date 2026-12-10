# Contract: caption artifacts (S12c)

**Producer:** `caption-writer` (writer model) + different-model reviewer · **Consumers:** the human publisher at S13, the planned publisher (S14), the distiller (S16)
**Paths:** `content/<pack>/reels/<reel-id>/caption.txt`; review record: `content/<pack>/reels/<reel-id>/reviews/caption-writer.json`

## `caption.txt`

The picked variant, verbatim: plain text, no markdown, no quotes, no variant labels. First line is the hook (≤125 chars). This file — not any `post.caption` stub inside `script.json` — is the publish-ready post caption. Legacy `script.json` `post.caption` / `post.hashtags` fields, when present, are inputs at best and are superseded by this file.

## `reviews/caption-writer.json`

Follows the pipeline-wide review contract (`skills/reel-reviewer/references/contract-review.md`) with caption-specific fields:

| Field | Type | Rule |
|---|---|---|
| `stage` | string | `"S12c"` |
| `artifact` | string | Path to `caption.txt` |
| `writer_model` / `reviewer_model` | string | The two models; they must differ (recorded, never invented cost/token figures) |
| `spoken_ask` | string | Id or verbatim text of the ask spoken in the reel, and its `cta_lines` id when known — the caption must contain zero copies of it |
| `variants[]` | array | `{id, hook_angle, text, checker: {ok, errors[], metrics}, scores}` — every drafted variant, including checker failures; `scores` present only for checker-passing variants the reviewer scored |
| `picked` | string | Winning variant `id` (or `null` while escalation to S13 is pending) |
| `verdict` | enum | `PASS` (picked variant ready for human review) · `REVISE` (rewrite round requested) · `ESCALATE` (round 2 exhausted; human decides at S13) |
| `line_fixes[]` | array | `{variant_id, current, replacement, reason}` — exact rewrites routed back to the writer |
| `defects[]` | array | `{id, severity: "blocking"\|"non_blocking", owning_stage: "caption-writer", location, evidence, message}` |
| `round` | integer ≥ 1 | Rewrite round (max 2 before `ESCALATE`) |
| `created_at` | string | Date, `YYYY-MM-DD` |

Scores follow `references/review-rubric.md`: `hook_strength`, `clarity`, `honesty_vs_reel`, `plain_words`, `ask_discipline`, `hashtag_quality`, `length_fit` (each 1–10) plus `total` (max 70).

## Rules

- A variant that fails `scripts/check_caption.py` is recorded with its checker errors and is never scored or picked.
- The reviewer writes only this JSON (plus checker output); the writer alone writes `caption.txt`, copying the picked variant verbatim after the pick.
- If the runtime cannot switch models mid-session, variants + checker results are recorded with `verdict: "ESCALATE"`-style pending state (`picked: null`, defect noting the missing different-model pick) — the writer never picks its own variant.
