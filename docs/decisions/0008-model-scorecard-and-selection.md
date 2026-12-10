# 0008 — Model scorecard and automatic per-stage model choice

- **Status:** Proposed
- **Date:** 2026-12-11
- **Deciders:** project owner; implementation agent

## Context

The pipeline already records a cost ledger per reel (`pipeline.json`), and an optional external router
can suggest a model per stage. Neither answers the owner's question: **which model actually gets a
stage past its gate on the first try, at what cost, and which one should run next time?**

Today model choice is a hand-written `primary` in `config/agents.yaml`. When it is wrong, the review
panel sends the work back (S5 → S4, S12 → owning stage), and every rework round is another bill and
another delay. The owner asked for documented model grading ("which model does better with good
efficiency and good cost") and for the orchestrator to pick the better model automatically, "so the
back and forth reviews shrink". A separate constraint from the same day: the default deployment runs
free-tier models, with a paid model only as last-resort fallback.

Options considered:

- **Trust a vendor leaderboard.** Cheap to adopt, but ranks models on generic benchmarks, not on this
  channel's stages, prompts, gates and pack. It also cannot price a rework round.
- **Hand-maintained ranking table in docs.** Honest but stale, unverifiable and easy to argue about.
- **A full multi-armed-bandit service.** Statistically stronger, but adds infrastructure, hidden state
  and non-reproducible runs to a framework that ships as a plugin + CLI.
- **Append-only run ledger + deterministic policy + documented scorecard (chosen).** Everything is a
  file the user owns, every number is explainable in one screen, and the same inputs reproduce the
  same pick.

## Decision

1. **Record every attempt.** The runner appends one JSONL record per stage attempt (and per panel
   member, and per routed rejection) to `content/ledger/runs.jsonl`: stage, role, difficulty, model,
   provider, launcher, attempt, gate verdict, review verdict and score, rework rounds, tokens, cost
   from a user-editable price table, wall time, and classified errors (quota, rate-limit, refusal,
   timeout, gate).
2. **Derive metrics per (model, role).** First-pass pass rate (recency weighted, Bayesian-smoothed),
   mean rework rounds, mean reviewer score, **cost per passed output** (all attempts including
   reworks ÷ passes), time per passed output, and failure/quota rate, with sample counts.
3. **Select deterministically with seeded exploration.** Candidates come from stage config; utility
   trades expected quality against cost, time and failure rate with user weights; a trust threshold
   gates when data is believed; low/standard-risk stages may explore under-sampled models at a
   configurable rate with a reproducible seed; high/critical stages never explore; a manual pin wins;
   the ranked list is the automatic fallback chain for quota and rate-limit errors.
4. **Spend tier in policy.** `cost_tier.mode` is `free_only`, `free_first_paid_fallback` (default) or
   `any`. Models are classified from the price table (`free` entry, priced entry, or unknown);
   free/unlisted models are tried before paid ones, which sit at the tail of the fallback chain.
5. **Delegate to an external router when one is configured.** `routerCli` / `REEL_IT_ROUTER_CLI`
   makes the router authoritative: `pick <summary> --role <role> --explore --json`, its
   `alternatives` become the fallback chain, every stage grade goes back via `feedback`, and quota
   failures call `health down`. The local ledger and scorecard keep recording regardless, so the
   documented metrics survive even when someone else chooses.
6. **Document the result.** `engine/scorecard/cli.ts scorecard` writes `docs/model-scorecard.md`
   (metrics per role, current pick and reason per stage) plus `content/scorecard.json`, and
   `... pick` explains a single decision. The selection policy is documented in
   `docs/model-selection.md`.
7. **No hidden state, no vendor lock-in.** The ledger is the only input; delete it and the scorecard
   rebuilds. Models, prices and policy are config; nothing in skills or code names a vendor.

## Consequences

- Model choice becomes evidence-based and auditable: every pick prints the numbers behind it, and a
  bad pick shows up as a falling first-pass rate instead of an argument.
- Cost per usable output replaces list price as the comparison, which is the number that matters when
  rework is the problem being solved.
- The framework gains two config files and one generated document, and users must keep the price table
  current if they want money in the ranking. Unlisted models are unknown, not free.
- Reviewer quality remains unmeasured (no ground truth), so the scorecard reports reviewer completion,
  cost and quota only. Gate integrity still comes from reviewer≠generator and independent review.
- With a partial price table, unlisted models outrank listed paid ones by design. Keep the table
  complete, or use `cost_tier.mode: any`, when tier order should not override quality.
- Exploration is on by default at 15% of low/standard-risk attempts. That is a deliberate trade of a
  little variance for faster learning about new models; `exploration.enabled: false` restores
  strictly conservative behaviour.
- Revisit when the ledger has enough history to compare priors and weights empirically, and when
  S15 engagement signals exist — engagement per model is the next honest quality signal.
