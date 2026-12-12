# Model selection and the scorecard

> Per **stage**, rather than per role, see [`docs/models.md`](models.md): `pipeline scoreboard`
> rates every model on each stage for quality, time and cost, and recommends one with alternatives.

`reel-it` does not guess which model should do a stage. Every stage attempt is recorded, scored and
turned into a documented scorecard; the orchestrator picks the model most likely to **pass its gate on
the first attempt**, at the cost and speed you say you care about. The point is to shrink the
review-and-rework loop, not to maximise model prestige.

Two ideas, one loop:

1. **Run ledger** — append-only JSONL, one record per attempt (`content/ledger/runs.jsonl`).
2. **Selection policy** — deterministic scoring over that ledger, with a seeded exploration allowance,
   a spend tier, manual pins and an automatic fallback chain.

Nothing here is vendor-specific. Model ids live in `config/agents.yaml`; prices live in
`config/model-prices.yaml`; policy lives in `config/model-selection.yaml`. Delete the ledger and the
scorecard rebuilds from the next runs — the ledger is the only source of truth, never a shipped ranking.

## 1. What gets recorded

One JSONL line per attempt, written by the runner after a stage finishes (or fails):

| Field | Meaning |
|---|---|
| `reel`, `pack`, `stage`, `role` | Where the attempt happened (`role` from the stage config: write, review, implement, tool, analyze). |
| `difficulty` | From the policy's per-stage map (`low`…`critical`); drives exploration. |
| `model`, `provider`, `launcher` | Who did the work and how it was launched (`manual`, `command`, `tool`, `fake`, …). |
| `attempt`, `verdict`, `final` | Stage round; gate outcome (`pass` / `revise` / `fail` / `error` / `skipped`); `final` true on the passing attempt. |
| `review_verdict`, `reviewer_score` | The gate's own verdict and its 1–10 score, when it reported scores. |
| `rework_rounds` | Rounds before this attempt (`attempt - 1`). |
| `tokens_in`, `tokens_out`, `cost_usd` | Token counts when the launcher reported them; cost from the price table, `null` when unknown. |
| `wall_sec` | Wall time of the attempt. |
| `error_kind`, `error` | `quota`, `rate-limit`, `refusal`, `timeout`, `gate`, `other`, plus the message. |
| `note` | Context: panel member, routed rejection, fallback, quota block. |

Two deliberate choices:

- **The script stage is recorded when its review panel resolves**, not when the writer claims success.
  The panel verdict is the real gate; self-checks would make every writer look perfect.
- **A rejection from a later review is a separate `routed rejection` record** for the owning stage, so
  rework events are visible without double-charging the original attempt.

Panel stages record one line per reviewer, with the stage's wall time split across members (noted in
the record). Tool stages record the tool-runner model from config.

## 2. Metrics per (model, role)

| Metric | Definition |
|---|---|
| `first_pass_rate` | Share of **first** attempts (round 1) whose gate passed, recency weighted. |
| `smoothed_first_pass` | `(weighted passes + prior_weight × prior) / (weighted attempts + prior_weight)`. Keeps a lucky single run from outranking a proven model. |
| `mean_rework_rounds` | Recency-weighted mean of rework rounds over passing runs. |
| `mean_reviewer_score` | Recency-weighted mean of gate scores (1–10). |
| `cost_per_pass_usd` | **Sum of every attempt's cost (reworks included) ÷ passed outputs.** The honest price of a usable result. |
| `time_per_pass_sec` | Same shape with wall seconds. |
| `failure_rate`, `quota_rate` | Share of attempts ending in quota, rate limit, refusal or timeout. |
| `effective_samples`, `trusted` | Recency-weighted evidence; trusted once it reaches `trust.min_samples`. |

Recency weight is `0.5 ** (age_days / half_life_days)` (default 30 days), floored at 0.01 so old
evidence fades instead of vanishing. Reviewer rows measure *completion* (a valid review was produced),
not review quality — no ground truth exists to grade a reviewer's judgement. Their useful signals are
cost, time and quota failures.

## 3. Selection policy

Candidates come from `config/agents.yaml` (`primary`, `alt_primary`, `reviewer`, `avoid`), plus the
policy's `fallback` list, minus the policy's per-role `allow`/`avoid`, minus the generator on review
stages. Each candidate gets one utility:

```text
utility = w_quality × smoothed_first_pass
        − w_cost    × (cost_per_pass / candidate median)
        − w_time    × (time_per_pass / candidate median)
        − w_failure × failure_rate
```

Default weights: quality 1.0, cost 0.25, time 0.10, failure 0.50. Then, in order:

