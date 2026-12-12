# Portal (`reel-it portal`)

A local web desk for watching a reel move through the pipeline, reading every
stage prompt and review, checking the render, approving/publishing, and then
seeing how the published reel performs and recording your own feedback. It runs
on your machine, reads the same content root the engine writes, and calls the
publisher CLI instead of reimplementing it.

The portal adds no runtime dependencies: a small Node HTTP server plus plain
HTML/CSS/JS, no CDN and no build step. It works offline.

## Start it

From a checkout of this repo:

```bash
node --experimental-strip-types portal/server.ts \
  --project-root . \
  --content-root content \
  --port 4377
```

The terminal prints one URL:

```text
reel-it portal: http://127.0.0.1:4377/?token=<random-session-token>
```

Open it in a browser. The token is generated for each start and is required for
every mutating request (approve/publish). If you reopen the page by hand, reuse
the printed URL; the page stores the token for the current tab session.

`npm run portal -- --project-root .` is a convenience alias.

| Flag | Default | Meaning |
|---|---|---|
| `--project-root <dir>` | current directory | project holding `packs/`, `content/`, config and renders |
| `--content-root <dir>` | `<project-root>/content` | where reel state lives |
| `--port <n>` | `4377` | local port; the server always binds `127.0.0.1` |

## What it reads

All data comes from files the engine already writes. The portal never edits
pipeline state. The writes it can cause are: approve/publish/update/replace
through the publisher CLI, `collect --due` and `analyze` through the insights
CLI, and one appended line in `reels/<id>/feedback.jsonl` per feedback form
submit (through the insights store writer).

| File | Used for |
|---|---|
| `reels/<id>/pipeline.json` | overall status, stage order, stage status/round/model/verdict/error/times, dropped reason |
| `reels/<id>/script.json` | title fields (`meta.title*`, `meta.series.title*`), scene table |
| `reels/<id>/story.md` | story section |
| `reels/<id>/caption.txt` | caption block |
| `reels/<id>/cover.png` | cover image |
| `reels/<id>/prompts/*.md` | per-stage prompt links and rendered text |
| `reels/<id>/reviews/*.json` | per-stage reviews, verdicts, scores, defects, line fixes |
| `reels/<id>/publish.json` | approval and per-target publish state (shared publish contract) |
| `ledger/runs.jsonl` | per-stage wall-clock and attempt counts |
| `.state/quota.json` | daily voice-request quota tile |
| `reels/<id>/insights/<platform>.jsonl` | Performance: latest metrics, per-view rates, views sparkline, snapshot schedule; dashboard view/like counts |
| `reels/<id>/insights/comments-<platform>.jsonl` | Performance: comments, newest first, with a count |
| `reels/<id>/feedback.jsonl` | Your feedback list (and where the form appends) |
| `content/plan/plan.yaml` | Content plan items (see [`plan.md`](plan.md)) |
| `content/plan/<idea>.yaml\|json` | One planned idea per file |
| `engine/pipeline/stages.yaml` | Stage personas, icons, summaries and checks |
| `insights/learnings.json` | Insights page: learnings, noise, next tests |
| `insights/runs.jsonl` | Insights page: recent collect/analyze runs |
| `reel-it.config.json` `insights` | snapshot ages, enabled platforms, report settings |

The insights files follow the storage contract in [`insights.md`](insights.md).
The portal imports the engine's insights readers, report and feedback writer
(`engine/insights/store.ts`, `report.ts`) instead of re-implementing them.

The final render is resolved in the same places the engine and renderer use,
first hit wins:

1. an existing `.mp4` artifact recorded on a stage in `pipeline.json`;
2. `reels/<id>/reel.mp4`;
3. `<project-root>/renders/<id>.mp4`;
4. `<repo>/renders/<id>.mp4`;
5. `<videoDir>/out/<id>.mp4` (renderer template default, or `dirs.videoDir` from project config);
6. any other `*.mp4` directly in the reel directory.

## Pages

### Dashboard

