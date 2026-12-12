# Nightly scout and daily reels

Two engine commands turn a channel pack into a small daily production line:

```text
cli.ts scout --pack <pack> [--date YYYY-MM-DD]
cli.ts daily --pack <pack> [--date YYYY-MM-DD]
```

`scout` runs after the day's work and picks tomorrow's ideas. `daily` runs the
next day and turns the selected picks into reels through the normal pipeline.
Neither command publishes anything unless `cadence.auto_publish` is turned on.

## Configuration

All cadence settings live in the engine config (`reel-it.config.json`, or the
bundled `engine/config.example.json` as a starting point). The model for each
role still comes from `config/agents.yaml` (or the configured external model
router), never from a prompt.

```json
{
  "ttsDailyLimit": 10,
  "cadence": {
    "pack": "example",
    "reels_per_day": 1,
    "max_parallel": 1,
    "auto_publish": false,
    "publish_caps": { "instagram": 1, "youtube": 1 },
    "research_stages": ["S1", "S2"],
    "min_score": 6
  }
}
```

| Key | Default | Meaning |
|---|---|---|
| `pack` | empty | Pack used when `--pack` is omitted. |
| `reels_per_day` | `1` | The scout's N: how many picks it selects for the next day. |
| `max_parallel` | `1` | Reels the daily command runs at once. `1` is sequential. |
| `auto_publish` | `false` | Publish a reel after a PASS. Off leaves it at **Ready to publish**. |
| `publish_caps.instagram` / `.youtube` | `0` | Per-platform daily publish cap; `0` means unlimited. |
| `research_stages` | `["S1","S2"]` | Early running stages that receive the idea's sources and why-now. |
| `min_score` | `0` | Lowest scout total score that can be selected. |

`ttsDailyLimit` is the existing voice-request budget (`0` = unlimited). The
daily command never starts a reel whose declared `tts_requests` would exceed
what is left today; it carries that idea to the next run instead.

Environment overrides: `REEL_IT_CADENCE_PACK`, `REEL_IT_REELS_PER_DAY`,
`REEL_IT_MAX_PARALLEL`, `REEL_IT_AUTO_PUBLISH`.

## Pack inputs

The scout reads its topics and sources only from the pack, through
`skills/trend-scout/SKILL.md` and its `reads_from_pack` list:

- `domain.yaml`: `topic_areas` (or `topic_categories`), the tiered
  `source_whitelist`, optional `news_sources`, claims policy and season
  calendar. A pack with no categories or no sources fails loudly.
- `catalog.json`, `characters/`, `formats.yaml`, `language.yaml`,
  `theme/inventory.json`, `world-state.md`: what the channel already covered,
  who can speak, which formats exist and which props are drawable.

No topic, source, character, prop or model is hard-coded in the engine.

## What `scout` does

1. Loads the pack inputs and the existing plan/reel titles, hooks and opened
   sources.
2. Launches one `trend-scout` agent with web search/fetch allowed. The model is
   resolved from `stages.trend-scout` in the agents config (or the configured
   model router).
3. Validates the JSON output: pack category, at least two independent opened
   sources on different hosts with a tier, and all seven score axes (novelty,
   usefulness, surprising why, timeliness, source quality, fit, feasibility).
4. Drops malformed candidates; if none survive, retries the same model once
   with the schema error, then falls back to the next configured model.
5. Deduplicates against published, in-production and planned items (title/hook
   similarity, exact keys and shared sources).
6. Selects the top `reels_per_day` candidates at or above `min_score` and writes
   `<contentRoot>/plan/ideas/scout-<run-date>.yaml` in the plan format. Picks
   carry `selected: true` and `target_date`; the rest remain backlog ideas.

Useful flags: `--date` (the production date to pick for), `--run-date` (the
audit folder date), `--reels-per-day`, `--dry-run`, `--json`, and `--adopt`
(validate the output a manual agent already wrote). In manual mode the command
prints the prompt and stops; run it, then re-run with `--adopt`.

## What `daily` does

1. Reads the plan items selected for the date (scout picks, or hand-written
   `planned` items with that date).
2. Sorts by score and checks the remaining voice budget. A reel that needs more
   `tts_requests` than are left is carried over; it is never started.
3. Creates a reel through the same path as `pipeline new`, using an `idea.md`
   concept file with the brief, why-now and sources. The plan item records the
   `reel_id`.
4. Runs the reel with the normal stage graph, at most `max_parallel` at a time.
   The stages named in `cadence.research_stages` receive an extra prompt section
   with the idea's sources and why-now; they may expand or reframe the idea but
   must keep the same story. After the run, the plan item records a short
   `refinement` note and any new sources.
5. Marks a PASS as `ready` ("Ready to publish"). Failed and dropped reels keep
   their notes; a reel that hits the voice gate mid-run is recorded as carried.
6. If `auto_publish` is true, publishes the PASS reels through the existing
   publish runner, respecting `publish.enabled` and the per-platform daily caps.
   Off by default: a human approves first.
7. Writes `<contentRoot>/plan/daily/<date>.md` and `.json` with the picks,
   per-reel status, models used, refinement notes, failures and publish results.
   The portal shows the newest summary on the Content plan page.

Useful flags: `--date`, `--max-parallel`, `--until <stage>`, `--dry-run`,
`--json`, `--auto-publish` / `--no-auto-publish`.

## Assumptions and limits

- The default bundled graph starts at S4a, so `research_stages` has no effect
  there; a project that ships S1/S2 in its stage graph gets the extra context.
- A hand-written plan item is never rewritten by the daily runner. Only
  engine-managed scout records are updated in place.
- The voice budget is reserved when a reel is scheduled, before the S9 gate
  actually spends it. The reservation is conservative; the real quota file is
  still authoritative.
- Auto-publish is a deliberate opt-in. The first run should use `--dry-run` and
  the publish command's own dry-run mode.