1. **Pin wins.** `pins.stages.<stage>`, then `pins.roles.<role>`, or `--pin` on the CLI. Pins ignore
   scores, tier and exploration. A pin that is not a candidate is reported and ignored.
2. **Spend tier.** `cost_tier.mode` decides which models may run and in what order:
   `free_only` (only provably free), `free_first_paid_fallback` (**default**: free → unlisted → paid),
   `any` (scores alone). Paid models sit at the tail of the fallback chain, so they run only when the
   free ones are unusable or report quota/rate-limit trouble.
3. **Budget cap.** With `budget.max_cost_per_pass_usd` set, a candidate above the cap is skipped
   (unless that would leave nothing).
4. **Trust.** The best trusted candidate wins, ordered by tier first and utility second. With no
   trusted candidate the configured order stands and the scorecard says so.
5. **Quality floor on critical stages.** On a critical stage (`S4a`, `S4`, `S6`, `S12` by default),
   candidates whose smoothed first-pass rate is below `quality_floor.first_pass_rate` (default 0.5)
   are dropped before the pick, so the writing stages run on the best *evidenced* model rather than the
   cheapest plausible one. The floor never promotes a worse spend tier, and when no candidate clears it
   the floor is ignored (the reason line says so).
6. **Exploration.** On low/standard-risk stages, a seeded roll (`exploration.rate`, default 15%) may
   hand the attempt to an **under-sampled** free/unlisted candidate, so unrated models get a trial.
   The roll is a hash of `seed + reel + stage + agent + round`, so the same reel reproduces the same
   choice. `high` and `critical` stages never explore; paid models are never explored (`any` mode aside).
7. **Fallback chain.** The full ranked list is returned and the runner walks it: a quota or rate-limit
   error marks that model down, records the failure and moves to the next candidate.

Tiers are classified from `config/model-prices.yaml`: a `free`/0 entry is free, a priced entry is
paid, an unlisted model is **unknown**. `cost_tier.free_models` / `paid_models` override the table.
Because unknown outranks paid, keep the price table complete if tier order matters to you — otherwise
a good model with a listed price can be demoted below an unlisted one.

## 4. External router delegation (optional)

`reel-it` ships no router and needs none. Set `routerCli` in the engine config (or
`REEL_IT_ROUTER_CLI`) to a CLI script and the runner delegates the pick:

```bash
node <router> pick "<reel> <stage> <agent>" --role <role> --explore --json
# -> { "model": "...", "difficulty": "standard", "alternatives": ["...", "..."] }
```

- The pick is tried first and its **`alternatives` become the fallback chain**, ahead of config models.
- Every stage grade goes back: `node <router> feedback <model> --role <role> --score <1-10>
  --difficulty <level> --note "<reason>"`. A quota/rate-limit failure also calls
  `node <router> health down <model> --minutes 60 --note "<error>"`.
- The local scorecard still records every attempt and still prints the table, so cost, rework and
  failures remain visible even when the router chooses.
- In this mode the router owns candidate choice (and therefore the spend tier): configure the same
  free-first policy there. The local `cost_tier` block documents intent only.
- If the router cannot be reached, the local selection policy takes over (and falls back to config
  order when it has no evidence yet); a run never dies because a router is missing.

## 5. The scorecard command

```bash
# write docs/model-scorecard.md and content/scorecard.json, print a summary
node --experimental-strip-types engine/scorecard/cli.ts scorecard

# the pick for one task, and why (add --json for machines)
node --experimental-strip-types engine/scorecard/cli.ts pick --role write --stage S4
node --experimental-strip-types engine/scorecard/cli.ts pick --role review --stage S5 --agent review-listener --reel my-reel

# one-off override, without editing config
node --experimental-strip-types engine/scorecard/cli.ts pick --role write --stage S4 --pin provider/model-a
```

Root flags: `--project-root`, `--plugin-root`, `--content-root`, `--prices`, `--selection`,
`--router-cli`. Defaults: markdown to `<project-root>/docs/model-scorecard.md`, JSON to
`<content-root>/scorecard.json`. Both are regenerated — commit the markdown if you want the history,
ignore the JSON.

`npm run scorecard` is a shortcut for the first command.

### Reading the scorecard

- **Scores by role** — one row per (model, role). Compare within a role: a writer and a reviewer are
  not comparable. `first-pass` is the signal; `cost / pass` is the price of a usable output.
- **Current pick per stage** — one row per configured task (panel members get their own rows) with the
  pick and the reason string the engine would print now. `— (no model configured)` means the stage
  still holds placeholder ids in `config/agents.yaml`.
- **Exploration / pins** — listed separately when the plan contains any.
- **External router grades** — only when a router CLI is configured; informational, used as a prior
  for models with little local evidence.