Every reel under `reels/*` with both title fields, overall status, current role,
stage progress, publish badges, approval state, and, once
snapshots exist, the latest view and like counts per platform. Filters:
all, in progress, ready for review, approved, published, failed, dropped. The
top strip counts each filter, shows the voice-quota state, and refreshes every
5 seconds while the tab is visible.

### Content plan

The **Content plan** link opens the editorial board: **Ideas**, **In
production**, **Ready to publish**, **Scheduled** and **Published**, read left
to right. Every item shows its title, one-line hook, planned date and sources
with clickable links. Live reels are merged into the matching column from
`pipeline.json` and `publish.json`; an in-production reel also shows the current
persona and stage progress, and a scheduled or published reel shows its links.
Plan files and the exact item shape are documented in [`plan.md`](plan.md).

### Team

The **Team** link answers "who does what?". Every stage persona appears in
pipeline order with its icon, summary, what it checks, the model the scoreboard
usually recommends for that stage, and that model's pass rate. The two
post-pipeline roles (Publisher and Analyst) follow the stage crew. The page is
built from `stages.yaml` plus the same scoreboard the Models page uses; nothing
is written. The full role table and the stage fields are in
[`stages.md`](stages.md).

### Reel detail

- **Stage timeline** — persona name and icon, status, round, model, verdict,
  error, start/finish, wall-clock and attempts from the run ledger. The stage id
  stays as a small grey tag and tooltip for debugging. A short summary and an
  expandable "what this role checks" list sit under each stage.
- **Prompts and reviews** — stage-linked prompt and review chips open a readable
  drawer. Reviews show the verdict, reviewer model, scores, defects and line
  fixes, with a raw-JSON toggle.
- **Script** — scene id, speaker, beat, text, background, with layout/props.
- **Story** — the prose story when present.
- **Media** — the render in a video player (HTTP range requests, so seeking
  works), cover image, contact sheet, and caption with a copy button.
