# Scout output contract

Write one JSON object to the output path named in the prompt. No prose around
it, no markdown fence.

```json
{
  "candidates": [
    {
      "id": "short-kebab-id",
      "title": "Working title",
      "hook": "One line that earns the first seconds.",
      "brief": "Two or three sentences: the situation, the wrong belief and the mechanism.",
      "category": "pack-category-id",
      "why_now": "Why this is timely on the target date.",
      "sources": [
        { "name": "Source name", "url": "https://example.org/one", "tier": "pack-tier-id" },
        { "name": "Other source", "url": "https://example.net/two", "tier": "pack-tier-id" }
      ],
      "score": {
        "novelty": 8,
        "usefulness": 8,
        "surprising_why": 7,
        "timeliness": 9,
        "source_quality": 8,
        "fit": 8,
        "feasibility": 7
      },
      "production_notes": "Optional: the one prop or background the scene needs.",
      "props": ["optional", "prop-ids"],
      "dedupe_key": "optional stable key"
    }
  ]
}
```

## Validation rules

- `candidates` is an array. Each candidate has a non-empty `title`, `hook`,
  `brief`, `category`, `why_now` and at least two `sources`.
- Every source URL is `http(s)` and each candidate's sources span at least two
  distinct hosts. `tier` should be a tier id from the pack's
  `source_whitelist`.
- `category` must be one of the pack's topic categories (id or display name).
- Every score axis is a number from 0 to 10. The engine computes `total` itself
  as the mean of the seven axes.
- Duplicate candidates are dropped. Do not submit the same story twice.

The engine may drop individual candidates that fail these rules. If every
candidate fails, the whole output is rejected and the scout retries, first with
the same model and then with the next configured fallback model.