Illustrative excerpt (values invented to show the format):

```text
### write
| Model | Tier | Runs | First-pass | Mean rework | Review score | Cost / pass | Time / pass | Failures | Trusted |
| `provider/model-free`   | free | 4 (4 first) | 100% raw / 78% smoothed | 0.00 | 7.0 | free    | 70s  | 0%   | yes |
| `provider/model-strong` | paid | 4 (1 first) | 0% raw / 50% smoothed   | 1.00 | 8.4 | $0.0400 | 127s | 0%   | no (0.8/3) |

| Stage | Task | Role | Difficulty | Candidates | Pick | Why |
| S4 | script-writer | write | critical | 2 | `provider/model-free` | quality floor 50% on a critical stage removed 1 candidate(s). best expected value: free tier, first-pass 78% (prior-smoothed), cost free/pass, 70s/pass, failures 0% over 4 run(s) |
```

That example is the feature working: the paid model scores well but needed a rework, so it costs
4× more per passed script and is not yet trusted; the free model passes first time and wins.

## 6. Configuration reference

### `config/model-selection.yaml`

Copy `config/model-selection.example.yaml`. Resolution order: `REEL_IT_MODEL_SELECTION` →
`<project>/config/model-selection.yaml` → `<project>/config/model-selection.example.yaml` →
`<plugin>/config/…`. Missing file or keys means built-in defaults.

| Key | Default | Meaning |
|---|---|---|
| `weights.quality/cost/time/failure` | 1.0 / 0.25 / 0.10 / 0.50 | Utility weights. |
| `prior.first_pass_rate`, `prior.weight` | 0.60, 4 | Bayesian prior and its strength. |
| `recency.half_life_days` | 30 | Evidence half-life. |
| `trust.min_samples` | 3 | Recency-weighted first attempts before a model is trusted. |
| `budget.max_cost_per_pass_usd` | null | Skip candidates above this cost per pass. |
| `budget.default_*` | 0.02 USD, 120 s | Stand-ins for candidates with no cost/time data. |
| `cost_tier.mode` | `free_first_paid_fallback` | `free_only` \| `free_first_paid_fallback` \| `any`. |
| `cost_tier.free_models/paid_models` | [] | Tier overrides for models missing from the price table. |
| `difficulty.default/stages` | standard; S3r/S5/S9 high, S4a/S4/S6/S12 critical | Task risk, drives exploration and the quality floor. |
| `quality_floor.first_pass_rate` | 0.5 | On critical stages, only candidates at or above this smoothed rate are considered. |
| `exploration.enabled/rate/seed/stages` | true / 0.15 / `reel-it` / all low+standard | Seeded exploration. |
| `pins.stages/roles` | {} | Manual pins; always win. |
| `roles.<role>.allow/avoid` | {} | Candidate gates per role. |
| `fallback` | [] | Extra model ids appended to every candidate list. |

### `config/model-prices.yaml`

Copy `config/model-prices.example.yaml`. USD per 1,000,000 tokens:

```yaml
models:
  "provider/model-free": free                 # real cost 0
  "provider/model-a": { input: 1.00, output: 4.00 }
  "local/model-b": { input: 0, output: 0 }
```

Unlisted models are **unknown**, never zero. Lookup ignores the provider prefix and a trailing version
suffix, so one entry serves every spelling.

### Engine config (`reel-it.config.json`)

| Key | Default | Meaning |
|---|---|---|
| `scorecard` | `true` | Record attempts and apply the local policy. `REEL_IT_SCORECARD=0` disables. |
| `routerCli` | `""` | Optional external router script (delegation; see §4). |

## 7. Limits and failure modes

- **Reviewer quality is not measured.** Reviewer rows show completion, cost and quota, not judgement.
  Keep the generator≠reviewer rule and spot-check reviews.
- **Keep writer and reviewer models distinct across the whole fallback chain.** If a quota fallback
  moves the writer onto a model that every reviewer also uses, the panel refuses to run (correctly).
  Give reviewers an `alt_primary` or `reviewer` alternative.
- **Cost is only as good as your price table** and the token counts your launcher reports. Unknown
  costs are excluded from money totals, not guessed.
- **Small samples lie.** The prior and trust threshold exist for that reason; the report shows sample
  counts so you can see when a pick is still "config order".
- **Exploration is deliberate.** A 15% exploration rate means one in roughly seven low-risk attempts
  goes to an unrated model. Set `exploration.enabled: false` for a strictly conservative run.
- **The policy does not override gates.** It only orders candidates; reviewer≠generator, quotas and
  mechanical gates still decide what passes.
