# 0015 — Nightly topic scout and daily reel cadence

- **Status:** Proposed
- **Date:** 2026-12-12
- **Deciders:** project owner + implementation agent

## Context

The per-reel pipeline starts with a concept file. Nothing in the public,
channel-neutral core chooses the production date's topics or produces a daily set of reels.
Channels want a nightly idea pass and a daily production run, but topic
categories, news sources, characters and drawable props are channel data and
must stay in the pack. Publishing must stay a deliberate human decision by
default.

## Decision

Add two engine commands:

- `scout` launches the `trend-scout` skill, reads topics/sources only from the
  pack `domain.yaml`, validates and scores candidates (novelty, usefulness,
  surprising why, timeliness, source quality, fit, feasibility), deduplicates
  against published/in-production/planned items, and writes engine-managed plan
  records with the production date's N picks (`cadence.reels_per_day`). A
  midnight run on date `D` selects for `D`, matching the daily run on `D`.
- `daily` turns today's selected plan items into reels through the existing
  `new`/run path, bounded by `cadence.max_parallel`, the existing
  `ttsDailyLimit`, and optional per-platform daily publish caps. It passes the
  idea's sources and why-now to the configured `research_stages`, records any
  refinement on the plan item, and leaves PASS reels at ready-to-publish unless
  `cadence.auto_publish` is true.

Models for `trend-scout` (and the `showrunner` role) stay in the agents config
or the configured external model router. The portal Content plan page shows the
extra scout fields and the daily summaries, and the Team page shows the Trend
Scout and Showrunner personas.

## Options considered

- **A separate scheduling daemon.** Rejected: the existing CLI is callable from
  cron; adding a daemon duplicates process, logging and failure handling.
- **A hard-coded topic/source list in core.** Rejected: violates the pack
  boundary and the channel-neutral core.
- **Auto-publish on by default.** Rejected: publishing is a human decision and
  platform credentials are optional. The default stays off with explicit caps.
- **Parallel reels sharing one runner.** Rejected: the runner keeps per-run
  model health state. Daily creates a fresh runner per reel and bounds the
  concurrency with a simple pool.

## Consequences

- Channels opt in by adding `topic_areas`/`source_whitelist` to `domain.yaml`
  and a `cadence` block to the engine config.
- The scout output is schema-validated and retried/fallback-driven like other
  stages; a bad model output cannot poison the plan.
- The voice budget is reserved when a reel is scheduled, so the daily run is
  intentionally conservative near the limit.
- Auto-publish requires explicit configuration and still obeys the publish
  runner's own gates, dry-run setting and per-platform caps.
- The default bundled graph has no S1/S2, so `research_stages` only has an
  effect in projects that ship those stages. This is documented in
  `docs/daily.md`.
