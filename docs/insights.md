# Insights and the feedback loop

`engine/insights` reads how published reels performed, keeps the numbers and
comments next to each reel, records the owner's own ratings and each post's
packaging (posting time, title, caption, hashtags, cover), and asks the
`performance-analyst` skill to turn all of it into a short list of learnings,
the viewers' topic requests and confusions, and a one-variable posting plan
that the next reels can use as **soft guidance**.

It is off by default (`insights.enabled` is empty) and reads only reels whose
`publish.json` target has a `remote_id` and `published_at` (see
[`publishing.md`](publishing.md)). Nothing here needs a channel name, a
language or a hosted server.

```text
publish ──► reels/<id>/insights/features.json (posting time, title, caption, hashtags, cover)
publish.json ──► collect (metrics + comments) ──► reels/<id>/insights/*.jsonl
                                                         │
feedback add (or the portal) ──► reels/<id>/feedback.jsonl│
                                                         ▼
                        report (deterministic) ──► analyze (performance-analyst skill)
                                                         │  schema check + promotion/decay rules
                                                         ▼
                                  insights/learnings.json + learnings.md ──► pack soft_include
                                  insights/topic-requests.md + posting-plan.md ──► concept stage (soft_include)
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
npm run insights -- report --by time_bucket [--json]   # rates grouped by one feature
npm run insights -- features --backfill [--force]      # features.json for already published reels
npm run insights -- features [<reel-id>] [--json]      # list, or recompute one reel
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
    "timezone": "Europe/Berlin",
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
    "http": { "timeout_ms": 30000 },
    "features": {
      "ask_patterns": { "follow": ["\\bfollow\\b"], "save": ["\\bsave\\b"] },
      "story_patterns": ["^(when|one day)\\b"]
    }
  }
}
```

| Key | Default | Effect |
|---|---|---|
| `enabled` | `[]` | Platforms `collect` may read: `instagram`, `youtube`. |
| `timezone` | `"UTC"` | IANA time zone for posting-time features (hour, weekday, time bucket). An unknown name fails loudly. |
| `features.ask_patterns` | English follow / save / share / comment / tag patterns | Ask type → case-insensitive regex list, matched against caption lines that are not only hashtags. A project replaces the whole map, so add patterns for its own language here. `none` and `multiple` are reserved. |
| `features.story_patterns` | English story openers | Regexes that mark a caption's first line as a story. |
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

