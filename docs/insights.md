# Insights and the feedback loop

`engine/insights` reads how published reels performed, keeps the numbers and
comments next to each reel, records the owner's own ratings, and asks the
`performance-analyst` skill to turn all of it into a short list of learnings
that the next reels can use as **soft guidance**.

It is off by default (`insights.enabled` is empty) and reads only reels whose
`publish.json` target has a `remote_id` and `published_at` (see
[`publishing.md`](publishing.md)). Nothing here needs a channel name, a
language or a hosted server.

```text
publish.json ──► collect (metrics + comments) ──► reels/<id>/insights/*.jsonl
                                                         │
feedback add (or the portal) ──► reels/<id>/feedback.jsonl│
                                                         ▼
                        report (deterministic) ──► analyze (performance-analyst skill)
                                                         │  schema check + promotion/decay rules
                                                         ▼
                                  insights/learnings.json + learnings.md ──► pack always_include (soft)
```

## Commands

Run from the project root. The `insights` script is in `package.json`:

```bash
npm run insights -- collect --all             # every published reel, every enabled platform
npm run insights -- collect <reel-id>         # one reel
npm run insights -- collect --due             # only reels that owe a scheduled snapshot
npm run insights -- collect --all --dry-run   # print planned calls; no network, no token read
npm run insights -- due [--json]              # which snapshots are owed now
npm run insights -- report [--json] [--age 72]
npm run insights -- feedback add <reel-id> --rating 4 --text "hook landed, ending slow" --tags hook,pacing
npm run insights -- feedback list <reel-id> [--json]
npm run insights -- analyze                   # build input, run the analyst, validate, merge learnings
npm run insights -- analyze --ingest latest   # validate + merge after a manual-launcher run
npm run insights -- learnings [--all] [--json]
npm run insights -- learnings --init          # create an empty learnings.md (never overwrites)
npm run insights -- auth youtube-analytics    # optional second YouTube token (see below)
```

Global flags: `--project-root`, `--content-root`, `--plugin-root`, `--config`,
with the engine's defaults.

Exit codes: `0` ok (including a dry run and a manual-launcher "prepared"), `1`
a collect target or the analyst launch failed, `2` usage or config error, `3`
the analyst output failed schema validation, `5` missing credentials for
`auth youtube-analytics`.

## Setup

### Configuration

Add an `insights` object to `reel-it.config.json` (same file and lookup order as
the engine and the publisher). Unknown keys and wrong types fail loudly and name
the key.

```json
{
  "insights": {
    "enabled": ["instagram", "youtube"],
    "snapshot_ages_hours": [24, 72, 168, 672],
    "report_age_hours": 168,
    "rolling_window": 20,
    "min_n_for_lift": 10,
    "min_reels_for_active": 3,
    "decay_after_analyses": 4,
    "comments": { "enabled": true, "max_per_reel": 200, "sample_per_reel": 15 },
    "analyst": { "launcher": "", "agent": "performance-analyst", "model": "" },
    "youtube": { "analytics": true },
    "instagram": {
      "metric_groups": [
        ["views", "reach", "likes", "comments"],
        ["saved", "shares", "total_interactions"],
        ["ig_reels_avg_watch_time", "ig_reels_video_view_total_time"],
        ["reels_skip_rate"]
      ]
    },
    "http": { "timeout_ms": 30000 }
  }
}
```

