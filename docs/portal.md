# Portal (`reel-it portal`)

A local web desk for watching a reel move through the pipeline, reading every
stage prompt and review, checking the render, and approving/publishing. It runs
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
pipeline state; the only writes it can cause are through the publisher CLI.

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

Every reel under `reels/*` with both title fields, overall status, current stage,
stage progress, Instagram/YouTube publish badges, and approval state. Filters:
all, in progress, ready for review, approved, published, failed, dropped. The
top strip counts each filter, shows the voice-quota state, and refreshes every
5 seconds while the tab is visible.

### Reel detail

- **Stage timeline** — status, round, model, verdict, error, start/finish,
  wall-clock and attempts from the run ledger.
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
| POST | `/api/reels/:id/publish` | calls `publish cli publish --target ... [--dry-run]` |
| POST | `/api/reels/:id/update` | body `{ "target": "youtube", "dryRun"? }`; calls `publish cli update <id> --target youtube [--dry-run]` |
| POST | `/api/reels/:id/replace` | body `{ "target": "youtube", "confirm": true, "dryRun"? }`; calls `publish cli publish <id> --target youtube --replace [--dry-run]`. `confirm: true` is required (400 `confirm_required` otherwise) |

All POST routes need the session token. Reel detail carries a `release` object
(`missing`, per-target `allowed`/`blockers`, and `update`/`replace` gates) that
the front end uses to disable buttons; the CLI stays the enforcing gate.

## Tests

```bash
node --experimental-strip-types --test portal/tests/
```

The suite uses a committed fixture content root and checks reel listing, detail
parsing, path-traversal rejection, token enforcement on mutations, and HTTP 206
range responses.
