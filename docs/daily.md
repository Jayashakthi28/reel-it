# Nightly scout and daily reels

Two engine commands turn a channel pack into a small daily production line:

```bash
node --experimental-strip-types engine/pipeline/cli.ts scout --pack <pack>
node --experimental-strip-types engine/pipeline/cli.ts daily --pack <pack>
```

A midnight `scout` run on date `D` selects the picks for production date `D`
(the day that starts at midnight), and `daily` on `D` consumes those picks.
`--date YYYY-MM-DD` overrides the date for other workflows. Neither command
publishes anything unless `cadence.auto_publish` is turned on.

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
| `reels_per_day` | `1` | The scout's N: how many picks it selects for the production date. `daily` also creates at most this many reels per day (see below). |
| `max_parallel` | `1` | Reels the daily command runs at once. `1` is sequential. |
| `auto_publish` | `false` | Publish a reel after a PASS. Off leaves it at **Ready to publish**. |
| `publish_caps.instagram` / `.youtube` | `0` | Canonical per-platform daily publish cap; `0` means unlimited. |
| `research_stages` | `["S1","S2"]` | Early running stages that receive the idea's sources and why-now. |
| `min_score` | `0` | Lowest scout total score that can be selected. |

The canonical publish-cap shape is `cadence.publish_caps`. A project config
may instead use `cadence.budgets.instagram_posts_per_day` and
`cadence.budgets.youtube_uploads_per_day`; the canonical values win if both are
present. TTS stays on the existing top-level `ttsDailyLimit` (`0` = unlimited);
there is no second TTS knob. The daily command never starts a reel whose
declared `tts_requests` would exceed what is left today; it carries that idea to
the next run instead.

Environment overrides: `REEL_IT_CADENCE_PACK`, `REEL_IT_REELS_PER_DAY`,
`REEL_IT_MAX_PARALLEL`, `REEL_IT_AUTO_PUBLISH`.

## Pack inputs

The scout reads its topics and sources only from the pack, through
`skills/trend-scout/SKILL.md` and its `reads_from_pack` list. Two pack locations
are supported:

- `pack.yaml#scout` (preferred for categories): `scout.categories` and
  `scout.sources.{tiers,sources,news_sources}`.
- `domain.yaml` (existing fallback): `topic_areas` / `topic_categories`,
  `source_whitelist.{tiers,news_sources}` and optional `news_sources`.

Pack-level categories win when present; source tiers and news sources from both
locations are merged with pack-level entries first. A pack with no categories
or no sources fails loudly. A candidate's category must still match one of the
configured categories, and every candidate still needs at least two independent
opened sources on different hosts with a tier when accepted.

The scout also reads `catalog.json`, `characters/`, `formats.yaml`,
`language.yaml`, `theme/inventory.json` and `world-state.md`: what the channel
already covered, who can speak, which formats exist and which props are
drawable.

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
   carry `selected: true` and `target_date` (the run date by default); the rest
   remain backlog ideas.

Flags: `--pack` (or `cadence.pack`), `--date` (production date override),
`--run-date` (audit folder date), `--reels-per-day`, `--dry-run`, `--json`, and
`--adopt` (validate the output a manual agent already wrote). In manual mode the
command prints the prompt and stops; run it, then re-run with `--adopt`.
`--dry-run` resolves models but writes no plan file and launches nothing.

## What `daily` does

1. Reads the plan items selected for the date (scout picks, or hand-written
   `planned` items with that date), plus selected picks left over from
   earlier days, which stay due.
2. Schedules at most `reels_per_day` reels: carried-over reels already
   created on an earlier day, still unfinished, count first; the remaining
   slots go to the highest-score due picks, with ties going to the newest
   scout run. Due picks beyond the cap stay in the plan, untouched, and are
   due again the next day — however many scout runs wrote picks for the date,
   `daily` never creates more than `reels_per_day` reels in a day.
3. Checks the remaining voice budget. A reel that needs more
   `tts_requests` than are left is carried over; it is never started.
4. Creates a reel through the same path as `pipeline new`, using an `idea.md`
   concept file with the brief, why-now and sources. The plan item records the
   `reel_id`.
5. Runs the reel with the normal stage graph, at most `max_parallel` at a time.
   The stages named in `cadence.research_stages` receive an extra prompt section
   with the idea's sources and why-now; they may expand or reframe the idea but
   must keep the same story. After the run, the plan item records a short
   `refinement` note and any new sources.
6. Marks a PASS as `ready` ("Ready to publish"). Failed and dropped reels keep
   their notes; a reel that hits the voice gate mid-run is recorded as carried.
7. If `auto_publish` is true, publishes the PASS reels through the existing
   publish runner, respecting `publish.enabled` and the per-platform daily caps.
   Off by default: a human approves first.
8. Writes `<contentRoot>/plan/daily/<date>.md` and `.json` with the picks,
   per-reel status, models used, refinement notes, failures and publish results.
   The portal shows the newest summary on the Content plan page.

Flags: `--pack` (or `cadence.pack`), `--date`, `--max-parallel`,
`--until <stage>`, `--dry-run`, `--json`, `--auto-publish` /
`--no-auto-publish`. If no plan item is selected for the date, daily writes a
clear summary and exits non-zero instead of silently doing nothing. `--json`
reports `picks`, `no_picks`, per-reel `status`/`failures`, and carried items.

`--dry-run` never creates a reel, changes a plan item, publishes, or spends a
voice request. It reports the picks and would-run reels only.

## Exact commands

```bash
# Nightly: select the production date's picks (same calendar date by default)
node --experimental-strip-types engine/pipeline/cli.ts scout --pack <pack>
node --experimental-strip-types engine/pipeline/cli.ts scout --pack <pack> --dry-run --json

# Daily: produce today's selected picks, up to N in parallel
node --experimental-strip-types engine/pipeline/cli.ts daily --pack <pack>
node --experimental-strip-types engine/pipeline/cli.ts daily --pack <pack> --json
node --experimental-strip-types engine/pipeline/cli.ts daily --pack <pack> --max-parallel 2
node --experimental-strip-types engine/pipeline/cli.ts daily --pack <pack> --until S12 --dry-run
```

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