The Instagram Graph API version and login are **not** repeated here: insights
use `publish.instagram.api_version` and `publish.instagram.login` from the same
config file.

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
| `IG_ACCESS_TOKEN` | Instagram metrics and comments | The publisher's token. With Instagram Login it must carry `instagram_business_manage_insights` and `instagram_business_manage_comments`; with Facebook Login, `instagram_manage_insights` and `instagram_manage_comments`. Both in addition to the publishing permissions. |
| `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, `YOUTUBE_REFRESH_TOKEN` | YouTube statistics (and comments when no API key) | The publisher's token. Its `youtube` (device flow) or `youtube.readonly` (loopback) scope covers `videos.list?part=statistics`. |
| `YOUTUBE_API_KEY` | YouTube comments (optional) | A Data API key for public comment threads. Sent in the `x-goog-api-key` header, never in a URL. |
| `YT_ANALYTICS_CLIENT_ID`, `YT_ANALYTICS_CLIENT_SECRET`, `YT_ANALYTICS_REFRESH_TOKEN` | YouTube watch-time metrics and comments (optional) | A second token with `yt-analytics.readonly` and `youtube.force-ssl`. See below. |

A platform with no credentials is skipped with a one-line reason; the other
platform still runs.

### Instagram permissions

In the Meta app dashboard (Instagram API with Instagram Login), add the
`instagram_business_manage_insights` and `instagram_business_manage_comments`
permissions, then generate a new long-lived token for the account so it carries
them. A token without them returns an error per metric group; collect records
the metrics as missing with a note instead of failing the run.

### Instagram Login vs Facebook Login

Insights follow `publish.instagram.login`, like the publisher.

- `"instagram"` (default): calls go to `graph.instagram.com`.
  `IG_ACCESS_TOKEN` is the long-lived Instagram User token.
- `"facebook"`: calls go to `graph.facebook.com`. `IG_ACCESS_TOKEN` is a
  Facebook Page access token with `instagram_basic`,
  `instagram_manage_insights` and `instagram_manage_comments`.

The metric names, the `/insights` and `/comments` paths and the fields are the
same on both hosts. Facebook Login needs a Facebook Page linked to a
professional Instagram account. It does not need a business portfolio. See
`docs/publishing.md` for how to get the Page token.

### YouTube comments: which credential reads them

`commentThreads.list` is tried with each available credential in this order; a
401 or 403 moves on to the next one:

1. the **Desktop analytics token** (`YT_ANALYTICS_*`), when it carries
   `youtube.force-ssl` (every token from `insights auth youtube-analytics` does
   since this scope was added; re-run it once if yours is older);
2. the **API key** (`YOUTUBE_API_KEY`), sent in the `x-goog-api-key` header;
3. the **publisher token** (`YOUTUBE_*`).

The device-flow publisher token (scope `youtube`, from `publish auth youtube
--device`) is answered **403 insufficientPermissions** on `commentThreads`;
this was confirmed on a live call. So with only the publisher token, comments
are skipped with a note such as `youtube comments unavailable (HTTP 403):
refused by publisher token HTTP 403 insufficientPermissions; run insights auth
youtube-analytics (adds youtube.force-ssl) or set YOUTUBE_API_KEY`. Statistics
still come from the publisher token, and the snapshot is still written. When a
fallback credential succeeds, a note names the one that worked.

### Optional: YouTube Analytics + comments (average % viewed, watch time, shares, comment threads)

The YouTube Analytics API needs the `yt-analytics.readonly` scope, and reading
comment threads with OAuth needs `youtube.force-ssl`. Google does not allow
those scopes for **TVs and Limited Input devices** clients, so a device-flow
publisher token cannot read them. Use a second OAuth client; one sign-in gives
both:

1. In the same Google Cloud project, enable the **YouTube Analytics API**.
2. Create an OAuth client of type **Desktop app**. Add the scopes
   `.../auth/yt-analytics.readonly` and `.../auth/youtube.force-ssl` to the
   consent screen.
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
`avg_view_pct`, `avg_watch_sec` and `shares` stay `null` for YouTube. The
consent URL requests both scopes (space-separated); with `youtube.analytics:
false` the token is still used for comments.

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

### `reels/<id>/insights/features.json` — post features

Written by the publisher after a successful publish or schedule, and by
`features --backfill` / `features <reel-id>`. Deterministic: computed from
`publish.json`, `script.json`, `caption.txt`, `cover-brief.json` and the
duration.

```json
{
  "version": 1,
  "reel_id": "reel-a",
  "computed_at": "2026-12-12T12:00:00.000Z",
  "timezone": "Europe/Berlin",
  "targets": {
    "youtube": {
      "status": "published",
      "remote_id": "abc123",
      "time": {
        "at": "2026-12-11T19:24:48.891Z", "source": "published_at", "timezone": "Europe/Berlin",
        "local_date": "2026-12-11", "hour": 20, "weekday": "Fri", "time_bucket": "evening"
      }
    }
  },
  "title": { "text": "…", "length": 34, "is_question": true, "has_number": false, "has_emoji": false },
  "caption": {
    "chars": 412, "lines": 9, "first_line": "…", "first_line_style": "question",
    "ask_type": "follow", "asks": ["follow"], "emoji_count": 1
  },
  "hashtags": { "list": ["Gardening", "Tips"], "count": 2 },
  "duration_sec": 74.2,
  "cover": { "hook_text": "…", "words": 5, "chars": 31 },
  "script": { "hook_type": "question", "pillar": "story", "emotion": "warmth" }
}
```

| Field | Rule |
|---|---|
| `targets.<p>.time` | Only for targets that are `published` (the real `published_at`) or `scheduled` (`scheduled_for`, the go-public time). `source` says which. |
| `time_bucket` | Local hour: `early_morning` 05–08, `morning` 08–12, `afternoon` 12–17, `evening` 17–21, `night` 21–05. |
| `title` | From the script meta title (`title_<lang>`, then `title`). `is_question` = contains `?`; `has_number` = any decimal digit; `has_emoji` = any pictographic emoji. |
| `caption.first_line_style` | `question` (has `?`), else `number` (has a digit), else `story` (opens with a quote or matches `features.story_patterns`), else `claim`. |
| `caption.ask_type` | The single matching ask type from `features.ask_patterns`, `multiple`, or `none`. Hashtag-only lines are ignored. |
| `hashtags` | `#tag` tokens in the caption (letters, marks, digits, `_`), in order, deduplicated case-insensitively. |
| `duration_sec` | `timing.json` `totalSec`, else script meta duration, else a YouTube snapshot's `duration_sec`. |
| `cover` | `cover-brief.json` `hookText`, or `null` when there is no brief. |
| `script` | `script.json` `meta.hook_type`, `meta.pillar`, `meta.emotion` when present. |

