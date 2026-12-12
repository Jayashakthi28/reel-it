# Models: the stage scoreboard

`reel-it` records every stage attempt in the run ledger (`content/ledger/runs.jsonl`). The
**stage scoreboard** turns that ledger into one question the owner actually asks:

> Which model does better on this step — on quality, on time, on cost — and which one should we use?

There are two reports over the same data:

| Command | Answers |
|---|---|
| `pipeline scorecard` (engine/scorecard) | Which model should run each **role** next, from the selection policy. |
| `pipeline scoreboard` (this page) | Which model is best **inside one stage**, with alternatives and reasons. |

Neither asks a vendor. Delete the ledger and both reports rebuild from the next runs.

## Run it

```bash
node --experimental-strip-types engine/pipeline/cli.ts scoreboard
node --experimental-strip-types engine/pipeline/cli.ts scoreboard --since 30d
node --experimental-strip-types engine/pipeline/cli.ts scoreboard --stage S5
node --experimental-strip-types engine/pipeline/cli.ts scoreboard --json
node --experimental-strip-types engine/pipeline/cli.ts scoreboard --suggest-prefs
```

It always writes:

- `<content-root>/insights/model-scoreboard.json` — machine-readable, one row per stage × model
- `<content-root>/insights/model-scoreboard.md` — the human table and recommendations

`--suggest-prefs` adds `<content-root>/insights/model-preferences.suggested.json`: a
**suggestion only**, shaped like a project model-preferences file. Nothing is applied automatically;
review the entries and copy the ones you accept into your own config.

`--json` prints the same object to stdout instead of the short console table. Filters are
`--since <YYYY-MM-DD|30d|12h>`, `--stage <id>` and `--project-root` / `--content-root` as usual.

## What each row means

| Column | Meaning |
|---|---|
| `attempts` (`n`) | Finished attempts on this stage by this model (skipped stages excluded). |
| `pass_rate` | Passed attempts ÷ attempts. The gate owns the verdict, not the model. |
| `first_pass_rate` | Passed **first attempts** (round 1) ÷ first attempts. Rework shows up here. |
| `mean_reviewer_score` | Mean gate score (1–10) where the review reported one. |
| `mean_rework_rounds` | Mean rounds before the attempt (`attempt - 1`). |
| `error_rate_by_kind` | Share of attempts ending in `quota` (quota/rate limit), `no-output` (the launcher wrote nothing) or `invalid` (gate, refusal, timeout, other). |
| `median_wall_sec`, `p90_wall_sec` | Wall time, median and 90th percentile. |
| `avg_tokens_in/out` | Mean tokens the launcher reported; null when it reported none. |
| `avg_cost_usd` | Mean cost per attempt, from the launcher or the price table. |
| `cost_per_pass_usd` | **Every attempt's cost (reworks included) ÷ passed outputs.** The honest price of a usable result. |
| `composite` | Weighted utility inside the stage: quality first, then time, then cost. |
| `trusted` | False until the model has `min_n` attempts on that stage. Shown, never recommended. |

Quality is `pass_rate × (review score / 10)`. Time and cost are relative to the best model in the
same stage, so they only separate models of comparable quality. An unknown cost gets a neutral half
score instead of a zero; a genuinely free model gets the full cost score. Weights live in
`config/model-selection.yaml`:

```yaml
scoreboard:
  min_n: 3
  weights:
    quality: 1.0
    time: 0.2
    cost: 0.1
```

## Usage capture

`tokens_in`, `tokens_out` and `cost_usd` are best effort and launcher-specific:

- **paseo** — `inspect <id> --json` first; if that exposes nothing, the plain `inspect <id>` output's
  `LastUsage: ...` line is parsed. Tokens or cost the binary does not print stay null.
- **command** — the agent CLI's stdout is parsed as one JSON document or as a JSONL event stream
  (per-step usage events are summed), which is what several coding agents emit.
- **manual / fake** — no usage; the fields stay null.

When the launcher reports tokens but not cost, the price table
(`config/model-prices.yaml`, USD per 1M tokens) estimates it. A model id that declares itself free
(`-free`, `:free`) costs 0 even before it is listed. An unlisted paid-looking model stays **unknown**,
never zero. The portal's **Models** page shows the same report: one table per stage, sortable columns,
a badge on the recommended model, and quality/time/cost side by side.

## Reading it without fooling yourself

- A recommendation needs `min_n` attempts. Below that, "too few" is the honest answer.
- Panel stages record one line per reviewer, so a stage can have several models with few attempts each.
- A reviewer's `pass_rate` measures that it produced a valid review, not that its judgement was good;
  no ground truth exists for that.
- Cost per pass is the number to compare against a paid model's sticker price: a cheap model that
  needs two reworks is not cheap.