| Key | Default | Effect |
|---|---|---|
| `enabled` | `[]` | Platforms `collect` may read: `instagram`, `youtube`. |
| `snapshot_ages_hours` | `[24, 72, 168, 672]` | Scheduled ages after `published_at` (about 1 d, 3 d, 7 d, 28 d). |
| `report_age_hours` | `168` | The matched age for the report. Younger reels are "immature": shown, not ranked. |
| `rolling_window` | `20` | The baseline is the median of the last N matched reels per platform. |
| `min_n_for_lift` | `10` | Below this baseline size the report never prints a lift percentage. |
| `min_reels_for_active` | `3` | Distinct reels a non-human learning must hold on before it becomes active. |
| `decay_after_analyses` | `4` | A non-human learning not reconfirmed in this many consecutive analyses is retired. |
| `comments.enabled` | `true` | Fetch comments during `collect`. |
| `comments.max_per_reel` | `200` | Most comments fetched per reel, per platform, per collect. |
| `comments.sample_per_reel` | `15` | Comment clusters per reel handed to the analyst (questions first, then most-liked). |
| `analyst.launcher` | `""` | `""` uses the engine's `launcher`; or any engine launcher kind (`manual`, `command`, `fake`, or an optional adapter). |
| `analyst.agent` | `"performance-analyst"` | Skill folder, and the `config/agents.yaml` stage key used to pick the model. |
| `analyst.model` | `""` | Explicit model id; empty = `stages.<agent>.primary` in the agents config, then the paid fallback. |
| `youtube.analytics` | `true` | Use the optional YouTube Analytics token when its keys are present. |
| `instagram.metric_groups` | see above | Metrics requested together. `impressions` and `plays` are refused (deprecated for Reels). |
| `http.timeout_ms` | `30000` | Per-request timeout. |

The Instagram Graph API version is **not** repeated here: insights use
`publish.instagram.api_version` from the same config file.

To pick the analyst's model, add a stage to `config/agents.yaml`:

```yaml
stages:
  performance-analyst:
    stage: S15
    router_role: analysis
    primary: your-analysis-model
```

### `.env` keys

Read from the process environment first, then `<project-root>/.env`. Values are
never printed or logged. Only these keys are read:

| Key | Needed for | Notes |
|---|---|---|
| `IG_ACCESS_TOKEN` | Instagram metrics and comments | The publisher's long-lived token. It must carry `instagram_business_manage_insights` and `instagram_business_manage_comments` in addition to the publishing permissions. |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN` | YouTube statistics (and comments when no API key) | The publisher's token. Its `youtube` (device flow) or `youtube.readonly` (loopback) scope covers `videos.list?part=statistics`. |
| `YOUTUBE_API_KEY` | YouTube comments (optional) | A Data API key for public comment threads. Sent in the `x-goog-api-key` header, never in a URL. Without it the OAuth token is tried and a 403 degrades to "no comments" with a note. |
| `YT_ANALYTICS_CLIENT_ID`, `YT_ANALYTICS_CLIENT_SECRET`, `YT_ANALYTICS_REFRESH_TOKEN` | YouTube watch-time metrics (optional) | A second token with `yt-analytics.readonly`. See below. |

A platform with no credentials is skipped with a one-line reason; the other
platform still runs.

### Instagram permissions

In the Meta app dashboard (Instagram API with Instagram Login), add the
`instagram_business_manage_insights` and `instagram_business_manage_comments`
permissions, then generate a new long-lived token for the account so it carries
them. A token without them returns an error per metric group; collect records
the metrics as missing with a note instead of failing the run.

### Optional: YouTube Analytics (average % viewed, watch time, shares)

The YouTube Analytics API needs the `yt-analytics.readonly` scope. Google does
not allow that scope for **TVs and Limited Input devices** clients, so a
device-flow publisher token cannot read it. Use a second OAuth client:

1. In the same Google Cloud project, enable the **YouTube Analytics API**.
2. Create an OAuth client of type **Desktop app**. Add the scope
   `.../auth/yt-analytics.readonly` to the consent screen.
3. Put the client in `.env`:

   ```dotenv
   YT_ANALYTICS_CLIENT_ID=...
   YT_ANALYTICS_CLIENT_SECRET=...
   ```

4. Run `npm run insights -- auth youtube-analytics`. It opens a temporary
   `127.0.0.1` callback server on a random port, prints the Google consent URL
   (with a random `state` and a PKCE S256 challenge), exchanges the code with
   the verifier, and writes `YT_ANALYTICS_REFRESH_TOKEN` to `.env`. It reuses the
   publisher's callback check (wrong path or state gets HTTP 400 and the server
   keeps waiting) and `.env` writer (only the `YT_ANALYTICS_*` keys change).
5. Sign in with the account that owns the channel. Testing-mode consent screens
   issue refresh tokens that expire after 7 days.