`features --backfill` writes the file for every published or scheduled reel
that lacks one (no network call); `--force` recomputes all of them. A reel with
no published or scheduled target is skipped.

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
  "next_tests": [{ "change": "…", "variable": "turn position", "hypothesis": "…" }],
  "comment_clusters": [{ "reel_id": "reel-a", "kind": "question", "summary": "how long to soak", "comment_ids": ["c1", "c4"] }],
  "topic_requests": [{ "topic": "mulching", "evidence": [{ "reel_id": "reel-a", "comment_id": "c3" }], "note": "", "first_seen": "2026-12-12", "last_seen": "2026-12-12" }],
  "confusions": [{ "reel_id": "reel-a", "point": "what the tool is", "suggested_fix": "show it when named", "comment_ids": ["c5"] }],
  "posting_plan": {
    "variable": "time_bucket",
    "hold_constant": ["hashtag_set", "caption_style"],
    "rationale": "every reel so far went out in the evening",
    "slots": [{ "order": 1, "value": "morning", "at": null, "note": "" }, { "order": 2, "value": "evening", "at": null, "note": "" }]
  }
}
```

`kind` is `do | avoid | test`; `confidence` `low | medium | high`; `source`
`metrics | comments | human | mixed`; `status` `proposed | active | retired`.
`noise` is the explicit noise/unknown section. `summary`, `sample_note`,
`noise`, `next_tests`, `comment_clusters` and `confusions` reflect the latest
analysis; `learnings` and `topic_requests` accumulate (a topic is merged by its
normalised text and gains evidence). `posting_plan` is the latest plan; an
analysis that omits it keeps the previous one. Comment ids must be ids the
analyst was shown: any other id is dropped, and an item left without an id is
dropped.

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

### `insights/topic-requests.md` and `insights/posting-plan.md` — soft files

Written by every successful `analyze` (and created empty by `learnings
--init`). `topic-requests.md` lists the requested topics (most evidence first),
the confusions with their script fix, and the recurring questions; it contains
the analyst's paraphrases, never raw comment text. `posting-plan.md` states the
one packaging variable to vary, what to keep the same and the slots for the
next reels. Both open by saying they are soft guidance. Feed them to the
concept stage with `soft_include` (see below).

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

### By feature (`report --by <feature>`)

`report --by <feature>` groups the matched-age rows by one feature's buckets
(read from `features.json`) and shows, per platform, each bucket's `n`, the
bucket's reel ids (in JSON), and the bucket's median views, likes, comments,
shares and saves per view and view% next to the platform's overall median.

| Feature | Side | Buckets |
|---|---|---|
| `time_bucket`, `hour`, `weekday` | packaging | posting time in `insights.timezone` |
| `title_style`, `title_length`, `title_emoji` | packaging | question / number / statement; `<=30`, `31-60`, `>60`; emoji or not |
| `caption_style`, `caption_length`, `caption_lines`, `ask_type`, `caption_emoji` | packaging | first-line style; `<=150`, `151-500`, `>500`; `1-3`, `4-6`, `7+`; the ask; `0`, `1-2`, `3+` |
| `hashtag_count`, `hashtag_set`, `hashtag` | packaging | `0`, `1-3`, `4-5`, `6+`; the exact sorted set; each tag (a reel counts in every tag it uses) |
| `cover_hook_words` | packaging | `1-3`, `4-5`, `6+`, `no cover brief` |
| `duration`, `hook_type`, `pillar`, `emotion` | content | `<30`, `30-59`, `60-89`, `90+` seconds; the script meta labels |

Honesty rules: a bucket with fewer than **3** reels is marked `too few`; its
medians are shown but it is never compared (`vs_overall` is `null`). A bucket
is marked `^` / `v` (above / below the overall median) otherwise. A lift
percentage appears only when the bucket **and** the platform both have at least
`min_n_for_lift` matched reels. Immature reels are left out and counted; reels
without `features.json` are named in the notes. The report says plainly that
buckets differ in more than one feature, so a difference coincides with the
feature rather than proving it. `--json` prints the same data; an unknown
feature exits 2 and lists the valid names.

## The analyst

`analyze` writes `input.md` (the report table; per-reel file pointers to
`story.md`, `script.md`, `script.json`, `caption.txt`; a `packaging:` and a
`content:` line per reel from `features.json`; by-feature tables for the time
bucket, weekday, title style, caption style, ask type, hashtag count, cover hook
words, duration and hook type; **all** manual feedback; comments clustered by
near-duplicate text with questions first, then most-liked, each cluster with its
comment ids, inside an untrusted-data block; the current learnings with their
ids), composes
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

Besides learnings, the analyst separates **packaging** (time, title, caption,
hashtags, cover) from **content** (hook, story, turn, fact, length) per reel
(`feature_attribution`), clusters every comment into questions, confusions,
praise, corrections and topic requests (`comment_clusters`), and writes
`topic_requests` (with evidence comment ids), `confusions` (reel, point,
suggested script fix) and a `posting_plan` that varies exactly **one**
packaging variable across the next reels (for example the next three at
different time buckets with the same hashtag set). The schema enforces one
variable, a `hold_constant` list that does not contain it, and at least two
different slot values. Schedule the slots with `publish --at` (see
[`publishing.md`](publishing.md#scheduled-publishing)).

## Feeding learnings back into new reels

Learnings are **soft guidance**; a pack's lessons stay the binding rules. Show
them to the creative stages only with the pack's `soft_include` key (see
`docs/packs.md`). The file is inlined under a separate "Soft guidance" heading,
capped at `soft_include_cap` (default 12000 characters) with a truncation note,
and a missing or empty file is silently omitted, so no stage is ever blocked.
Do not list the learnings in `always_include`, which is binding and blocks on a
missing file.

```yaml
soft_include:
  - path: "{contentRoot}/insights/learnings.md"
    stages: [S4a, S4, concept-lead]   # stage ids or agent names
    heading: Performance learnings    # optional