- **Publish panel** — approve, publish to Instagram, YouTube or both, and a
  dry-run toggle. Real publishes ask for confirmation. The CLI's stdout/stderr
  is shown in an output console, and live post links appear when published.
  When the reel lacks a required item (title, caption or cover, per
  `publish.require`) the panel shows `Missing: ...` and the publish buttons are
  disabled with that reason as their tooltip; the dashboard card shows the same
  `Missing: ...` chip. For a reel already published to YouTube two more buttons
  appear: **Update title/description/thumbnail** (runs `update`) and
  **Re-upload (replace)** (runs `publish --replace` after a confirm dialog that
  warns the previous video is deleted). Both honour the dry-run toggle.
  A **Schedule** datetime picker sits next to the publish buttons. Empty means
  publish now. With a time (this browser's time zone, sent as an ISO instant)
  the buttons schedule instead: YouTube uploads private with `publishAt`,
  Instagram is stored as a pending entry that `publish run-scheduled` posts
  when due. Target cards show **Scheduled for** for a scheduled target.

- **Performance** — per platform: the latest snapshot's views, likes, comments,
  shares, saves, average % viewed, average watch, skip rate and reach (a
  missing value shows `—` with a tooltip naming why: the collector's note, or
  the platform not reporting it); per-view rates (computed by the engine's
  report normaliser, with a note when view % is derived); an inline SVG sparkline
  of views over snapshots; the scheduled snapshot ages as captured / due now /
  upcoming; collector notes; and the latest comments (newest first, with a
  count). Comment text is untrusted and is always rendered as text.
- **Your feedback** — a 1–5 star rating, free text and comma-separated tags
  (shown as chips). Saving appends one line with `source: "portal"` to
  `feedback.jsonl`; past entries are listed below the form, newest first.

### Models

The **Models** link opens the stage scoreboard built from `content/ledger/runs.jsonl`:

- one panel per stage with a sortable table (click a column header): model, composite
  rank, attempts, pass rate, first-attempt pass rate, mean review score, rework, error
  counts (quota / no-output / invalid), median and p90 wall time, average tokens,
  cost per attempt and **cost per passed output**;
- each panel is titled with the stage persona and keeps the stage id as a small grey
  tag, so the table reads as roles rather than code;
- the recommended model is badged and highlighted; models below the trust threshold
  are badged **too few** and never recommended;
- a recommendations panel at the top lists the best model per stage with up to two
  alternatives and the evidence (n, pass rate, score, median time, cost per pass).

Nothing on this page writes: it is a read of the ledger plus the project's price table
and policy. Apply a suggestion by editing `config/agents.yaml` or a project
model-preferences file; `pipeline scoreboard --suggest-prefs` writes a review-only diff.

### Insights

The **Insights** link in the header opens the account view:

- the deterministic report table from `engine/insights/report.ts` (rates at the
  matched age, `#k/n` rank against the rolling median, lift % only when the
  baseline is large enough, and a small-sample note when it is not);
- learnings from `learnings.json`, grouped active / proposed / retired, with
  kind, statement, source badge (human / metrics / comments / mixed),
  confidence and evidence links to each reel;
- **By feature**: pick a packaging feature (time bucket, hour, weekday, title
  style or length, caption style or length, ask type, emoji, hashtag count,
  hashtag set, each hashtag, cover hook words) or a content feature (duration,
  hook type, pillar, emotion) and see, per platform, each bucket's `n` and its
  median views and per-view rates against the overall median. Buckets under 3
  reels are marked **too few** and never compared; lift % appears only from
  `min_n_for_lift` reels;
- **What viewers said**: the latest analysis's comment clusters per reel
  (questions, confusions, praise, corrections, topic requests, as the analyst's
  paraphrase with a comment count) and the confusions with their script fix;
- **Topic requests** accumulated from comments, and the **Posting plan**
  suggestion (the one packaging variable to vary, what to keep the same, and
  the slots for the next reels);
- the latest analysis's noise / unknown section and next tests;
- the last 20 runs from `runs.jsonl`;
- **Collect now (due)** and **Run analysis** buttons. Each asks for
  confirmation, then runs `insights collect --due` or `insights analyze`
  through the CLI and shows its output in the output console. With the
  `manual` analyst launcher, the path of the `prompt.md` it wrote is shown.

Live updates poll every 5 seconds while the tab is visible; a stage that changes
state flashes briefly. The page keeps your scroll position across refreshes.

If `engine/publish/cli.ts` is not installed yet, the publish panel renders
disabled with an explanatory message and starts working as soon as the CLI
lands. No build step or restart of the portal is needed.

## Security model

- Binds `127.0.0.1` only.
- A random per-start session token is printed in the URL and required on every
  mutating request (`x-portal-token` header), which makes cross-site POSTs from
  another page fail.
- File reads are contained to the reel directory; static files are a three-file
  allowlist; media paths are resolved server-side from known candidates.
- `.env`, dotfiles, `.git` and `node_modules` are never served.
- The publisher CLI is started with an argument array, never a shell, and only
  `approve`, `publish`, `update` and `replace` are exposed; the portal never writes `publish.json`.
- The insights CLI is started the same way; only `collect --due` and `analyze`
  are exposed, and both need `confirm: true` in the body as well as the token.
- Feedback input is validated server-side before it reaches the engine's
  writer: rating an integer 1–5, text at most 4000 characters, at most 10 tags
  of at most 40 characters from `a-z 0-9 - _`. Anything else is a 400; nothing
  is silently dropped.
- Comment text and author names are untrusted. The API returns them as JSON
  strings and the front end only ever sets them as text, never as HTML.
- No tokens or secrets are logged. Publishing state and audit lines stay in the
  content root, owned by the publisher.

LAN/phone access is deliberately out of scope: the server is loopback-only.
A future change would need its own decision record (authentication, TLS, host
binding) before widening the bind address.

## API (used by the bundled front end)

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/health` | liveness and publisher availability |
| GET | `/api/reels` | summaries, totals, quota, publisher state |
| GET | `/api/reels/:id` | full detail: pipeline, stages, script, story, media, publish |
| GET | `/api/reels/:id/file?rel=...` | one reel-dir `.md`/`.txt`/`.json` file |
| GET | `/api/reels/:id/media/render` | mp4 with `Range` support |
| GET | `/api/reels/:id/media/cover` | cover image |
| GET | `/api/reels/:id/media/contact-sheet` | contact sheet |
| POST | `/api/reels/:id/approve` | calls `publish cli approve` |
| POST | `/api/reels/:id/publish` | body `{ "target", "dryRun"?, "at"? }`; calls `publish cli publish --target ... [--dry-run] [--at <ISO>]`. `at` must be ISO 8601 with `Z` or `±hh:mm` (400 `bad_at` otherwise); the CLI enforces "in the future" |
| POST | `/api/reels/:id/update` | body `{ "target": "youtube", "dryRun"? }`; calls `publish cli update <id> --target youtube [--dry-run]` |
| POST | `/api/reels/:id/replace` | body `{ "target": "youtube", "confirm": true, "dryRun"? }`; calls `publish cli publish <id> --target youtube --replace [--dry-run]`. `confirm: true` is required (400 `confirm_required` otherwise) |
| GET | `/api/models` | stage × model scoreboard: `{ generated_at, min_n, weights, totals, stages[{stage, recommended, alternatives, reason, too_few, rows[]}], personas }`; each row carries quality/time/cost metrics, error buckets and the composite rank. Built from the run ledger; read-only |
| GET | `/api/team` | `{ generated_at, crew[], error }`: every stage persona in pipeline order plus the two post-pipeline roles, each with `model`, `attempts`, `pass_rate`, `too_few`, `reason` and `alternatives` from the scoreboard |
| GET | `/api/plan` | `{ generated_at, columns[], totals, files, error }`: the five content-plan columns, each item carrying `title`, `hook`, `sources`, `target_date`, `priority`, `status` and, for live reels, `current_stage`, `progress` and `links` (see [`plan.md`](plan.md)) |
| GET | `/api/insights?by=<feature>` | `{ report, by_feature, learnings, runs, config, cli_available }` for the Insights page. `by_feature` is `{ feature, features[{name, kind, description}], report, error }`; `by` defaults to `time_bucket`, an unknown feature is 400 `bad_feature`. `learnings` carries `comment_clusters`, `topic_requests`, `confusions` and `posting_plan` |
| POST | `/api/reels/:id/feedback` | body `{ "rating": 1-5, "text"?, "tags"?: string[] \| "a,b" }`; appends one `feedback.jsonl` line with `source: "portal"`; returns `{ ok, entry, feedback }` |
| POST | `/api/insights/collect` | body `{ "confirm": true }`; runs `insights cli collect --due` |
| POST | `/api/insights/analyze` | body `{ "confirm": true }`; runs `insights cli analyze`; `promptPath` is set when the manual launcher prepared a prompt |

`GET /api/reels/:id` also carries `performance` (per platform: `latest.metrics`
and `latest.rates` as `{ value, why }` cells, `series`, `schedule`,
`comments.total/shown`), `feedback` (newest first) and `insightsError`.
`GET /api/reels` summaries carry `stats` (latest views/likes per platform, or
`null`).

The insights CLI writes `feedback add` entries with `source: "cli"`, so the
portal calls the same store writer (`addFeedback`) in-process for
`source: "portal"` rather than spawning the CLI.

All POST routes need the session token. Reel detail carries a `release` object
(`missing`, per-target `allowed`/`blockers`, and `update`/`replace` gates) that
the front end uses to disable buttons; the CLI stays the enforcing gate.

## Tests

```bash
node --experimental-strip-types --test portal/tests/
```

The suite uses a committed fixture content root and checks reel listing, detail
parsing, stage personas from `stages.yaml`, path-traversal rejection, token
enforcement on mutations, HTTP 206 range responses, performance and comments
from fixture snapshots (including a `<script>` comment served as text),
feedback token/validation/append, the Insights endpoint, the Team and Content
plan endpoints (plan files plus live reels), and token + confirm on
collect/analyze. Writes only happen in a temporary copy of the fixture; the
collect/analyze run uses an offline config (no enabled platform, fake analyst),
so no test touches the network.