When the keys are absent, analytics metrics are skipped with a note and
`avg_view_pct`, `avg_watch_sec` and `shares` stay `null` for YouTube.

## Storage contract

All paths are under the content root (default `<project-root>/content`). Every
file is JSON or JSON Lines, UTF-8, one object per line. Readers must skip a
malformed or truncated line rather than fail. A UI can rely on these shapes.

### `reels/<id>/insights/<platform>.jsonl` — snapshots (append-only)

`<platform>` is `instagram` or `youtube`. One line per collect per platform.
Never rewritten.

```json
{
  "captured_at": "2026-12-12T12:00:00.000Z",
  "published_at": "2026-12-09T04:00:00.000Z",
  "age_hours": 80,
  "platform": "instagram",
  "remote_id": "17890000000000000",
  "metrics": {
    "views": 500, "likes": 25, "comments": 5, "shares": null, "saves": 12, "reach": 400,
    "avg_view_pct": null, "avg_watch_sec": 12.5, "skip_rate": null,
    "total_interactions": 50, "total_watch_sec": null
  },
  "missing": ["avg_view_pct", "shares", "skip_rate", "total_watch_sec"],
  "source": "instagram-graph",
  "due_age_hours": 72,
  "notes": ["instagram metric shares unavailable: HTTP 400 ..."]
}
```

