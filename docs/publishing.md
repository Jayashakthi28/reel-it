# Publishing a reel to Instagram or YouTube

The publisher takes one approved, reviewed reel and sends it to the official
platform API. It is **off by default**: publishing only happens when you enable
a target, approve the reel, and turn the dry run off. Nothing in this guide
needs a channel name, a particular language, or a hosted server.

The publisher reads the same render the pipeline already produces:

- `reel.mp4` in the reel directory (S11's output, reviewed by S12), or
  `dirs.rendersDir/<reel-id>.mp4` when the engine config sets `dirs.rendersDir`
- `caption.instagram.txt` and `caption.youtube.txt` (S12c), falling back to
  `caption.txt` when a platform file is absent
- `cover.png` (S12a)
- `script.json` → `meta.title_*` (first non-empty language key, then `title`)

## Safety model

1. **Approve first.** `publish` refuses any reel whose `approval.approved` is
   not true. Approval is a human decision; it is recorded in `publish.json`.
2. **The pipeline must have passed.** `pipeline.json`'s `overall` must be
   `passed`. A missing or unfinished pipeline is a refusal.
3. **Dry run first.** The default config has `dry_run: true`. A dry run makes
   no network call and reads no token. It writes `status: "queued"` and prints
   the exact API calls it would make.
4. **A real run needs two things:** `publish.dry_run` is `false` in the config
   **and** the command has no `--dry-run` flag. Either one keeps it simulated.
5. **Kill switch.** `publish.kill_switch: true` refuses every publish with exit
   code 4 and zero HTTP calls, even if the reel is approved.
6. **Every reel has a title, description and thumbnail.** `publish.require`
   (default `["title", "caption", "cover"]`) lists what a reel must have:
   `title` is a non-empty script meta title (`title_<lang>`, then `title`),
   `caption` is a non-empty `caption.instagram.txt`, `caption.youtube.txt` or
   `caption.txt` and `cover` is a `cover.png` with a valid PNG header. A missing item refuses the publish with exit 3, audited,
   with a reason such as `missing required: cover`. A dry run runs the same
   check and still prints the plan before refusing. `status` lists the missing
   items (`missing: title, cover`, and a `missing` array with `--json`).
7. **A published target is never uploaded twice.** Publishing a target whose
   status is `published` refuses with exit 3 unless you pass `--replace`
   (YouTube only). With `--target all`, already-published targets are skipped.
8. **No secrets in output.** Tokens and client secrets are redacted from every
   log line, error message, `publish.json` error and audit line.

## Commands

Run these from the project root. The `publish` script is in `package.json`:

```bash
# What does the record say?
npm run publish -- status <reel-id>
npm run publish -- status <reel-id> --json

# Approve a reviewed reel (independent of the pipeline; warns if not passed)
npm run publish -- approve <reel-id> --note "reviewed by a human"

# Simulate: no network, no token, prints the planned calls
npm run publish -- publish <reel-id> --target instagram --dry-run
npm run publish -- publish <reel-id> --target youtube --dry-run
npm run publish -- publish <reel-id> --target all --dry-run

# Real publish (only when publish.dry_run is false and --dry-run is absent)
npm run publish -- publish <reel-id> --target instagram
npm run publish -- publish <reel-id> --target youtube
npm run publish -- publish <reel-id> --target all

# Fix the title, description and thumbnail of an already published YouTube video
npm run publish -- update <reel-id> --target youtube [--dry-run]

# Re-upload to YouTube, then delete the previous video
npm run publish -- publish <reel-id> --target youtube --replace [--dry-run]

# Schedule instead of publishing now (see "Scheduled publishing" below)
npm run publish -- publish <reel-id> --target youtube --at 2026-12-20T18:30:00+05:30
npm run publish -- publish <reel-id> --target instagram --at 2026-12-20T18:30:00+05:30
npm run publish -- run-scheduled [--dry-run]   # from cron/launchd: posts due Instagram entries

# Account setup
npm run publish -- auth instagram
npm run publish -- auth youtube
npm run publish -- refresh-token instagram
```

Global flags: `--content-root <path>`, `--project-root <path>`,
`--plugin-root <path>`, `--config <path>`. The defaults are the engine's
defaults: the project root is the current directory, and the content root is
`<project-root>/content`.

Exit codes:

| Code | Meaning |
| --- | --- |
| 0 | success (or a completed dry run) |
| 1 | an upload attempted and failed |
| 2 | usage error (bad command, missing reel id or target, bad config) |
| 3 | a precondition refused the publish (approval, pipeline, target, render, quota) |
| 4 | the kill switch is on |
| 5 | credentials are missing (or account setup is incomplete) |

`--target all` runs the enabled targets in the order `instagram`, then
`youtube`. A failure in one target does not abort the other; the process exits
non-zero if anything failed or was refused.

## Instagram setup (non-developer walkthrough)

1. In the Instagram app, convert the account to a **professional** account
   (Business or Creator). Personal accounts cannot publish through the API.
2. Create an app at the Meta developer dashboard. Add the **Instagram** product
   and choose **Instagram Login** (Business Login for Instagram). The relevant
   permissions are `instagram_business_basic` and
   `instagram_business_content_publish`.
3. Add the Instagram account as an **Instagram tester** in the app dashboard,
   then accept the tester invitation inside Instagram.
4. In the dashboard's Instagram API setup, generate a **long-lived Instagram
   User access token**. Copy the token and the Instagram professional account
   ID.
5. Put them in the project's `.env` (see the key table below):

   ```dotenv
   IG_ACCESS_TOKEN=...
   IG_USER_ID=...
   ```

6. Run `npm run publish -- auth instagram`. It checks that both keys are
   present and prints what is missing without printing a value.
7. Long-lived Instagram tokens expire after about 60 days. Before expiry, run
   `npm run publish -- refresh-token instagram`; it refreshes the token and
   updates `IG_ACCESS_TOKEN` in `.env` without printing it.

## Instagram Login vs Facebook Login

Meta offers two Instagram APIs. The publisher supports both. Pick one with
`publish.instagram.login`.

| | Instagram Login | Facebook Login |
| --- | --- | --- |
| Config value | `"instagram"` (default) | `"facebook"` |
| Graph host | `graph.instagram.com` | `graph.facebook.com` |
| Upload host | `rupload.facebook.com` | `rupload.facebook.com` |
| `IG_ACCESS_TOKEN` holds | A long-lived Instagram User token | A Facebook Page access token |
| Token expiry | About 60 days; use `refresh-token instagram` | None, if the Page token came from a long-lived User token |

Both use the same endpoints, fields and `IG_USER_ID`. Only the host and the
token change.

Facebook Login needs a Facebook Page linked to a professional Instagram account.
It does not need a business portfolio. Use it when Instagram Login is not
available to you.

To set up Facebook Login:

1. Convert the Instagram account to a professional account. Link it to a
   Facebook Page you manage.
2. Create a Meta app and add **Facebook Login**.
3. In Graph API Explorer, get a User token with `instagram_basic`,
   `instagram_content_publish`, `instagram_manage_insights`,
   `instagram_manage_comments`, `pages_show_list` and `pages_read_engagement`.
4. Exchange it for a long-lived User token:
   `GET /oauth/access_token?grant_type=fb_exchange_token&client_id=<app-id>&client_secret=<app-secret>&fb_exchange_token=<short-lived-token>`.
5. With the long-lived User token, call `GET /{page-id}?fields=access_token`.
   The returned Page token does not expire.
6. Find the Instagram user id with
   `GET /{page-id}?fields=instagram_business_account`.
7. Put the Page token in `IG_ACCESS_TOKEN` and the id in `IG_USER_ID`. Set
   `"login": "facebook"` under `publish.instagram`.

`npm run publish -- auth instagram` prints these steps when a key is missing.
In Facebook mode, `refresh-token instagram` makes no network call. It says the
Page token does not expire and exits 0.

## Custom cover image (`cover_url`)

The Graph API sets a reel's designed cover only through `cover_url`: a **public
https image URL** that Instagram's servers fetch while they process the
container. There is no field that uploads the image bytes, and `thumb_offset`
can only pick a video frame — so without a public URL, the carefully designed
`cover.png` never becomes the reel's cover. The publisher has no hosted
storage, but a tunnel for the length of one publish call is enough.

With `"cover_mode": "cover_url"`, the publisher:

1. starts a loopback HTTP server on `127.0.0.1` (random port) that serves the
   reel's cover image at an unguessable random path,
   `/` + 32 random hex characters + `/cover.png` (in
   `upload_mode: "video_url"` the same server also serves the video — see
   [Instagram upload modes](#instagram-upload-modes-resumable-vs-video_url));
2. spawns the tunnel command from `publish.instagram.cover_tunnel` (an argv
   array; every `{port}` in it becomes the local port) and reads the public
   https URL it prints;
3. waits `cover_tunnel_warmup_ms` (default 10000) — Meta fetches `cover_url`
   **immediately** when the container is created, and a freshly printed tunnel
   hostname is usually not resolvable publicly yet — then probes
   `GET <public url>` every 3 s until it answers HTTP 200 with an image
   content-type, for at most `cover_tunnel_ready_timeout_ms` (default 60000);
4. creates the container with `cover_url` set to that public URL plus the
   random path. If Instagram still reports that it could not download the media
   (HTTP 400, `error_subcode` 2207052), the container creation is retried up to
   2 more times with a 10 s wait, still with the cover URL; if the last retry
   also fails, the container is re-posted **without** `cover_url` (with
   `thumb_offset`) and the publish continues;
5. once the container is `FINISHED` — or the publish fails, or the process gets
   Ctrl-C — kills the tunnel and closes the server.

The tunnel lives only for the publish call. Afterwards nothing is hosted, and
the URL is dead. Only the image is served, and the access token never goes to
the tunnel: it never appears in the tunnel command, its URL, or its output.

If the tunnel does not start (the binary is missing, the machine has no
outbound network, or no URL appears within 30 seconds), or the public URL never
becomes reachable within the ready timeout, the publish **falls back to
`thumb_offset`** with a logged warning, and the audit line records
`cover: "fallback_thumb_offset"`. The publish still succeeds — a cover problem
never fails a publish.

Any tunnel works. The default URL regex matches a cloudflared quick tunnel:

```json
{
  "publish": {
    "instagram": {
      "cover_mode": "cover_url",
      "cover_tunnel": ["cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:{port}"],
      "cover_tunnel_url_regex": "https://[a-z0-9-]+\\.trycloudflare\\.com",
      "cover_tunnel_warmup_ms": 10000,
      "cover_tunnel_ready_timeout_ms": 60000
    }
  }
}
```

- `cover_tunnel` is required for this mode: the config validation refuses
  `cover_mode: "cover_url"` without it. `cloudflared` must be installed and
  allowed to make an outbound connection; a quick tunnel prints a
  `https://<random>.trycloudflare.com` hostname on startup.
- For any other tunnel (ngrok, localhost.run, an SSH reverse tunnel), keep your
  tunnel's argv in `cover_tunnel` and set `cover_tunnel_url_regex` to a regular
  expression matching the public https URL your tunnel prints on stdout or
  stderr. The first match becomes the base URL.

A dry run prints the planned call without starting anything:
`cover_url=<tunnel>/<random>/cover.png`.

## Instagram upload modes (`resumable` vs `video_url`)

`publish.instagram.upload_mode` picks how the video reaches Instagram.

- **`resumable`** (default, backward compatible): the publisher uploads the mp4
  to `https://rupload.facebook.com/ig-api-upload/{version}/{container-id}` with
  `Authorization: OAuth`, then polls the container.
- **`video_url`**: the publisher creates the REELS container with
  `video_url=<public https URL>` and **no** `upload_type` — no video bytes are
  uploaded at all. Meta downloads the video itself while the container is
  processed; the publisher polls `status_code` until `FINISHED`, closes the
  tunnel, then calls `media_publish`.

Why `video_url` exists: in the field, the resumable upload path processes the
video synchronously and fails with a `ProcessingFailedError` at about 32
seconds for **any reel longer than ~30 seconds**, whatever the file size, and
chunked uploads (the `offset` header) deliver every byte but end in the same
error. The same reel published through a `video_url` container reached
`FINISHED` and published fine. If your reels are longer than 30 seconds, use
`video_url`.

In `video_url` mode the short-lived publish tunnel serves **both** files: the
video at `/<random>/reel.mp4` (with HTTP `Range` support — Meta may fetch the
mp4 in ranges) and, when `cover_mode: "cover_url"`, the cover at
`/<random>/cover.png`. One tunnel per publish, the same warmup and
reachability probes as the cover (Meta fetches the URLs the moment the
container is created), and the tunnel is always killed once the container is
`FINISHED`. Because Meta downloads the whole video, the container poll uses
`http.video_url_poll_timeout_ms` (default 15 minutes) instead of the resumable
`http.poll_timeout_ms`.

If the poll ends in `ERROR`, the platform's status text (for example
`Media upload has failed with error code 2207077`) is included in the error,
the `publish.json` error field and the audit line.

### Transcoding for Instagram (`instagram.transcode`)

The raw render may also be rejected through `video_url`: a 1080x1920 h264 High
render with a higher bit rate failed with `error code 2207077`, while the same
video re-encoded to Instagram's standard settings reached `FINISHED`. Set
`publish.instagram.transcode` to re-encode before anything is served or
uploaded. It is an argv array whose `{in}` becomes the render path and `{out}`
a temp file; the transcoded file is what is served or uploaded, and the temp
file is deleted afterwards. A transcode that exits non-zero fails the publish
with the tool's message (there is no point in shipping a file the platform
rejects).

The value below is the verified-working recipe (1080x1920, h264 High,
yuv420p, 30 fps, ~3500k video, aac 128k at 48 kHz, faststart):

```json
{
  "publish": {
    "instagram": {
      "upload_mode": "video_url",
      "transcode": [
        "ffmpeg", "-i", "{in}",
        "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-r", "30", "-b:v", "3500k", "-maxrate", "5000k", "-bufsize", "10000k",
        "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
        "-movflags", "+faststart", "{out}"
      ],
      "cover_tunnel": ["cloudflared", "tunnel", "--no-autoupdate", "--url", "http://127.0.0.1:{port}"],
      "cover_tunnel_warmup_ms": 10000,
      "cover_tunnel_ready_timeout_ms": 60000
    }
  }
}
```

The transcode runs locally with no shell: the argv is passed to the program
directly, so `{in}` and `{out}` never need quoting. A dry run prints the
transcode line and the planned calls without running anything.

## YouTube setup (non-developer walkthrough)

1. Create a Google Cloud project and enable the **YouTube Data API v3**.
2. Configure the OAuth consent screen. For a private test setup, choose
   **External** and **Testing**, and add your own Google account as a test user.
3. Create an OAuth client. Copy the client ID and client secret.

   **Which OAuth client type?**
   - **Desktop app**: uses the local loopback flow (`npm run publish -- auth youtube`).
   - **TVs and Limited Input devices**: uses the device flow (`npm run publish -- auth youtube --device`). A
     TV/limited-input client cannot use the loopback flow: Google rejects the `127.0.0.1` redirect
     (`invalid_request: Localhost URI is not allowed for 'NATIVE_DEVICE' client type`), and the CLI prints a
     hint to re-run with `--device`.

   An app whose consent screen is in **Testing** mode issues refresh tokens that expire after 7 days;
   publish the consent screen to production for a durable token.
4. Put them in `.env`:

   ```dotenv
   YOUTUBE_CLIENT_ID=...
   YOUTUBE_CLIENT_SECRET=...
   ```

5. Authenticate your account:
   - For a Desktop app client, run `npm run publish -- auth youtube`. It starts a temporary server on
     `127.0.0.1` on a random port, prints a Google consent URL, waits for the callback, exchanges the code,
     and writes the refresh token to `.env`. No token value is printed. The consent URL includes a random
     `state`; a missing or mismatched state, or any non-callback request, gets HTTP 400 while the server
     keeps waiting.
   - For a TVs and Limited Input devices client, run `npm run publish -- auth youtube --device`. It prints a
     verification URL and a user code, then polls Google until you approve on another device. It honours the
     polling interval and `slow_down` responses, and reports a denied or expired code. On success it writes
     the refresh token to `.env`.

   Both flows print the signed-in channel's title (from `channels.list?mine=true`) so you can confirm the
   right channel. No token value is printed, and only the `YOUTUBE_*` keys are written to `.env`.
6. Test-mode caveat: Google documents that an external app in **Testing**
   issues refresh tokens that expire after 7 days. Publish the consent screen to
   production if you need a durable token. Test users are also capped (currently
   100), and unverified apps show a warning and have lower limits.

The loopback flow requests `youtube.upload` and `youtube.readonly`. The device flow requests the broader
`https://www.googleapis.com/auth/youtube`, because Google only allows the `youtube` or `youtube.readonly`
scopes for limited-input devices; the broader scope still permits upload and token refresh.

## Configuration reference

Add a `publish` object to `<project-root>/reel-it.config.json`. The file is
found in the engine's usual order: `--config` / `REEL_IT_CONFIG`, then
`<project-root>/reel-it.config.json`, then the plugin's `engine/config.json`,
then `engine/config.example.json`. Unknown keys and wrong types fail loudly and
name the offending key.

```json
{
  "publish": {
    "enabled": ["instagram"],
    "dry_run": true,
    "kill_switch": false,
    "instagram": {
      "login": "instagram",
      "share_to_feed": true,
      "api_version": "v23.0",
      "upload_mode": "resumable",
      "transcode": [],
      "cover_mode": "thumb_offset",
      "thumb_offset_ms": 0,
      "cover_tunnel": [],
      "cover_tunnel_url_regex": "https://[a-z0-9-]+\\.trycloudflare\\.com"
    },
    "youtube": {
      "privacy": "private",
      "category_id": "22",
      "made_for_kids": false,
      "set_thumbnail": true,
      "notify_subscribers": false,
      "synthetic_media": null
    },
    "http": {
      "timeout_ms": 120000,
      "poll_interval_ms": 5000,
      "poll_timeout_ms": 600000
    }
  }
}
```

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `[]` | Targets that may publish. Values: `instagram`, `youtube`. An empty list refuses every target. |
| `dry_run` | `true` | When true, `publish` simulates. A real run requires `false` **and** no `--dry-run` flag. |
| `kill_switch` | `false` | When true, every publish refuses with exit code 4 before any HTTP call. |
| `require` | `["title", "caption", "cover"]` | Items every published reel must have. Any subset of `title`, `caption`, `cover`; `[]` disables the gate. |
| `instagram.login` | `"instagram"` | `instagram` uses graph.instagram.com (Instagram Login). `facebook` uses graph.facebook.com with a Page token (Facebook Login). See "Instagram Login vs Facebook Login". |
| `instagram.share_to_feed` | `true` | Also show the reel in the feed, not only the Reels tab. |
| `instagram.api_version` | `"v23.0"` | Graph API version in every Instagram URL. Change it when Meta deprecates the default. |
| `instagram.upload_mode` | `"resumable"` | `resumable` uploads the mp4 to rupload.facebook.com. `video_url` sends the container a public URL (served through the short-lived publish tunnel) and lets Meta download the video — see [Instagram upload modes](#instagram-upload-modes-resumable-vs-video_url). |
| `instagram.transcode` | `[]` | Optional local transcode run before upload or serving: an argv array whose `{in}` becomes the render path and `{out}` a temp file. The transcoded file is what is served or uploaded; the temp file is deleted afterwards. |
| `instagram.cover_mode` | `"thumb_offset"` | `thumb_offset` sends the frame offset. `none` omits the cover parameter. `cover_url` serves the local `cover.png` through a short-lived public tunnel and sends that URL — see [Custom cover image (`cover_url`)](#custom-cover-image-cover_url). |
| `instagram.thumb_offset_ms` | `0` | Frame position, in milliseconds, used as the reel cover (`cover_mode: "thumb_offset"`). |
| `instagram.cover_tunnel` | `[]` | Tunnel command exposing the local cover server, as an argv array; every `{port}` becomes the loopback port. Required for `cover_mode: "cover_url"`. |
| `instagram.cover_tunnel_url_regex` | trycloudflare hostnames | Regular expression matching the public https URL the tunnel prints on stdout or stderr. Any tunnel works. |
| `instagram.cover_tunnel_warmup_ms` | `10000` | Wait after the tunnel URL is parsed before the first reachability probe. A fresh tunnel hostname needs a moment to resolve publicly, and Meta fetches `cover_url` immediately. |
| `instagram.cover_tunnel_ready_timeout_ms` | `60000` | The public URL is probed every 3 s until it answers HTTP 200 with an image content-type, at most this long. If it never does, the publish falls back to `thumb_offset`. |
| `youtube.privacy` | `"private"` | `public`, `unlisted` or `private`. Start private. |
| `youtube.category_id` | `"22"` | YouTube video category id (22 is the generic "People & Blogs" category). |
| `youtube.made_for_kids` | `false` | Sent as `status.selfDeclaredMadeForKids`. |
| `youtube.set_thumbnail` | `true` | Send `cover.png` as the custom thumbnail after upload. Failure is non-fatal. |
| `youtube.notify_subscribers` | `false` | Sent as the `notifySubscribers` query parameter. |
| `youtube.synthetic_media` | `null` | `null` omits the disclosure. `true`/`false` sends `status.containsSyntheticMedia`. Set it when the video contains realistic altered or synthetic content. |
| `http.timeout_ms` | `120000` | Per-request timeout. |
| `http.poll_interval_ms` | `5000` | Instagram container poll interval. |
| `http.poll_timeout_ms` | `600000` | Maximum time to wait for an Instagram container to finish (`upload_mode: "resumable"`). |
| `http.video_url_poll_timeout_ms` | `900000` | The same, for `upload_mode: "video_url"`: Meta downloads the video first, which takes minutes on a slow uplink. |

## `.env` keys

The publisher reads the process environment first, then `<project-root>/.env`.
`.env` is gitignored; never commit it. Only the keys below are used.

| Key | Required for | Meaning |
| --- | --- | --- |
| `IG_ACCESS_TOKEN` | Instagram | Long-lived Instagram User access token (`login: "instagram"`), or a Facebook Page access token (`login: "facebook"`). |
| `IG_USER_ID` | Instagram | Instagram professional account id. |
| `YOUTUBE_CLIENT_ID` | YouTube | OAuth client id (Desktop app or TVs and Limited Input devices). |
| `YOUTUBE_CLIENT_SECRET` | YouTube | OAuth client secret for that client. |
| `YOUTUBE_REFRESH_TOKEN` | YouTube | Refresh token written by `auth youtube`. |

`auth youtube` and `refresh-token instagram` update only their own keys and
preserve every other line in `.env`.

## `publish.json` shape

One record per reel lives at `<content-root>/reels/<reel-id>/publish.json`. It
is created by `approve` (or by the first publish attempt) and updated
atomically as a real publish progresses.

```json
{
  "reel_id": "reel-id",
  "approval": {
    "approved": true,
    "approved_at": "2026-12-11T12:00:00.000Z",
    "note": "reviewed"
  },
  "targets": {
    "instagram": {
      "status": "published",
      "remote_id": "media-id",
      "url": "https://www.instagram.com/reel/.../",
      "published_at": "2026-12-11T12:01:00.000Z",
      "error": null,
      "attempts": 1,
      "dry_run": false,
      "scheduled_for": null
    },
    "youtube": {
      "status": "not_published",
      "remote_id": null,
      "url": null,
      "published_at": null,
      "error": null,
      "attempts": 0,
      "dry_run": false,
      "scheduled_for": null,
      "history": []
    }
  }
}
```

`history` lists the videos a target replaced, oldest first:
`{ "remote_id", "url", "replaced_at" }`. It is only written by `--replace`.

Statuses:

| Status | Meaning |
| --- | --- |
| `not_published` | Never published, or a pre-flight refusal left it untouched. |
| `queued` | A dry run recorded the intent; nothing was sent. |
| `uploading` | The binary upload is in progress. |
| `processing` | The platform accepted the upload and is processing it (Instagram poll, or YouTube upload finalization). |
| `published` | The last successful publish outcome. `remote_id`, `url` and `published_at` are set and retained by later failed or dry-run attempts. |
| `scheduled` | `publish --at` succeeded. YouTube: the video is uploaded private with `status.publishAt`; `remote_id` and `url` are set, `published_at` is `null` until `run-scheduled` records it live. Instagram: a pending entry with no `remote_id`; `run-scheduled` publishes it when due. `scheduled_for` holds the time. |
| `failed` | An attempt failed. `error` is a redacted message. |

`status` always describes the latest target action. Pre-flight refusals are the
exception: they are audited but leave the target exactly as it was, so the
previous status remains. `remote_id`, `url` and `published_at` describe the
**last successful publish outcome** and are never cleared by a later failed
attempt or dry run.

`attempts` counts publish attempts that reached the upload step, plus every dry
run. A credential refusal or a quota refusal before upload does not increment
it. It increments exactly once per target per run: Instagram after the quota
check passes, YouTube after the token refresh succeeds (before the resumable
init).

Pre-flight refusals (kill switch, not approved, pipeline not passed, target not
enabled, render missing, quota exhausted, credentials missing) do not modify the
target state at all. They only add an audit line and a message. `dry_run` is
true only after a simulated action; a real attempt sets it false.

`status --json` prints the raw record as one JSON object. When there is no
record it prints the same shape with `"found": false` added, and creates
nothing.

## `audit.jsonl` shape

Every publish action appends one JSON line to
`<content-root>/publish/audit.jsonl`. Parent directories are created as needed.

```json
{"ts":"2026-12-11T12:00:00.000Z","reel_id":"reel-id","target":"instagram","action":"publish","result":"published","remote_id":"media-id","url":"https://www.instagram.com/reel/.../"}
{"ts":"2026-12-11T12:00:00.000Z","reel_id":"reel-id","target":"all","action":"approve","result":"approved","note":"reviewed"}
{"ts":"2026-12-11T12:00:00.000Z","reel_id":"reel-id","target":"youtube","action":"thumbnail","result":"failed","error":"HTTP 500 ..."}
{"ts":"2026-12-11T12:00:00.000Z","reel_id":"","target":"instagram","action":"refresh-token","result":"refreshed","expires_in":5183944}
```

A dry run with `--target all` writes one line **per target** (`target` is
`instagram` and `youtube`), not one line with `target: "all"`. Account-level
actions (`auth`, `refresh-token`) use `"reel_id": ""`.

`target` is `instagram`, `youtube` or `all`. `action` is `publish`, `schedule`,
`run-scheduled`, `approve`, `auth`, `refresh-token` or `thumbnail`. `result` is
`published`, `scheduled`, `dry_run`, `refused`, `failed`, `approved`, `ok`,
`missing` or `refreshed`. Scheduled lines carry `scheduled_for`. Extra fields
are non-secret: remote ids, URLs returned by the platform, reason strings and
missing key names. No token, client secret or file path outside the content
root is written.

## What the publisher does per platform

### Instagram (Instagram API with Instagram Login or Facebook Login)

Host allowlist: `graph.instagram.com` and `rupload.facebook.com` with
`login: "instagram"`; `graph.facebook.com` and `rupload.facebook.com` with
`login: "facebook"`. The calls below are the same in both modes; `/{version}`
is on the mode's Graph host.

1. `GET /{version}/{ig-user-id}/content_publishing_limit?fields=quota_usage,config`
   and refuse when `quota_usage >= config.quota_total`.
2. `POST /{version}/{ig-user-id}/media` with `media_type=REELS`, `caption`,
   `share_to_feed`, the cover parameter (`thumb_offset`, `cover_url` through
   the short-lived tunnel — see
   [Custom cover image (`cover_url`)](#custom-cover-image-cover_url) — or
   neither) and the upload parameter: with
   `upload_mode: "resumable"` the container carries `upload_type=resumable`;
   with `upload_mode: "video_url"` it carries `video_url=<public https URL>`
   and no `upload_type` (see
   [Instagram upload modes](#instagram-upload-modes-resumable-vs-video_url)).
3. `resumable` mode only: `POST https://rupload.facebook.com/ig-api-upload/{version}/{container-id}`
   with `Authorization: OAuth <token>`, `offset: 0`, `file_size` and the raw mp4.
   In `video_url` mode this call does not happen; Meta downloads the video from
   the public URL itself.
4. Poll `GET /{version}/{container-id}?fields=status_code,status` until
   `FINISHED` (or `PUBLISHED`); `ERROR`/`EXPIRED` fail the target, with the
   platform's status text in the error. The poll timeout is
   `http.poll_timeout_ms` in resumable mode and
   `http.video_url_poll_timeout_ms` in video_url mode.
5. `POST /{version}/{ig-user-id}/media_publish` with `creation_id`.
6. Best-effort `GET /{version}/{media-id}?fields=permalink` to fill `url`; the
   video stays published if this read fails.

Access tokens are sent in the `Authorization` header for Graph calls and in
`Authorization: OAuth` for the resumable upload. The token-refresh endpoint is
the exception: it takes `access_token` in the query string, so its query is
redacted from errors and audit lines. It exists only for Instagram Login.

### YouTube (Data API v3 Shorts)

Host allowlist: `oauth2.googleapis.com`, `accounts.google.com`,
`www.googleapis.com`, `youtube.googleapis.com`.

1. Refresh an access token at `https://oauth2.googleapis.com/token`.
2. `POST https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status&notifySubscribers=false`
   with a JSON body containing `snippet.title`, `snippet.description`,
   `snippet.categoryId`, `status.privacyStatus`, `status.selfDeclaredMadeForKids`
   and, when configured, `status.containsSyntheticMedia`. The parameter is always
   sent as `true` or `false`, matching `publish.youtube.notify_subscribers`.
3. `PUT` the `Location` returned by the init call with the raw mp4. A `308`
   response resumes from the byte after the `Range` header. `200`/`201` finish.
4. When enabled, `POST https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=<id>&uploadType=media`
   with `cover.png`. A thumbnail failure is logged and audited, but the video
   remains published.
5. `remote_id` is the video id and `url` is
   `https://youtube.com/shorts/<id>`.

### Update a published video

`update <reel-id> --target youtube` refreshes a live video's metadata:

1. Refresh an access token.
2. `PUT https://www.googleapis.com/youtube/v3/videos?part=snippet` with
   `{ "id": "<remote_id>", "snippet": { "title", "description", "categoryId" } }`.
   The title, description and category are built exactly as `publish` builds
   them, so the same `#Shorts` suffix and limits apply.
3. When `publish.youtube.set_thumbnail` is true, `POST thumbnails/set` with
   `cover.png`. A thumbnail failure (commonly a 403 until the channel is
   verified) is a **warning**: the snippet update already succeeded, the
   command exits 0, the audit's `update` entry records `thumbnail: "failed"`,
   and a separate `action: "thumbnail", result: "failed"` entry carries the
   error.

It needs the target to be `published` with a `remote_id`, the `require` check to
pass and YouTube credentials. It does not need re-approval, and it does not
change `publish.json`. The snippet update is audited (`action: "update"`). `--dry-run`
(or `publish.dry_run: true`) prints the two calls and makes none.
`videos.update`, `thumbnails.set` on an existing video and `videos.delete` need
the broad `https://www.googleapis.com/auth/youtube` scope. The device flow
(`auth youtube --device`) requests it; a refresh token minted by the loopback
flow (upload and readonly scopes only) is refused with a 403, so re-run
`auth youtube --device` first if update or replace fails that way.

`update --target instagram` exits 2 with `unsupported: Instagram API cannot edit
a published reel's media`. To change an Instagram reel, delete it in the app and
publish again.

### Replace a published video

`publish <reel-id> --target youtube --replace` uploads the current render as a
new video. Only after that succeeds does it call
`DELETE https://www.googleapis.com/youtube/v3/videos?id=<previous id>`.

- `remote_id` and `url` move to the new video; the previous `remote_id`, `url`
  and `replaced_at` are appended to `history`.
- If the upload fails, nothing is deleted and the record still shows the live
  video as `published` (with `error` set).
- If the delete fails, the new video is already live: the failure is audited as
  `action: "delete_previous", result: "warning"` and the publish still exits 0.
- A replace dry run prints the upload plan and the `DELETE` line and leaves
  `publish.json` untouched.
- `--replace` is YouTube only; `--target instagram --replace` refuses (exit 3).
  The new video has a new URL and loses the old one's views and comments.

The title is `<meta title>` truncated so the whole string, including the
` #Shorts` suffix, is at most 100 characters. The description is the YouTube
caption (`caption.youtube.txt`, else `caption.txt`), truncated to 5,000
characters. Instagram publishes `caption.instagram.txt`, else `caption.txt`.

## Scheduled publishing

`publish <reel-id> --target ... --at <ISO datetime>` schedules instead of
publishing now. It is meant for posting-time experiments (see the posting plan
in [`insights.md`](insights.md)). Every gate still applies at schedule time:
approval, a passed pipeline, enabled targets, the render, the required title,
caption and cover, and the kill switch.

- `--at` must be an absolute ISO 8601 datetime **with a zone**: `Z` or an
  offset such as `+05:30`. A time without a zone, in the past, or less than a
  minute ahead exits 2 with no HTTP call. `--at` cannot be combined with
  `--replace`.
- **YouTube** has API scheduling. The video is uploaded now with
  `status.privacyStatus: "private"` and `status.publishAt: <time>` (YouTube
  requires `private` with `publishAt`, whatever `publish.youtube.privacy` says)
  and YouTube makes it public at that time. The thumbnail is set as usual. The
  target is recorded as `status: "scheduled"` with `scheduled_for`,
  `remote_id` and `url`; `published_at` stays `null`. A scheduled video counts
  as live: publishing it again is refused, `update` and `--replace` work on it.
- **Instagram has no API scheduling** (the Content Publishing API publishes
  immediately). `--at` therefore stores a **pending entry**: the target becomes
  `status: "scheduled"` with `scheduled_for` and no `remote_id`, nothing is
  sent to Instagram, and a warning is printed if the credentials are missing.
  Running `publish --at` again before it is due moves the time.
- `publish run-scheduled [--dry-run]` is the scheduler hook. For every reel it
  publishes Instagram entries whose time has come (through the normal gated
  publish path), and records YouTube schedules whose `publishAt` has passed as
  `published` with `published_at = scheduled_for` (no API call). It prints
  `nothing due` otherwise. A dry run, or `publish.dry_run: true`, only prints
  what it would do and changes nothing. A failed Instagram run is recorded as
  `failed` and is not retried automatically; a quota refusal leaves the entry
  pending for the next run.
- A scheduled dry run (`--at` with `--dry-run`) prints the plan, including
  `privacyStatus=private, publishAt=...`, and stores nothing.

Run `run-scheduled` every few minutes. cron:

```cron
*/5 * * * *  cd /path/to/project && npm run -s publish -- run-scheduled >> content/publish/scheduler.log 2>&1
```

launchd (macOS): use the plist pattern from [`insights.md`](insights.md#scheduling)
with `ProgramArguments` `npm run -s publish -- run-scheduled` and
`StartInterval` `300`. The machine must be awake at the scheduled time for an
Instagram entry to go out on time; a late run publishes it at the next run.

## Post features

After every successful publish or schedule (and when `run-scheduled` records a
YouTube schedule as live) the publisher writes
`<content-root>/reels/<reel-id>/insights/features.json`: the posting time in the
project's `insights.timezone`, and the title, caption, hashtag and cover-hook
features the insights loop compares. A problem writing it is a warning and
never fails the publish. See the `features.json` section of [`insights.md`](insights.md#storage-contract).

## What could not be verified

These points are deliberately called out rather than guessed. Verify them
against the current platform documentation before relying on them in production.

- **Instagram container `status` field.** Meta documents `status_code` on the
  container; this implementation also requests `status` and accepts it as a
  fallback because the shared contract names both. If Meta removes the extra
  field, the poll still works through `status_code`.
- **Instagram poll vocabulary.** Meta's current documented values are
  `IN_PROGRESS`, `FINISHED`, `PUBLISHED`, `ERROR` and `EXPIRED`. The contract's
  test fixture uses `PROCESSING`; the publisher therefore treats any
  non-terminal value as "keep polling" instead of requiring `IN_PROGRESS`.
- **`share_to_feed` in the resumable-create syntax.** Meta documents
  `share_to_feed` as a Reels parameter, but its resumable-upload example omits
  it from the sample query string. The publisher sends it because it is a
  documented Reels option; if a future API version rejects it, remove it from
  the container form.
- **Resumable upload with Instagram Login.** Meta's endpoint table notes that
  `upload_type=resumable` is only for apps that implemented Facebook Login for
  Business, while this project's contract specifies Instagram Login plus a
  resumable upload. The publisher follows the contract. If the API rejects that
  combination, the alternative is the standard `video_url` upload, which needs
  the mp4 on a public HTTPS server; this publisher does not host media publicly
  and therefore does not implement that path.
- **Instagram permalink.** `media_publish` returns a numeric media id, while a
  public reel URL uses a shortcode. The extra `fields=permalink` read is
  documented, but if it fails `url` stays `null` rather than being constructed
  from the media id. The exact shape of `permalink` was not confirmed against a
  live response in this environment.
- **Instagram API version.** The bundled default is `v23.0`. Meta's
  documentation currently shows `v27.0`; the version is configurable so a
  project can move forward without a code change. The default is not a claim
  that `v23.0` is the latest version.
- **Instagram publishing-limit inconsistency.** Meta's content-publishing guide
  mentions 100 API-published posts per 24 hours, while the
  `content_publishing_limit` reference describes `quota_total` as currently 50
  containers per 24 hours. The publisher trusts the API response and refuses
  only when the returned usage reaches the returned total.
- **Instagram token refresh.** The
  `/refresh_access_token?grant_type=ig_refresh_token` endpoint is documented by
  Meta and corroborated by multiple independent references, but the official
  authentication page could not be fetched in this environment. The refresh
  call is implemented; the token is passed in the query string and is redacted
  from errors and audit lines.
- **Facebook Login hosts.** Meta's content-publishing and resumable-upload
  pages document the same rupload URL
  (`https://rupload.facebook.com/ig-api-upload/{version}/{container-id}`) and
  the same `Authorization: OAuth` header for Facebook Login. Meta's examples
  send the Graph token either as `Authorization: Bearer` or `access_token`;
  the publisher keeps `Authorization: Bearer` on both hosts. The docs disagree
  on whether Facebook Login publishing wants a Page or a User token; a Page
  token with the `instagram_*` permissions is what this mode expects.
- **Instagram rupload 200 response shape.** The publisher assumes a successful
  resumable upload returns HTTP 200 (or another 2xx) with either an empty body,
  `{"success": true}`, or a body without an explicit `error` field; `debug_info`
  is logged as a warning. The exact JSON shape of a successful rupload response
  was not confirmed against a live response here.
- **Instagram upload modes.** In the field (2026-12-12), the rupload resumable
  path processed the video synchronously and failed with
  `ProcessingFailedError` at ~32 s for any reel longer than ~30 s (chunked
  uploads failed the same way), while a `video_url` container reached
  `FINISHED` and published. A raw render was also rejected through `video_url`
  with `error code 2207077` until it was re-encoded to the ffmpeg recipe
  documented above. Both findings are implemented as config-driven modes with
  the direct-upload path kept as the default for backward compatibility; if
  Meta fixes the resumable path, `resumable` works unchanged.
- **Instagram `cover_url`.** Meta documents `cover_url` as the way to set a
  custom cover thumbnail on a video container and requires a publicly
  reachable image URL. In production, Meta fetched the URL immediately after
  the container was created and rejected the container with
  `error_subcode` 2207052 while a fresh tunnel hostname had not resolved yet;
  once the hostname was publicly resolvable, the same URL was fetched fine.
  The publisher therefore warms up and probes the URL before creating the
  container, retries the container on 2207052, and keeps the tunnel up until
  the container is `FINISHED`.
- **Instagram `content_publishing_limit` shape.** The quota pre-flight assumes
  the response is `{"data": [{"quota_usage": ..., "config": {"quota_total": ...}}]}`
  and reads the first array element. If Meta returns a different shape, the
  quota check is skipped (it refuses only when both numbers are usable).
- **YouTube quota.** Older documentation describes `videos.insert` as 1,600
  units of a 10,000-unit daily quota. Current documentation describes a
  dedicated Video Uploads bucket: 1 unit per call, with default limits of 100
  uploads per day and 100 per minute per project. Which bucket applies depends
  on the project; check the Cloud console quota page.
- **YouTube `containsSyntheticMedia`.** Verified in the current `videos`
  resource: it is a writable `status` field for `videos.insert` and
  `videos.update`, echoed in write responses and not returned by `videos.list`.
  It is sent only when `publish.youtube.synthetic_media` is `true` or `false`.
- **YouTube thumbnail timing for Shorts.** Current documentation says a custom
  thumbnail for a Short should be set only after processing finishes
  (`processingDetails.processingStatus === "succeeded"`). The publisher sets it
  immediately after upload; it may not apply to a Short that is still
  processing. Failure is non-fatal either way.
- **YouTube `#Shorts` suffix.** The suffix is a convention for discovery, not an
  API requirement. YouTube does not require a hashtag to treat a vertical video
  as a Short.
- **YouTube `Location` host.** The resumable session URI is accepted from
  either `www.googleapis.com` or `youtube.googleapis.com`; both are allowlisted.
  The exact host returned by the API can vary.
- **OAuth loopback hardening.** The flow sends a random `state` with the
  authorization URL and verifies it on the callback; a mismatched state or any
  non-callback request gets HTTP 400 and the server keeps waiting. The flow does
  not add PKCE parameters. Google recommends PKCE for desktop clients; adding it
  would change the authorization URL and is left as a future hardening step.
- **Unverified-app upload limits.** Google's current documentation says videos
  uploaded from unverified API projects are not restricted to private viewing
  mode, which contradicts older advice. Test-mode consent screens still have
  the 7-day refresh-token expiry and the test-user cap. Confirm the current
  policy in the Cloud console before scheduling unattended uploads.
- **Instagram media format constraints.** The API documents MP4/MOV, H.264 or
  HEVC, AAC audio, 3 seconds to 15 minutes, and a 300 MB maximum for Reels.
  The publisher does not pre-validate the file beyond its presence; the platform
  returns the error if the render is outside those limits.

## Troubleshooting

- `refused: ... is not approved` — run `approve` after the human review.
- `refused: pipeline overall is running` — finish or retry the pipeline; only a
  `passed` pipeline can publish.
- `warning: the cover tunnel did not start ...` — the reel was published with
  `thumb_offset` instead of `cover_url` (audited as
  `cover: "fallback_thumb_offset"`). Check that the `cover_tunnel` binary is
  installed and can make an outbound connection; if you do not need the custom
  cover, set `cover_mode: "thumb_offset"` to skip the tunnel.
- `warning: ... did not serve the image within ...` — the tunnel printed a URL,
  but it never answered HTTP 200 with an image content-type within
  `cover_tunnel_ready_timeout_ms`; the reel was published with `thumb_offset`.
  Raise the ready timeout (or the warmup) if your tunnel is slow to propagate.
- `warning: Instagram could not fetch the cover image (subcode 2207052)` —
  Meta's container create answered `Media download has failed`: the cover URL
  was not fetchable at that moment. The publisher retries the container with
  the URL twice more (10 s apart) and then re-posts without `cover_url`
  (audited `cover: "fallback_thumb_offset"`). If this keeps happening, raise
  `cover_tunnel_warmup_ms`/`cover_tunnel_ready_timeout_ms` or use a tunnel
  whose hostnames resolve faster.
- `instagram: failed: ... ProcessingFailedError` — the resumable upload path
  fails for reels longer than about 30 seconds (the failure comes at ~32 s of
  processing, whatever the file size). Set
  `publish.instagram.upload_mode: "video_url"`, which lets Instagram download
  the video from the short-lived tunnel instead.
- `... Media upload has failed with error code 2207077` — the platform
  rejected the video encoding during processing. Set
  `publish.instagram.transcode` to the ffmpeg recipe in
  [Instagram upload modes](#instagram-upload-modes-resumable-vs-video_url) and
  re-publish.
- `refused: ... is not in publish.enabled` — add the target to the config.
- `refused: render mp4 missing` — check `reel.mp4` in the reel directory, or set
  `dirs.rendersDir` in the engine config.
- `refused: missing ... credentials` — add the key names printed by the error
  to `.env`, then run `auth` for that platform.
- `instagram: failed: HTTP ...` — read the redacted error in `publish.json` and
  `audit.jsonl`; re-run after fixing it. A failed target can be re-published;
  `attempts` increments each time.
- `youtube auth failed: timed out waiting for the YouTube authorization code (10 minutes)` — the loopback
  flow never received a callback. A TV/limited-input client is the usual cause: Google rejects the
  `127.0.0.1` redirect in the browser, so the CLI prints the `--device` hint and then times out. Re-run with
  `auth youtube --device`, or use a Desktop app OAuth client for the loopback flow.
- `youtube auth failed: the YouTube device code expired; re-run auth youtube --device` — approve the code
  before it expires (Google's device codes are short-lived).
- `youtube auth failed: YouTube authorization was denied; ...` — the request was rejected in the browser;
  re-run `auth youtube --device` and approve access.
- `youtube: failed: ... invalid_grant` — the refresh token expired or was
  revoked. Re-run `auth youtube` (or `auth youtube --device` depending on your
  client type).
