# Contract: caption artifacts (S12c)

**Producer:** `caption-writer` (writer model) + different-model reviewer · **Consumers:** the human publisher at S13, the publisher (S14), the distiller (S16)
**Paths:** `content/<pack>/reels/<reel-id>/caption.instagram.txt`, `caption.youtube.txt`, `caption.txt`; review record: `content/<pack>/reels/<reel-id>/reviews/caption-writer.json`

## Platform files

| File | Publisher reads it for | Shape |
|---|---|---|
| `caption.instagram.txt` | Instagram Reels caption | first line ≤125 chars; 2–4 short recap lines; one ask; 3–8 hashtags |
| `caption.youtube.txt` | YouTube Shorts description | first ~100 chars hook + keywords; 2–4 line summary; one ask; 3–5 hashtags including `#Shorts` |
| `caption.txt` | Fallback for both, and older tooling | byte-for-byte copy of `caption.instagram.txt` |

The publisher prefers the platform file and falls back to `caption.txt` when
it is absent:

- Instagram: `caption.instagram.txt`, else `caption.txt`.
- YouTube: `caption.youtube.txt`, else `caption.txt`. The YouTube **title**
  still comes from `script.json` meta (the publisher appends `#Shorts`); these
  files are descriptions only.

Each file is the picked variant for that platform, verbatim: plain text, no
markdown, no quotes, no variant labels. Legacy `script.json` `post.caption` /
`post.hashtags` fields, when present, are inputs at best and are superseded by
these files.

## `reviews/caption-writer.json`

Follows the pipeline-wide review contract (`skills/reel-reviewer/references/contract-review.md`) with caption-specific fields:

| Field | Type | Rule |
|---|---|---|
| `stage` | string | `"S12c"` |
| `artifact` | string | Path to `caption.instagram.txt` (the primary artifact) |
| `writer_model` / `reviewer_model` | string | The two models; they must differ (recorded, never invented cost/token figures) |
| `spoken_ask` | string | Id or verbatim text of the ask spoken in the reel, and its `cta_lines` id when known — neither caption may contain a copy of it |
| `variants[]` | array | `{id, hook_angle, instagram, youtube, checker: {instagram: {...}, youtube: {...}}, scores}` — every drafted variant, including checker failures; `scores` present only for checker-passing variants the reviewer scored |
| `picked` | string | Winning variant `id` (or `null` while escalation to S13 is pending) |
| `verdict` | enum | `PASS` (picked variants ready for human review) · `REVISE` (rewrite round requested) · `ESCALATE` (round 2 exhausted; human decides at S13) |
| `line_fixes[]` | array | `{variant_id, platform, current, replacement, reason}` — exact rewrites routed back to the writer |
| `defects[]` | array | `{id, severity: "blocking"\|"non_blocking", owning_stage: "caption-writer", location, evidence, message}` |
| `round` | integer ≥ 1 | Rewrite round (max 2 before `ESCALATE`) |
| `created_at` | string | Date, `YYYY-MM-DD` |

Scores follow `references/review-rubric.md`: `hook_strength`, `clarity`,
`honesty_vs_reel`, `plain_words`, `ask_discipline`, `hashtag_quality`,
`length_fit`, `platform_fit` (each 1–10) plus `total` (max 80).

## Rules

- A variant whose Instagram or YouTube file fails `scripts/check_caption.py`
  (with the matching `--platform`) is recorded with its checker errors and is
  never scored or picked.
- The reviewer writes only this JSON (plus checker output); the writer alone
  writes the caption files, copying the picked variants verbatim after the
  pick.
- If the runtime cannot switch models mid-session, variants + checker results
  are recorded with `verdict: "ESCALATE"`-style pending state (`picked: null`,
  defect noting the missing different-model pick) — the writer never picks its
  own variant.