| Field | Meaning |
|---|---|
| `metrics` | Always has the nine core keys `views, likes, comments, shares, saves, reach, avg_view_pct, avg_watch_sec, skip_rate`; extra platform keys may appear (`total_interactions`, `total_watch_sec` on Instagram; `duration_sec`, `minutes_watched`, `subscribers_gained` on YouTube). `null` = not available, **never** zero. |
| `missing` | Sorted names of every metric key whose value is `null` in this snapshot. |
| `avg_view_pct` | Percent 0–100. Native on YouTube with the analytics token. Instagram has none; the report derives it from `avg_watch_sec ÷ reel duration`. |
| `avg_watch_sec` | Seconds (Instagram's milliseconds are converted). |
| `skip_rate` | Instagram `reels_skip_rate` as returned (documented as a percentage). Lower is better. |
| `source` | `instagram-graph`, `youtube-data-api` or `youtube-data-api+youtube-analytics`. |
| `due_age_hours` | The scheduled age this snapshot satisfied, or `null` when no scheduled age was owed (an ad-hoc collect of a young reel). |
| `notes` | Redacted, non-secret notes: skipped sub-calls, degraded permissions, lag. |

### `reels/<id>/insights/comments-<platform>.jsonl` — comments (deduplicated)

```json
{"id": "c1", "text": "How long does it take?", "author": "viewer1", "like_count": 3, "published_at": "2026-12-10T00:00:00Z", "captured_at": "2026-12-12T12:00:00.000Z"}
```

Appended only when the comment `id` is new, so each id appears once. Text is
stored as received minus control and invisible characters; it is **untrusted**.
`author` is a public username: show it in a local UI if you like, but it is
never sent to the analyst.

### `reels/<id>/feedback.jsonl` — manual human feedback

```json
{"ts": "2026-12-12T12:00:00.000Z", "rating": 4, "text": "hook landed, ending slow", "tags": ["hook", "pacing"], "source": "cli"}
```

`rating` is an integer 1–5. `tags` are lowercase `[a-z0-9_-]`, up to 40
characters. `source` is `"cli"` or `"portal"`. Append-only: nothing in the
engine edits or deletes an entry, and the analyst receives **all** entries
verbatim (never sampled). A portal writing here should append one line with the
same shape and `source: "portal"`.

### `insights/learnings.json` — the learnings

```json
{
  "generated_at": "2026-12-12T12:00:00.000Z",
  "n_reels": 12,
  "n_with_data": 7,
  "analyses": 3,
  "summary": "…",
  "sample_note": "7 reels with 7-day data; patterns are hunches.",
  "learnings": [
    {
      "id": "lrn-0a1b2c3d4e",
      "statement": "Put the turn before the halfway point.",
      "kind": "do",
      "evidence": [{ "reel_id": "reel-a", "why": "view% #4/4, turn at 70%" }],
      "confidence": "low",
      "source": "metrics",
      "first_seen": "2026-12-12",
      "last_confirmed": "2026-12-12",
      "status": "proposed",
      "unconfirmed_runs": 0
    }
  ],
  "noise": [{ "statement": "reel-b's reach spike", "why": "one reel; could be chance" }],
  "next_tests": [{ "change": "…", "variable": "turn position", "hypothesis": "…" }]
}
```

`kind` is `do | avoid | test`; `confidence` `low | medium | high`; `source`
`metrics | comments | human | mixed`; `status` `proposed | active | retired`.
`noise` is the explicit noise/unknown section. `summary`, `sample_note`,
`noise` and `next_tests` reflect the latest analysis; `learnings` accumulate.

**Promotion and decay** (enforced by the engine, not the model):

- A **human** learning (`source: "human"`) is `active` immediately, its
  confidence is not capped, and it never decays. A "human" claim must cite a reel
  that has manual feedback; otherwise it is treated as `mixed`.
- Any other learning is `proposed` until its evidence covers at least
  `min_reels_for_active` distinct reels (default 3), then `active`.
- Confidence is capped: fewer reels than `min_reels_for_active` → `low`; fewer
  than `min_n_for_lift` reels with data → at most `medium`.
- A non-human learning not reconfirmed in `decay_after_analyses` consecutive
  analyses becomes `retired`. A later reconfirmation revives it. Retired items
  stay in the file for history.
- Evidence citing a reel the analyst was not shown is dropped; a learning with
  no remaining evidence is dropped.

### `insights/learnings.md` — the human-readable view

Sections: Active, Proposed, Next tests, Noise / unknown, then a retired count.
It opens by saying it is **soft guidance** and that binding pack rules win.

### `insights/runs.jsonl` — audit log

```json
{"ts":"…","action":"collect","result":"ok","dry_run":false,"due_only":true,"reel":null,"collected":3,"skipped":1,"failed":[]}
{"ts":"…","action":"analyze","result":"ok","run":"2026-12-12T12-00-00-000Z","active":2,"proposed":3,"retired":0,"dropped":0,"n_reels":12,"n_with_data":7}
```

`result` for collect: `ok` or `partial` (a target failed; `failed` lists
`{reel_id, platform, reason}` with redacted reasons). For analyze: `ok`,
`prepared` (manual launcher), `invalid` (schema errors listed) or `failed`.

### `insights/analyses/<stamp>/` — one folder per analyze run

`input.md` (what the analyst saw), `prompt.md` (skill + input + output
contract), `analysis.json` (the analyst's output) and `errors.txt` when the
output failed validation.

## The report

`report` is deterministic and model-free. Per reel and platform it picks the
**earliest snapshot at or after `report_age_hours`** (the matched age), then
computes likes, comments, shares and saves per view, average % viewed (native,
or `*` derived from watch seconds ÷ duration taken from `timing.json`
`totalSec`, then `script.json` `meta.duration_sec`, then YouTube's
`contentDetails.duration`) and skip rate. Each value is ranked `#k/n` against
the platform's rolling median of the last `rolling_window` matched reels, and
`vs median` counts how many metrics are on the better side. A percentage lift
appears only when that metric's baseline has at least `min_n_for_lift` reels.
Reels younger than the matched age are listed as `immature` and never ranked.

## The analyst

`analyze` writes `input.md` (the report table; per-reel file pointers to
`story.md`, `script.md`, `script.json`, `caption.txt`; **all** manual feedback;
comments clustered by near-duplicate text with questions first, then most-liked,
inside an untrusted-data block; the current learnings with their ids), composes
`prompt.md` from `skills/performance-analyst/SKILL.md` and its references, and
launches it through the engine's launchers:

- `manual` prints the prompt and stops; when your agent has written
  `analysis.json`, run `analyze --ingest latest`;
- `command` runs your configured agent CLI argv template (no shell);
- an optional engine adapter launcher is created by the engine's own factory;
- `fake` writes a canned, valid analysis (tests and offline smoke runs).

The output is validated against the contract in
`skills/performance-analyst/references/output-contract.md`. Invalid output exits
3, writes `errors.txt`, and leaves `learnings.json` untouched.

## Feeding learnings back into new reels

Learnings are **soft guidance**; a pack's lessons stay the binding rules. A pack
can show the current learnings to its writing stages by listing the file in
`pack.yaml`'s `always_include`. Paths there resolve against the pack directory,
then the project root, so with the default content root:

```yaml
always_include:
  - lessons/standing-rules.md          # binding
  - content/insights/learnings.md      # soft: performance learnings
```

Two caveats with today's engine:

1. **Create the file first.** A missing `always_include` file is reported to the
   stage as a blocking defect. Run `npm run insights -- learnings --init` (writes
   an empty, soft-labelled file; never overwrites) before adding the entry.
2. **Every stage sees it, under the "binding pack rules" heading.** The file
   itself states it is soft guidance and that binding rules win, which is the
   only safeguard today. A per-stage, explicitly soft include (for example
   concept, story and script stages only) would need a small engine change.

With a custom `--content-root` outside the project, use an absolute path in
`always_include`.

## Scheduling

Run `collect --due` hourly or daily: it collects only targets that owe a
snapshot. An age is owed when the reel is at least that old and no snapshot was
captured at that age or later, so a run that misses a window catches up with
one snapshot instead of several, and re-running is a no-op until the next age.
Run `analyze` weekly.

cron (Linux/macOS):

```cron
# collect owed snapshots at 15 minutes past every hour
15 * * * *  cd /path/to/project && npm run -s insights -- collect --due >> content/insights/cron.log 2>&1
# weekly analysis, Monday 06:30 (needs a non-manual analyst launcher)
30 6 * * 1  cd /path/to/project && npm run -s insights -- analyze >> content/insights/cron.log 2>&1
```

launchd (macOS), `~/Library/LaunchAgents/local.reel-it.insights.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>local.reel-it.insights</string>
  <key>WorkingDirectory</key><string>/path/to/project</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/npm</string><string>run</string><string>-s</string>
    <string>insights</string><string>--</string><string>collect</string><string>--due</string>
  </array>
  <key>StartInterval</key><integer>3600</integer>
  <key>StandardOutPath</key><string>/path/to/project/content/insights/launchd.log</string>
  <key>StandardErrorPath</key><string>/path/to/project/content/insights/launchd.log</string>
</dict>
</plist>
```

Load it with `launchctl load ~/Library/LaunchAgents/local.reel-it.insights.plist`.

## Safety notes

- **Read-only APIs.** Insights only issue `GET` requests to the platforms (plus
  the OAuth token endpoint). Hosts are allowlisted through the publisher's
  `HttpClient`: `graph.instagram.com`, `rupload.facebook.com`, the Google OAuth
  hosts, `www.googleapis.com`, `youtube.googleapis.com` and
  `youtubeanalytics.googleapis.com`. Redirects are re-checked on every hop.
- **No secrets in output.** Tokens, client secrets, refresh tokens and API keys
  are redacted from every log line, snapshot note and audit line. The API key is
  sent in a header, never in a URL. A dry run reads no token and makes no call.
- **Comments are untrusted.** Before the analyst sees them, comments are
  stripped of URLs, control characters, zero-width and bidi characters, code
  fences and delimiter look-alikes, capped in length, stripped of usernames, and
  placed inside an `UNTRUSTED_COMMENTS` block that the prompt and the skill tell
  the model to treat as data.
- **Human feedback is never down-weighted.** It is passed in full, learnings
  from it are active immediately and never decay, and the analyst cannot change
  a human learning's statement or source.
- **Honest numbers.** Missing is never zero; immature reels are not ranked; no
  lift percentage below `min_n_for_lift`; confidence is capped by evidence.
- **Platform caveats (not verified against live responses here).** Instagram
  insights can lag up to 48 hours and some Reels metrics are marked "in
  development" or estimated by Meta; `reels_skip_rate` units are stored as
  returned. YouTube Analytics data typically lags two to three days. The
  `x-goog-api-key` header is Google's documented alternative to the `key` query
  parameter.
