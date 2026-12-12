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
  ],
  "feature_attribution": [
    { "reel_id": "reel-a", "side": "packaging", "why": "views #1/4 but view% and saves at the median" }
  ],
  "comment_clusters": [
    { "reel_id": "reel-a", "kind": "question", "summary": "how long to soak the seeds", "comment_ids": ["c1", "c7"] }
  ],
  "topic_requests": [
    { "topic": "mulching in dry months", "evidence": [{ "reel_id": "reel-a", "comment_id": "c3" }], "note": "asked on two reels" }
  ],
  "confusions": [
    {
      "reel_id": "reel-a",
      "point": "what the tool named in line 4 is",
      "suggested_fix": "show the tool on screen when it is first named and say what it does",
      "comment_ids": ["c5"]
    }
  ],
  "posting_plan": {
    "variable": "time_bucket",
    "hold_constant": ["hashtag_set", "caption_style", "title_style"],
    "rationale": "4 reels all went out in the evening; time of day is untested",
    "slots": [
      { "order": 1, "value": "morning", "at": "2026-12-14T08:30:00+00:00", "note": "" },
      { "order": 2, "value": "afternoon", "at": null, "note": "" },
      { "order": 3, "value": "evening", "at": null, "note": "" }
    ]
  }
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
| `feature_attribution[]` | Optional. `{reel_id, side, why}`; `side` is `packaging`, `content` or `unclear`. |
| `comment_clusters[]` | Optional (may be empty), at most 200. `{reel_id, kind, summary, comment_ids[]}`; `kind` is `question`, `confusion`, `praise`, `correction` or `topic_request`; `summary` at most 300 characters, your own words. |
| `topic_requests[]` | Optional, at most 50. `{topic, evidence[{reel_id, comment_id}], note?}`; `topic` at most 200 characters. |
| `confusions[]` | Optional, at most 100. `{reel_id, point, suggested_fix, comment_ids[]}`. |
| `posting_plan` | Optional object or `null`. `variable` is ONE of `time_bucket`, `hour`, `weekday`, `title_style`, `title_length`, `caption_style`, `caption_length`, `ask_type`, `hashtag_set`, `hashtag_count`, `cover_hook`; `hold_constant[]` must not contain it; `slots` holds 2-10 `{order, value, at?, note?}` with at least two different values; `at` is ISO 8601 with an offset, or `null`. |
| comment ids | Letters, digits and `_ . : -`, as shown in the input. Any id you were not shown is dropped by the engine; an item left with no id is dropped. |

## What the engine does with it (you do not set these)

- `status`: human learnings are `active` immediately; any other learning is `proposed` until it
  holds on the configured minimum of distinct reels (default 3), then `active`.
- Decay: a non-human learning not reconfirmed in N consecutive analyses (default 4) is `retired`.
  Reconfirming revives it.
- `first_seen`, `last_confirmed`, `unconfirmed_runs` are maintained by the engine.
- Topic requests accumulate across analyses: the same topic (case and punctuation ignored)
  gains evidence. Comment clusters, confusions and the posting plan reflect the latest analysis;
  an analysis that omits `posting_plan` keeps the previous plan, `null` clears it.
- The engine writes `insights/topic-requests.md` (topics, confusions with fixes, recurring
  questions) and `insights/posting-plan.md` as soft guidance for the concept stage.
