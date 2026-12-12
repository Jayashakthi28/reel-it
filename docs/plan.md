# Content plan

The portal's **Content plan** page is an editorial board with five columns:

| Column | Holds |
|---|---|
| Ideas | Plan items with status `idea` or `planned`; nothing has started. |
| In production | Live reels still moving, with the current role and stage progress. |
| Ready to publish | Reels whose pipeline passed and which are not published or scheduled yet. |
| Scheduled | Plan items marked `scheduled`, and reels whose publish record has a scheduled target or a `scheduled_for` time. |
| Published | Plan items marked `published`, and reels with a published target. Links are shown when the record carries a URL. |

Live reels are merged in automatically from `content/reels/*/pipeline.json` and
`publish.json`, so the board never goes stale. Failed reels stay in **In
production** with their status, dropped reels are omitted, and a missing or
half-written file is ignored instead of failing the page.

## Plan file formats

Everything lives under the content root.

### One file

`<contentRoot>/plan/plan.yaml` (or `plan.yml`):

```yaml
items:
  - id: two-minute-rule
    title: The Two-Minute Rule
    hook: A short pause often works better than a long one.
    sources:
      - name: Field notes
        url: https://example.com/field-notes
      - https://example.org/study
    target_date: 2026-12-20
    priority: high
    status: planned
```

A bare list or an `ideas:` / `plan:` / `entries:` key works too. A single
object with an `id` or `title` is treated as one item.

### One file per idea

`<contentRoot>/plan/<file>.yaml`, `<contentRoot>/plan/<file>.yml` or
`<contentRoot>/plan/<file>.json`, or the same under
`<contentRoot>/plan/ideas/`. Each file may hold one item, a list, or an
`items:` list.

### Item fields

| Field | Required | Meaning |
|---|---|---|
| `id` | no | Stable short id. Derived from the title when omitted; duplicates get a numeric suffix. |
| `title` | yes | Working title. |
| `hook` | no | One line that says why someone should watch. |
| `brief` | no | A few sentences on the situation, wrong belief and mechanism (written by the scout). |
| `category` | no | The pack `topic_areas` category the idea belongs to. |
| `score` | no | The scout's 0-10 total score. |
| `why_now` | no | The dated change, event or seasonal window that makes the idea timely. |
| `selected` | no | `true` for the nightly scout's picks for `target_date`. |
| `refinement` | no | What research/production changed after the reel ran. |
| `sources` | no | A list of URLs or `{ name, url, tier }` entries. Named entries without a URL stay visible as plain text. |
| `target_date` | no | Date or datetime for the planned publish. For a scout pick, the day it is scheduled to be produced. |
| `priority` | no | Free-form rank (`high`, `2`, ...), shown as a chip. |
| `status` | no | `idea`, `planned`, `in-production`, `ready`, `scheduled` or `published`. Defaults to `idea`. |
| `reel_id` | no | The reel created from this idea (set by the daily run). |
| `managed` | no | `true` for engine-managed scout records; the daily runner only rewrites these. |

`planned` stays in **Ideas**; it records intent, not work in progress. A few
aliases are accepted (`doing`, `in-progress`, `done`, `live`, ...) and normalise
to the six canonical values.

## Nightly scout records

The engine CLI `scout` writes one engine-managed file per run date:

```text
<contentRoot>/plan/ideas/scout-<run-date>.yaml
```

It uses the same `items:` shape as `plan.yaml` and adds `category`, `score`,
`why_now`, `brief`, `selected` and `managed: true`. Every valid candidate is
written as a `status: idea` record. The day's picks carry `selected: true` and
a `target_date`; unselected candidates keep no date so they remain backlog. A
midnight scout run on date `D` selects for production date `D` (the day that
starts at midnight), and `daily` on `D` consumes those picks. Use `--date` to
select a different production date. The portal shows the ideas in **Ideas** with
the category, score, why-now and tiered sources.

Topic categories and news sources come only from pack config. Both locations
are supported, with the pack-level scout block taking precedence for
categories and both source lists merged (pack-level first):

```yaml
# packs/<channel>/pack.yaml
scout:
  categories:
    - id: <category-id>
      name: <display name>
  sources:
    tiers:
      - id: <tier-id>
        trust: highest
        hosts: [<host or source name>]
    sources:
      - name: <source name>
        url: https://example.org/story
        tier: <tier-id>
```

```yaml
# packs/<channel>/domain.yaml (existing fallback)
topic_areas:
  - id: <category-id>
    name: <display name>
source_whitelist:
  tiers: [...]
  news_sources: [...]
```

The engine never ships a topic or source list. See [`daily.md`](daily.md) for
the run, date and budget rules.

## Live reel details

For a reel, the board derives as much as it can and leaves the rest blank:

- **Title**: script metadata title fields, then the first heading of the concept
  file, then a publish-record title, then the reel id.
- **Hook**: script metadata `hook` / `logline` / `subtitle`, then the first
  paragraph of the concept file, then the first spoken line, then the first
  story or caption line.
- **Sources**: script metadata `sources`, then the concept file, then the
  `## Sources` section of `story.md`. Only http(s) URLs become links.
- **Date**: a scheduled target's `scheduled_for` time.
- **Progress**: passed stages over total stages in `pipeline.json`.
- **Links**: published or scheduled target URLs, labelled generically.

Concept paths are only read when they resolve inside the project, content or
repository root.

## API

`GET /api/plan` returns:

```json
{
  "generated_at": "2026-12-12T00:00:00.000Z",
  "columns": [
    { "key": "ideas", "label": "Ideas", "hint": "Not yet started", "items": [] }
  ],
  "totals": { "all": 1, "ideas": 1, "in-production": 0, "ready": 0, "scheduled": 0, "published": 0 },
  "files": ["plan.yaml", "paper-map.json"],
  "roles": [{ "id": "trend-scout", "persona": "Trend Scout" }],
  "daily": [{ "date": "2026-12-12", "text": "# Daily run - 2026-12-12" }],
  "error": null
}
```

Each item carries `key`, `origin` (`plan` or `reel`), `id`, `title`, `hook`,
`category`, `score`, `why_now`, `selected`, `refinement`, `target_date`,
`priority`, `status`, `sources`, `reel_id`, `current_stage`, `progress` and
`links`. `current_stage` includes the stage persona and icon when `stages.yaml`
defines them. `roles` carries the Trend Scout and Showrunner personas; `daily`
carries the latest daily summary files (`plan/daily/<date>.md`).

The route is read-only and tokenless, like the rest of the portal's reads.
