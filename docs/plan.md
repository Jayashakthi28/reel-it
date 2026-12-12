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
| `sources` | no | A list of URLs or `{ name, url }` entries. Named entries without a URL stay visible as plain text. |
| `target_date` | no | Date or datetime for the planned publish. |
| `priority` | no | Free-form rank (`high`, `2`, ...), shown as a chip. |
| `status` | no | `idea`, `planned`, `in-production`, `ready`, `scheduled` or `published`. Defaults to `idea`. |

`planned` stays in **Ideas**; it records intent, not work in progress. A few
aliases are accepted (`doing`, `in-progress`, `done`, `live`, ...) and normalise
to the six canonical values.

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
  "error": null
}
```

Each item carries `key`, `origin` (`plan` or `reel`), `id`, `title`, `hook`,
`target_date`, `priority`, `status`, `sources`, `reel_id`, `current_stage`,
`progress` and `links`. `current_stage` includes the stage persona and icon when
`stages.yaml` defines them.

The route is read-only and tokenless, like the rest of the portal's reads.