```

Point the concept stage at the comment-driven files the same way, so recurring
questions, confusions and topic requests shape the next reels and the posting
plan is in view when a reel is planned:

```yaml
soft_include:
  - path: "{contentRoot}/insights/topic-requests.md"
    stages: [S3, concept-lead]
    heading: Viewer topic requests and confusions
  - path: "{contentRoot}/insights/posting-plan.md"
    stages: [S3, concept-lead]
    heading: Posting plan
```

`{contentRoot}` follows the configured content root, so a custom
`--content-root` needs no change. `npm run insights -- learnings --init` is
optional now; the file may simply not exist yet.

## Scheduling

Run `collect --due` hourly or daily: it collects only targets that owe a
snapshot. A YouTube video scheduled with `publish --at` is collected only after
its `publishAt` time, and its age counts from that time. Run `publish
run-scheduled` every few minutes if you schedule Instagram posts. An age is owed when the reel is at least that old and no snapshot was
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
  `HttpClient`: `graph.instagram.com` (or `graph.facebook.com` with
  `publish.instagram.login: "facebook"`), `rupload.facebook.com`, the Google OAuth
  hosts, `www.googleapis.com`, `youtube.googleapis.com` and
  `youtubeanalytics.googleapis.com`. Redirects are re-checked on every hop.
- **No secrets in output.** Tokens, client secrets, refresh tokens and API keys
  are redacted from every log line, snapshot note and audit line. The API key is
  sent in a header, never in a URL. A dry run reads no token and makes no call.
- **Comments are untrusted.** Comment ids are restricted to `[A-Za-z0-9_.:-]`
  before they reach the prompt, and only ids the analyst was shown survive in
  the outputs. The soft files carry the analyst's paraphrases, never raw text.
  Before the analyst sees them, comments are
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
