# Output contract: `analysis.json`

Write exactly one JSON object. Unknown keys fail validation.

```json
{
  "summary": "Two to five plain sentences: what the account's reels show so far.",
  "sample_note": "4 reels with 7-day data on one platform; patterns below are hunches, not findings.",
  "per_reel": [
    {
      "reel_id": "reel-a",
      "worked": ["the hook named the problem in the first line"],
      "didnt": ["the turn arrived after most viewers had left"],
      "why": "view% is below the median and the turn is in the last third of script.md"
    }
  ],
  "learnings": [
    {
      "id": "lrn-0a1b2c3d4e",
      "statement": "Put the turn before the halfway point.",
      "kind": "do",
      "evidence": [
        { "reel_id": "reel-a", "why": "turn at 70% of runtime; view% #4/4" },
        { "reel_id": "reel-c", "why": "turn at 35%; view% #1/4" }
      ],
      "confidence": "low",
      "source": "metrics"
    }
  ],
  "noise": [
    { "statement": "reel-b's reach spike", "why": "one reel, published on a holiday; could be chance" }
  ],
  "next_tests": [
    {
      "change": "Move the turn into the first 40% of the next reel; keep everything else the same.",
      "variable": "turn position",
      "hypothesis": "avg % viewed rises above the account median"
    }
  ]
}
```

## Field rules

| Field | Rule |
|---|---|
| `summary` | Required, non-empty, at most 4000 characters. |
| `sample_note` | Required. State the number of reels with data and what that allows. |
| `per_reel` | Optional. `{reel_id, worked[], didnt[], why}` per reel. |
| `learnings[]` | Required array (may be empty), at most 40. |
| `learnings[].id` | Optional. Reuse an existing id to reconfirm it; omit for a new learning (the engine assigns one). |
| `learnings[].statement` | Required, one imperative sentence, at most 400 characters. |
| `learnings[].kind` | `do`, `avoid` or `test`. |
| `learnings[].evidence` | Required, non-empty. Each item `{reel_id, why}`; `why` quotes the number, comment cluster or feedback line. |
| `learnings[].confidence` | `low`, `medium` or `high`. The engine caps it: fewer reels than the activation minimum → `low`; fewer than 10 reels with data → at most `medium`. Human learnings are not capped. |
| `learnings[].source` | `metrics`, `comments`, `human` or `mixed`. `human` must cite a reel that has manual feedback, otherwise the engine treats it as `mixed`. |
| `noise[]` | Required array (may be empty). `{statement, why}`. |
| `next_tests[]` | Required array (may be empty). `{change, variable, hypothesis}`; one variable per test. |

## What the engine does with it (you do not set these)

- `status`: human learnings are `active` immediately; any other learning is `proposed` until it
  holds on the configured minimum of distinct reels (default 3), then `active`.
- Decay: a non-human learning not reconfirmed in N consecutive analyses (default 4) is `retired`.
  Reconfirming revives it.
- `first_seen`, `last_confirmed`, `unconfirmed_runs` are maintained by the engine.
