# Contract: comprehension review (`S4b`)

**Producer:** `skills/comprehension-check/SKILL.md` · **Consumer:** the runner (routing) and
`S4a story-writer` (line fixes).

**Artifact:** `content/<pack>/reels/<reel-id>/reviews/comprehension-check.json`

## Schema

```jsonc
{
  "stage": "S4b",
  "artifact": "story.md",
  "reviewer_model": "<your model>",
  "round": 1,
  "retelling": "3-6 sentences, in the listener's own words, written before comparing anything",
  "answers": {
    "who_is_talking":        { "answer": "...", "evidence": "line 1: ...", "status": "match" },
    "where_they_are":        { "answer": "...", "evidence": "line 1: ...", "status": "match" },
    "what_already_happened": { "answer": "...", "evidence": "...",        "status": "match" },
    "what_the_viewer_learns":{ "answer": "...", "evidence": "...",        "status": "match" },
    "why_it_matters":        { "answer": "...", "evidence": "...",        "status": "match" }
  },
  "confusion_points": [
    { "line": 4, "quote": "...", "problem": "unresolved word: which morning?", "severity": "blocking" }
  ],
  "scores": { "situation": 0, "turn": 0, "retellability": 0 },
  "verdict": "PASS",
  "line_fixes": [],
  "defects": [],
  "summary": "Two sentences: what you could retell, and what decided the verdict."
}
```

- `status` is `match` | `mismatch` | `unknown`. `unknown` is a mismatch: the prose did not say it.
- `verdict` is `PASS` | `REVISE` | `DROP`. `FAIL` is accepted as an alias of `REVISE`.
- `line_fixes[]` uses the shared review shape: `{line_ref, current, replacement, reason}` with the
  exact current line quoted. A cut is a replacement with `"replacement": "(cut)"`.
- `defects[]` routes anything that is not a line problem (for example "no turn exists") with
  `severity: "blocking"`, `owning_stage: "story-writer"` and the evidence quote.

## Verdict rules

| Verdict | Condition |
|---|---|
| `PASS` | All five answers present and correct against `## Intended understanding`; no blocking confusion point; two speakers are distinguishable from the prose alone. |
| `REVISE` | Any answer missing or wrong; a blocking confusion point; the turn cannot be identified from the prose; the situation is stated only in the intended-understanding section. |
| `DROP` | No situation and no turn at all; the prose is a fact list rather than a story. |

A `REVISE` sends the story back to `S4a` (at most three rounds, then the reel is dropped). The runner
routes it; you only write the file.
