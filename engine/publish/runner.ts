// Publish orchestration: preconditions, dry-run plans, real uploads, audit.
//
// Exit codes are stable (see types.ts EXIT): 2 usage, 3 refusal, 4 kill switch,
// 5 missing credentials, 1 upload failure, 0 success. A `--target all` run
// continues after one target fails and returns the most specific non-zero code.
import { existsSync, readdirSync, statSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type { EngineRoots } from "../pipeline/paths.ts";
import { loadInsightsConfig } from "../insights/config.ts";
import { recordFeatures } from "../insights/features.ts";
import type { FeatureHeuristics } from "../insights/types.ts";
import { reelDirOf, SLUG_RE } from "../pipeline/state.ts";
import type { TunnelSpawner } from "./cover-tunnel.ts";
import {
  HttpClient, instagramGraphBase, instagramHosts, YOUTUBE_HOSTS, redact, scrubError, type Log,
} from "./http.ts";
import { envFilePath, loadProjectEnv, upsertEnvFile } from "./env.ts";
import { checkInstagramQuota, publishToInstagram, refreshInstagramToken } from "./instagram.ts";
import { assertReelId, captionFor, missingRequired, readPipelineOverall, resolveReelInputs, type ReelInputs } from "./reel.ts";
import { appendAudit, readOrCreatePublishRecord, readPublishRecord, writePublishRecord } from "./store.ts";
import {
  emptyPublishRecord,
  EXIT,
  isPublishTarget,
  PUBLISH_TARGETS,
  PublishRefusal,
  type AuditEntry,
  type InstagramConfig,
  type PublishConfig,
  type PublishRecord,
  type PublishStatus,
  type PublishTarget,
  type PublishTargetOrAll,
  type PublishTargetState,
  type YouTubeConfig,
} from "./types.ts";
import {
  authYouTube as runYouTubeAuth,
  buildYouTubeSnippet,
  buildYouTubeVideoPayload,
  deleteYouTubeVideo,
  refreshYouTubeAccessToken,
  setYouTubeThumbnail,
  updateYouTubeSnippet,
  uploadToYouTube,
  youtubeCredentials,
  youtubeTitle,
} from "./youtube.ts";

export interface PublishRunnerDeps {
  roots: EngineRoots;
  config: PublishConfig;
  /** Engine config dirs.rendersDir, already resolved to an absolute path. */
  rendersDir?: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log?: Log;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  /** Injectable publish-tunnel spawner for `cover_url`/`video_url` (tests). */
  spawnTunnel?: TunnelSpawner;
  /** Injectable transcode spawner for `publish.instagram.transcode` (tests). */
  spawnTranscode?: TunnelSpawner;
  /** Injectable fetch for the media-URL reachability probes (tests). */
  probeFetch?: typeof fetch;
  /**
   * Post-feature snapshot settings (insights.timezone + insights.features).
   * Undefined: read from the project's insights config. null: never record.
   */
  features?: { timezone: string; heuristics: FeatureHeuristics } | null;
}

export interface PublishOptions {
  target: PublishTargetOrAll;
  dryRun?: boolean;
  /** youtube only: upload a new video, then delete the previously published one. */
  replace?: boolean;
  /**
   * Schedule instead of publishing now (ISO 8601 with a time zone offset).
   * YouTube: upload private with status.publishAt. Instagram has no API
   * scheduling: a pending entry that `run-scheduled` publishes when due.
   */
  at?: string;
}

/** A schedule time must be an absolute ISO 8601 datetime: Z or an explicit offset. */
export function parseScheduleTime(value: string, now: Date): { at: string } | { error: string } {
  const text = String(value ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
    return { error: `--at must be an ISO 8601 datetime with a time zone, e.g. 2026-12-20T18:30:00+05:30 (got "${text.slice(0, 40)}")` };
  }
  const ms = Date.parse(text);
  if (Number.isNaN(ms)) return { error: `--at is not a valid datetime: "${text.slice(0, 40)}"` };
  if (ms <= now.getTime() + 60_000) return { error: "--at must be at least one minute in the future" };
  return { at: new Date(ms).toISOString() };
}

/** Published, or scheduled on the platform (a YouTube upload with publishAt). */
function isLive(state: PublishTargetState): boolean {
  return state.status === "published" || (state.status === "scheduled" && !!state.remote_id);
}

export interface UpdateOptions {
  target: string;
  dryRun?: boolean;
}

function statSize(path: string | null): number {
  if (!path) return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function aggregateExit(codes: number[]): number {
  if (codes.includes(EXIT.killSwitch)) return EXIT.killSwitch;
  if (codes.includes(EXIT.credentials)) return EXIT.credentials;
  if (codes.includes(EXIT.refused)) return EXIT.refused;
  if (codes.includes(EXIT.usage)) return EXIT.usage;
  return codes.some((code) => code !== 0) ? EXIT.failed : EXIT.ok;
}

/** The non-secret API calls a dry run would make, one line per call. */
export function planPublishCalls(
  target: PublishTarget,
  inputs: ReelInputs,
  config: PublishConfig,
  igUserId: string | null,
  replaceRemoteId: string | null = null,
  publishAt: string | null = null,
): string[] {
  const userId = igUserId || "<IG_USER_ID>";
  const version = config.instagram.api_version;
  const renderBytes = statSize(inputs.renderPath);
  if (target === "instagram") {
    const ig: InstagramConfig = config.instagram;
    const caption = captionFor(inputs, "instagram");
    const videoUrlMode = ig.upload_mode === "video_url";
    const cover = ig.cover_mode === "thumb_offset"
      ? `, thumb_offset=${ig.thumb_offset_ms}`
      : ig.cover_mode === "cover_url"
        ? `, cover_url=<tunnel>/${randomBytes(16).toString("hex")}/cover.png`
        : "";
    const video = videoUrlMode ? `, video_url=<tunnel>/${randomBytes(16).toString("hex")}/reel.mp4` : "";
    const uploadType = videoUrlMode ? "" : ", upload_type=resumable";
    const captionPreview = caption.length > 80
      ? `${caption.slice(0, 77)}...`
      : caption;
    const graph = instagramGraphBase(version, ig.login);
    const lines = [
      ...(ig.transcode.length > 0 ? [`transcode (local): ${ig.transcode.join(" ")}`] : []),
      `GET ${graph}/${userId}/content_publishing_limit?fields=quota_usage,config`,
      `POST ${graph}/${userId}/media`
      + ` (media_type=REELS${uploadType}, caption=${JSON.stringify(captionPreview)}`
      + ` [${caption.length} chars], share_to_feed=${ig.share_to_feed}${cover}${video})`,
      ...(videoUrlMode ? [] : [
        `POST https://rupload.facebook.com/ig-api-upload/${version}/<container-id>`
        + ` (offset=0, file_size=${renderBytes} bytes, content-type=video/mp4)`,
      ]),
      `GET ${graph}/<container-id>?fields=status_code,status`,
      `POST ${graph}/${userId}/media_publish (creation_id=<container-id>)`,
      `GET ${graph}/<media-id>?fields=permalink`,
    ];
    return lines;
  }
  const yt: YouTubeConfig = config.youtube;
  const payload = buildYouTubeVideoPayload(inputs, yt, publishAt);
  const snippet = payload.snippet as { title: string; description: string; categoryId: string };
  const status = payload.status as Record<string, unknown>;
  const synthetic = "containsSyntheticMedia" in status ? `, containsSyntheticMedia=${status.containsSyntheticMedia}` : "";
  const lines = [
    `POST https://www.googleapis.com/upload/youtube/v3/videos`
    + `?uploadType=resumable&part=snippet,status&notifySubscribers=${yt.notify_subscribers ? "true" : "false"}`
    + ` (title=${youtubeTitle(snippet.title)} [${snippet.title.length} chars],`
    + ` description=${snippet.description.length} chars, categoryId=${snippet.categoryId},`
    + ` privacyStatus=${status.privacyStatus}${status.publishAt ? `, publishAt=${status.publishAt}` : ""}${synthetic})`,
    `PUT <Location from the init response> (content-type=video/mp4, ${renderBytes} bytes)`,
  ];
  if (yt.set_thumbnail && inputs.coverPath) {
    lines.push(
      `POST https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=<video-id>&uploadType=media`
      + ` (content-type=image/png, ${statSize(inputs.coverPath)} bytes; failure is non-fatal)`,
    );
  }
  if (replaceRemoteId) {
    lines.push(
      `DELETE https://www.googleapis.com/youtube/v3/videos?id=${replaceRemoteId}`
      + ` (only after the upload succeeds; failure is a warning)`,
    );
  }
  return lines;
}

/** The non-secret API calls `update` would make for a published YouTube video. */
export function planUpdateCalls(inputs: ReelInputs, config: PublishConfig, videoId: string): string[] {
  const snippet = buildYouTubeSnippet(inputs, config.youtube);
  const lines = [
    `PUT https://www.googleapis.com/youtube/v3/videos?part=snippet`
    + ` (id=${videoId}, title=${youtubeTitle(snippet.title)} [${snippet.title.length} chars],`
    + ` description=${snippet.description.length} chars, categoryId=${snippet.categoryId})`,
  ];
  if (config.youtube.set_thumbnail && inputs.coverPath) {
    lines.push(
      `POST https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${videoId}&uploadType=media`
      + ` (content-type=image/png, ${statSize(inputs.coverPath)} bytes)`,
    );
  }
  return lines;
}

export class PublishRunner {
  roots: EngineRoots;
  config: PublishConfig;
  rendersDir?: string;
  env: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log: Log;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  features: PublishRunnerDeps["features"];
  spawnTunnel?: TunnelSpawner;
  spawnTranscode?: TunnelSpawner;
  probeFetch?: typeof fetch;

  constructor(deps: PublishRunnerDeps) {
    this.roots = deps.roots;
    this.config = deps.config;
    this.rendersDir = deps.rendersDir;
    this.env = deps.env ?? process.env;
    this.fetchImpl = deps.fetchImpl;
    this.log = deps.log ?? ((line: string) => console.log(line));
    this.sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.now = deps.now ?? (() => new Date());
    this.features = deps.features;
    this.spawnTunnel = deps.spawnTunnel;
    this.spawnTranscode = deps.spawnTranscode;
    this.probeFetch = deps.probeFetch;
  }

  /**
   * Snapshot the post's features (posting time, title, caption, hashtags,
   * cover hook) after a successful publish or schedule. Never fails a publish.
   */
  recordPostFeatures(reelId: string): void {
    if (this.features === null) return;
    try {
      let settings = this.features;
      if (!settings) {
        const cfg = loadInsightsConfig(this.roots).insights;
        settings = { timezone: cfg.timezone, heuristics: cfg.features };
      }
      const written = recordFeatures(this.roots.contentRoot, reelId, { ...settings, now: this.now() });
      if (written) this.log(`features: recorded posting time and packaging for ${reelId} (${settings.timezone})`);
    } catch (error) {
      this.log(`warning: post features were not recorded: ${scrubError(error)}`);
    }
  }

  audit(
    reelId: string,
    target: PublishTargetOrAll,
    action: string,
    result: string,
    extra: Record<string, unknown> = {},
  ): void {
    const entry: AuditEntry = {
      ts: this.now().toISOString(),
      reel_id: reelId,
      target,
      action,
      result,
      ...extra,
    };
    appendAudit(this.roots.contentRoot, entry);
  }

  say(message: string, secrets: string[] = []): void {
    this.log(redact(message, secrets));
  }

  inputs(reelId: string): ReelInputs {
    return resolveReelInputs(this.roots.contentRoot, reelId, { rendersDir: this.rendersDir });
  }

  status(reelId: string, opts: { json?: boolean } = {}): number {
    try {
      assertReelId(reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.usage;
    }
    let record: PublishRecord | null;
    try {
      record = readPublishRecord(this.roots.contentRoot, reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.failed;
    }
    const overall = readPipelineOverall(this.roots.contentRoot, reelId);
    const inputs = this.inputs(reelId);

    const missing = missingRequired(inputs, this.config.require);

    if (opts.json) {
      const out = record ?? { ...emptyPublishRecord(reelId), found: false };
      this.log(JSON.stringify({ ...out, missing }));
      return EXIT.ok;
    }

    this.log(`reel ${reelId}`);
    if (!record) {
      this.log("no publish record");
    } else {
      const approval = record.approval;
      this.log(
        `approval: ${approval.approved ? "approved" : "not approved"}`
        + `${approval.approved_at ? ` at ${approval.approved_at}` : ""}`
        + `${approval.note ? ` (note: ${approval.note})` : ""}`,
      );
      for (const target of ["instagram", "youtube"] as PublishTarget[]) {
        const state = record.targets[target];
        this.log(
          `${target}: ${state.status} attempts=${state.attempts} dry_run=${state.dry_run}`
          + ` remote_id=${state.remote_id ?? "-"} url=${state.url ?? "-"}`
          + `${state.published_at ? ` published_at=${state.published_at}` : ""}`
          + `${state.scheduled_for ? ` scheduled_for=${state.scheduled_for}` : ""}`
          + `${state.error ? ` error=${state.error}` : ""}`
          + `${state.history.length ? ` replaced=${state.history.length}` : ""}`,
        );
      }
    }
    this.log(`pipeline overall: ${overall ?? "missing"}`);
    this.log(`render: ${inputs.renderPath ? "present" : "missing"}`);
    this.log(missing.length ? `missing: ${missing.join(", ")}` : "missing: none");
    return EXIT.ok;
  }

  approve(reelId: string, note: string | null = null): number {
    try {
      assertReelId(reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.usage;
    }
    let record: PublishRecord;
    try {
      record = readOrCreatePublishRecord(this.roots.contentRoot, reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.failed;
    }
    const approvedAt = this.now().toISOString();
    record.approval = { approved: true, approved_at: approvedAt, note };
    const reelDirExists = existsSync(reelDirOf(this.roots.contentRoot, reelId));
    writePublishRecord(this.roots.contentRoot, record);
    this.audit(reelId, "all", "approve", "approved", { note });
    this.log(`approved ${reelId} at ${approvedAt}`);
    if (!reelDirExists) {
      this.log(`warning: reel directory does not exist for "${reelId}"; approval recorded anyway`);
    }
    const overall = readPipelineOverall(this.roots.contentRoot, reelId);
    if (overall !== "passed") {
      this.log(`warning: pipeline overall is ${overall ?? "missing"}; approval recorded anyway`);
    }
    return EXIT.ok;
  }

  async publish(reelId: string, opts: PublishOptions): Promise<number> {
    try {
      assertReelId(reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.usage;
    }
    if (opts.target !== "all" && !isPublishTarget(opts.target)) {
      this.log(`unknown target "${String(opts.target)}" (expected instagram, youtube or all)`);
      return EXIT.usage;
    }
    let scheduleAt: string | null = null;
    if (opts.at !== undefined) {
      const parsed = parseScheduleTime(opts.at, this.now());
      if ("error" in parsed) {
        this.log(parsed.error);
        return EXIT.usage;
      }
      if (opts.replace) {
        this.log("--at cannot be combined with --replace");
        return EXIT.usage;
      }
      scheduleAt = parsed.at;
    }

    if (this.config.kill_switch) {
      this.audit(reelId, opts.target, "publish", "refused", { reason: "kill switch is on" });
      this.log("refused: publishing is disabled by publish.kill_switch");
      return EXIT.killSwitch;
    }

    let record: PublishRecord;
    try {
      record = readOrCreatePublishRecord(this.roots.contentRoot, reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.failed;
    }
    if (!record.approval.approved) {
      this.audit(reelId, opts.target, "publish", "refused", { reason: "not approved" });
      this.log(`refused: ${reelId} is not approved (run: cli.ts approve ${reelId})`);
      return EXIT.refused;
    }

    const overall = readPipelineOverall(this.roots.contentRoot, reelId);
    if (overall !== "passed") {
      this.audit(reelId, opts.target, "publish", "refused", {
        reason: `pipeline overall is ${overall ?? "missing"}`,
      });
      this.log(`refused: pipeline overall is ${overall ?? "missing"}; only a passed pipeline can publish`);
      return EXIT.refused;
    }

    const targets: PublishTarget[] = opts.target === "all"
      ? PUBLISH_TARGETS.filter((target) => this.config.enabled.includes(target))
      : [opts.target];
    if (targets.length === 0) {
      this.audit(reelId, opts.target, "publish", "refused", { reason: "no enabled targets" });
      this.log("refused: publish.enabled is empty; add instagram and/or youtube to the config");
      return EXIT.refused;
    }
    if (opts.target !== "all" && !this.config.enabled.includes(opts.target)) {
      this.audit(reelId, opts.target, "publish", "refused", { reason: "target not enabled" });
      this.log(`refused: ${opts.target} is not in publish.enabled`);
      return EXIT.refused;
    }

    const inputs = this.inputs(reelId);
    if (!inputs.renderPath) {
      this.audit(reelId, opts.target, "publish", "refused", { reason: "render mp4 missing" });
      this.log("refused: render mp4 missing (expected reel.mp4 in the reel dir, or dirs.rendersDir/<reel-id>.mp4)");
      return EXIT.refused;
    }

    const effectiveDryRun = opts.dryRun === true || this.config.dry_run;
    const replace = opts.replace === true;
    if (replace && !targets.includes("youtube")) {
      this.audit(reelId, opts.target, "publish", "refused", { reason: "--replace is youtube only" });
      this.log("refused: --replace is supported for youtube only (Instagram cannot delete or edit a published reel)");
      return EXIT.refused;
    }

    const missing = missingRequired(inputs, this.config.require);
    if (missing.length) {
      const reason = `missing required: ${missing.join(", ")}`;
      this.audit(reelId, opts.target, "publish", "refused", { reason, missing, dry_run: effectiveDryRun });
      if (effectiveDryRun) {
        for (const target of targets) {
          this.log(`dry run: ${target} — plan (not publishable until the missing items exist)`);
          for (const line of planPublishCalls(target, inputs, this.config, null)) this.log(`  ${line}`);
        }
      }
      this.log(`refused: ${reason}`);
      return EXIT.refused;
    }

    // An already-published target is never uploaded twice; YouTube may be
    // replaced explicitly. With "all", published targets are skipped.
    const isReplacing = (target: PublishTarget): boolean =>
      replace && target === "youtube" && isLive(record.targets.youtube);
    const published = targets.filter((t) => isLive(record.targets[t]) && !isReplacing(t));
    if (published.length === targets.length) {
      this.audit(reelId, opts.target, "publish", "refused", {
        reason: `already published: ${published.join(", ")}`,
      });
      this.log(
        `refused: already published or scheduled to ${published.join(", ")}`
        + `${published.includes("youtube") ? " (use --replace to re-upload to youtube)" : ""}`,
      );
      return EXIT.refused;
    }
    const todo = targets.filter((t) => !published.includes(t));
    for (const target of published) this.log(`${target}: already published; skipped`);

    if (effectiveDryRun) {
      if (scheduleAt) return this.dryRunSchedule(reelId, todo, inputs, scheduleAt);
      return this.dryRun(reelId, todo, inputs, record, replace);
    }

    const codes: number[] = [];
    for (const target of todo) {
      if (target === "instagram") {
        codes.push(scheduleAt
          ? this.scheduleInstagram(reelId, record, scheduleAt)
          : await this.publishInstagram(reelId, inputs, record));
      } else {
        codes.push(await this.publishYouTube(reelId, inputs, record, isReplacing("youtube"), scheduleAt));
      }
    }
    if (codes.some((code) => code === EXIT.ok)) this.recordPostFeatures(reelId);
    return aggregateExit(codes);
  }

  /** A scheduled dry run: print the plan; nothing is stored. */
  dryRunSchedule(reelId: string, targets: PublishTarget[], inputs: ReelInputs, at: string): number {
    for (const target of targets) {
      this.audit(reelId, target, "schedule", "dry_run", { dry_run: true, scheduled_for: at });
      if (target === "instagram") {
        this.log(`dry run: instagram — would store a pending entry for ${at}; \`publish run-scheduled\` publishes it when due (Instagram has no API scheduling)`);
        for (const line of planPublishCalls("instagram", inputs, this.config, null)) this.log(`  at ${at}: ${line}`);
      } else {
        this.log(`dry run: youtube — would upload private with status.publishAt=${at}; YouTube makes it public then`);
        for (const line of planPublishCalls("youtube", inputs, this.config, null, null, at)) this.log(`  ${line}`);
      }
    }
    return EXIT.ok;
  }

  /** Instagram has no scheduling API: store a pending entry for run-scheduled. */
  scheduleInstagram(reelId: string, record: PublishRecord, at: string): number {
    const state = this.targetState(record, "instagram");
    state.status = "scheduled";
    state.scheduled_for = at;
    state.error = null;
    state.dry_run = false;
    writePublishRecord(this.roots.contentRoot, record);
    this.audit(reelId, "instagram", "schedule", "scheduled", { scheduled_for: at });
    this.log(`instagram: scheduled for ${at} (pending; run \`publish run-scheduled\` from cron/launchd to publish it when due)`);
    const credentials = this.instagramCredentials();
    if (credentials.missing.length) {
      this.log(`warning: Instagram credentials are missing (${credentials.missing.join(", ")}); the scheduled run will refuse until they are set`);
    }
    return EXIT.ok;
  }

  /**
   * Publish due scheduled entries. Instagram: pending entries whose time has
   * come are published now. YouTube: a scheduled upload whose publishAt has
   * passed is recorded as published (YouTube flipped it; no API call).
   */
  async runScheduled(opts: { dryRun?: boolean } = {}): Promise<number> {
    const now = this.now();
    const reelsDir = join(this.roots.contentRoot, "reels");
    const ids = existsSync(reelsDir)
      ? readdirSync(reelsDir).filter((name) => SLUG_RE.test(name)).sort()
      : [];
    const codes: number[] = [];
    let due = 0;
    for (const reelId of ids) {
      let record: PublishRecord | null;
      try {
        record = readPublishRecord(this.roots.contentRoot, reelId);
      } catch (error) {
        this.log(`${reelId}: skipped: ${scrubError(error)}`);
        continue;
      }
      if (!record) continue;
      const isDue = (state: PublishTargetState) =>
        state.status === "scheduled" && !!state.scheduled_for && Date.parse(state.scheduled_for) <= now.getTime();

      const yt = record.targets.youtube;
      if (isDue(yt) && yt.remote_id) {
        due++;
        if (opts.dryRun || this.config.dry_run) {
          this.log(`dry run: ${reelId} youtube — would record ${yt.remote_id} as published at ${yt.scheduled_for}`);
        } else {
          this.saveState(record, "youtube", "published", { published_at: yt.scheduled_for, error: null });
          this.audit(reelId, "youtube", "run-scheduled", "published", { remote_id: yt.remote_id, scheduled_for: yt.scheduled_for });
          this.log(`${reelId} youtube: live since ${yt.scheduled_for} (YouTube publishAt); recorded as published`);
          this.recordPostFeatures(reelId);
          codes.push(EXIT.ok);
        }
      }

      const ig = record.targets.instagram;
      if (isDue(ig) && !ig.remote_id) {
        due++;
        if (opts.dryRun || this.config.dry_run) {
          this.log(`dry run: ${reelId} instagram — scheduled for ${ig.scheduled_for}; would publish now`);
          continue;
        }
        this.log(`${reelId} instagram: scheduled for ${ig.scheduled_for}; publishing now`);
        codes.push(await this.publish(reelId, { target: "instagram" }));
      }
    }
    if (!due) this.log("run-scheduled: nothing due");
    return aggregateExit(codes);
  }

  dryRun(
    reelId: string,
    targets: PublishTarget[],
    inputs: ReelInputs,
    record: PublishRecord,
    replace = false,
  ): number {
    for (const target of targets) {
      const state = record.targets[target];
      const replacing = replace && target === "youtube" && isLive(state) && !!state.remote_id;
      // A replace plan must not clobber the live video's record.
      if (!replacing) {
        state.status = "queued";
        state.dry_run = true;
        state.attempts += 1;
        state.error = null;
        writePublishRecord(this.roots.contentRoot, record);
      }
      this.audit(reelId, target, "publish", "dry_run", { dry_run: true, ...(replacing ? { replace: true } : {}) });
      this.log(`dry run: ${target} — no network call, no token read`);
      const prior = replacing ? state.remote_id : null;
      for (const line of planPublishCalls(target, inputs, this.config, null, prior)) this.log(`  ${line}`);
    }
    return EXIT.ok;
  }

  instagramCredentials(): { token: string | null; userId: string | null; missing: string[] } {
    const fileEnv = loadProjectEnv(this.roots.projectRoot);
    const pick = (name: string): string | null => {
      const direct = this.env[name];
      if (typeof direct === "string" && direct.trim()) return direct.trim();
      const file = fileEnv[name];
      return typeof file === "string" && file.trim() ? file.trim() : null;
    };
    const token = pick("IG_ACCESS_TOKEN");
    const userId = pick("IG_USER_ID");
    const missing: string[] = [];
    if (!token) missing.push("IG_ACCESS_TOKEN");
    if (!userId) missing.push("IG_USER_ID");
    return { token, userId, missing };
  }

  targetState(record: PublishRecord, target: PublishTarget): PublishTargetState {
    return record.targets[target];
  }

  saveState(record: PublishRecord, target: PublishTarget, status: PublishStatus, extra: Partial<PublishTargetState> = {}): void {
    const state = this.targetState(record, target);
    state.status = status;
    Object.assign(state, extra);
    writePublishRecord(this.roots.contentRoot, record);
  }

  async publishInstagram(reelId: string, inputs: ReelInputs, record: PublishRecord): Promise<number> {
    const credentials = this.instagramCredentials();
    if (credentials.missing.length) {
      this.audit(reelId, "instagram", "publish", "refused", { reason: "missing credentials", missing: credentials.missing });
      this.say(`refused: missing Instagram credentials: ${credentials.missing.join(", ")} (set them in .env)`);
      return EXIT.credentials;
    }
    const token = credentials.token!;
    const userId = credentials.userId!;
    const secrets = [token];
    const client = new HttpClient({
      fetchImpl: this.fetchImpl,
      allowedHosts: instagramHosts(this.config.instagram.login),
      timeoutMs: this.config.http.timeout_ms,
      secrets,
    });
    const state = this.targetState(record, "instagram");

    try {
      await checkInstagramQuota(
        client, { accessToken: token, userId }, this.config.instagram.api_version, this.config.instagram.login,
      );
    } catch (error) {
      const message = scrubError(error, secrets);
      if (error instanceof PublishRefusal) {
        this.audit(reelId, "instagram", "publish", "refused", { reason: message });
        this.log(`refused: ${message}`);
        return error.exitCode;
      }
      this.saveState(record, "instagram", "failed", { error: message, dry_run: false });
      this.audit(reelId, "instagram", "publish", "failed", { error: message });
      this.log(`instagram: failed: ${message}`);
      return EXIT.failed;
    }

    state.dry_run = false;
    state.error = null;
    writePublishRecord(this.roots.contentRoot, record);

    let cover: "cover_url" | "fallback_thumb_offset" | null = null;
    try {
      const result = await publishToInstagram({
        inputs,
        config: this.config.instagram,
        credentials: { accessToken: token, userId },
        client,
        log: (line) => this.say(line, secrets),
        pollIntervalMs: this.config.http.poll_interval_ms,
        pollTimeoutMs: this.config.http.poll_timeout_ms,
        videoUrlPollTimeoutMs: this.config.http.video_url_poll_timeout_ms,
        spawnTunnel: this.spawnTunnel,
        spawnTranscode: this.spawnTranscode,
        probeFetch: this.probeFetch,
        onCover: (mode) => {
          cover = mode;
        },
        onAttempt: () => {
          state.attempts += 1;
          state.dry_run = false;
          state.error = null;
          writePublishRecord(this.roots.contentRoot, record);
        },
        onState: (status) => {
          state.status = status;
          writePublishRecord(this.roots.contentRoot, record);
        },
        sleep: this.sleep,
        now: () => this.now().getTime(),
      });
      this.saveState(record, "instagram", "published", {
        remote_id: result.remoteId,
        url: result.url,
        published_at: this.now().toISOString(),
        error: null,
        dry_run: false,
      });
      this.audit(reelId, "instagram", "publish", "published", {
        remote_id: result.remoteId,
        url: result.url,
        ...(cover ? { cover } : {}),
      });
      this.log(`instagram: published ${result.remoteId}${result.url ? ` ${result.url}` : ""}`);
      return EXIT.ok;
    } catch (error) {
      const message = scrubError(error, secrets);
      if (error instanceof PublishRefusal) {
        this.saveState(record, "instagram", "not_published", { error: message });
        this.audit(reelId, "instagram", "publish", "refused", { reason: message });
        this.log(`refused: ${message}`);
        return error.exitCode;
      }
      this.saveState(record, "instagram", "failed", { error: message });
      this.audit(reelId, "instagram", "publish", "failed", { error: message, ...(cover ? { cover } : {}) });
      this.log(`instagram: failed: ${message}`);
      return EXIT.failed;
    }
  }

  async publishYouTube(
    reelId: string,
    inputs: ReelInputs,
    record: PublishRecord,
    replace = false,
    publishAt: string | null = null,
  ): Promise<number> {
    const found = youtubeCredentials(this.roots.projectRoot, this.env);
    if (!found.credentials) {
      this.audit(reelId, "youtube", "publish", "refused", { reason: "missing credentials", missing: found.missing });
      this.say(`refused: missing YouTube credentials: ${found.missing.join(", ")} (set them in .env)`);
      return EXIT.credentials;
    }
    const credentials = found.credentials;
    const secrets = [credentials.clientSecret, credentials.refreshToken];
    const client = new HttpClient({
      fetchImpl: this.fetchImpl,
      allowedHosts: YOUTUBE_HOSTS,
      timeoutMs: this.config.http.timeout_ms,
      secrets,
    });
    const state = this.targetState(record, "youtube");
    const previous = replace && state.remote_id
      ? { ...state, history: [...state.history] }
      : null;
    state.dry_run = false;
    state.error = null;

    try {
      const accessToken = await refreshYouTubeAccessToken({ client, credentials });
      client.secrets.push(accessToken);
      const result = await uploadToYouTube({
        inputs,
        config: this.config.youtube,
        accessToken,
        client,
        publishAt,
        log: (line) => this.say(line, secrets),
        onAttempt: () => {
          state.attempts += 1;
          state.dry_run = false;
          state.error = null;
          writePublishRecord(this.roots.contentRoot, record);
        },
        onState: (status) => {
          state.status = status;
          writePublishRecord(this.roots.contentRoot, record);
        },
        onThumbnail: (ok, error) => {
          if (!ok) {
            this.audit(reelId, "youtube", "thumbnail", "failed", {
              error: scrubError(error ?? "thumbnail failed"),
            });
          }
        },
      });
      const replacedAt = this.now().toISOString();
      const history = previous?.remote_id
        ? [...previous.history, { remote_id: previous.remote_id, url: previous.url, replaced_at: replacedAt }]
        : state.history;
      this.saveState(record, "youtube", publishAt ? "scheduled" : "published", {
        remote_id: result.remoteId,
        url: result.url,
        // A scheduled video is not public yet; published_at is set when it goes live.
        published_at: publishAt ? null : replacedAt,
        scheduled_for: publishAt,
        error: null,
        dry_run: false,
        history,
      });
      this.audit(reelId, "youtube", "publish", publishAt ? "scheduled" : "published", {
        remote_id: result.remoteId,
        url: result.url,
        ...(publishAt ? { scheduled_for: publishAt } : {}),
        ...(previous ? { replaced_remote_id: previous.remote_id } : {}),
      });
      this.log(publishAt
        ? `youtube: uploaded ${result.remoteId} private, scheduled to go public at ${publishAt} (status.publishAt) ${result.url}`
        : `youtube: published ${result.remoteId} ${result.url}`);
      if (previous?.remote_id) {
        try {
          await deleteYouTubeVideo(client, accessToken, previous.remote_id);
          this.audit(reelId, "youtube", "delete_previous", "deleted", { remote_id: previous.remote_id });
          this.log(`youtube: deleted the previous video ${previous.remote_id}`);
        } catch (error) {
          const message = scrubError(error, client.secrets);
          this.audit(reelId, "youtube", "delete_previous", "warning", {
            remote_id: previous.remote_id,
            error: message,
          });
          this.log(`warning: the new video is live, but the previous video ${previous.remote_id} was not deleted: ${message}`);
        }
      }
      return EXIT.ok;
    } catch (error) {
      const message = scrubError(error, secrets);
      if (error instanceof PublishRefusal) {
        if (previous) this.restoreReplaced(record, previous, message);
        else this.saveState(record, "youtube", "not_published", { error: message });
        this.audit(reelId, "youtube", "publish", "refused", { reason: message });
        this.log(`refused: ${message}`);
        return error.exitCode;
      }
      // A failed replace leaves the live video recorded as published.
      if (previous) this.restoreReplaced(record, previous, message);
      else this.saveState(record, "youtube", "failed", { error: message });
      this.audit(reelId, "youtube", "publish", "failed", { error: message });
      this.log(`youtube: failed: ${message}`);
      return EXIT.failed;
    }
  }

  /** Put a published target back after a failed replace, keeping the error. */
  restoreReplaced(record: PublishRecord, previous: PublishTargetState, error: string): void {
    const state = this.targetState(record, "youtube");
    Object.assign(state, previous, { error, attempts: state.attempts });
    writePublishRecord(this.roots.contentRoot, record);
  }

  /** Refresh title, description and thumbnail of an already published YouTube video. */
  async update(reelId: string, opts: UpdateOptions): Promise<number> {
    try {
      assertReelId(reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.usage;
    }
    if (opts.target === "instagram") {
      this.audit(reelId, "instagram", "update", "refused", { reason: "unsupported" });
      this.log("unsupported: Instagram API cannot edit a published reel's media");
      return EXIT.usage;
    }
    if (opts.target !== "youtube") {
      this.log(`unknown update target "${String(opts.target)}" (expected youtube)`);
      return EXIT.usage;
    }
    if (this.config.kill_switch) {
      this.audit(reelId, "youtube", "update", "refused", { reason: "kill switch is on" });
      this.log("refused: publishing is disabled by publish.kill_switch");
      return EXIT.killSwitch;
    }
    let record: PublishRecord | null;
    try {
      record = readPublishRecord(this.roots.contentRoot, reelId);
    } catch (error) {
      this.log(scrubError(error));
      return EXIT.failed;
    }
    const state = record?.targets.youtube;
    if (!state || !isLive(state) || !state.remote_id) {
      this.audit(reelId, "youtube", "update", "refused", { reason: "not published to youtube" });
      this.log(`refused: ${reelId} is not published to youtube; nothing to update`);
      return EXIT.refused;
    }
    const videoId = state.remote_id;
    const inputs = this.inputs(reelId);
    const dryRun = opts.dryRun === true || this.config.dry_run;
    const missing = missingRequired(inputs, this.config.require);
    if (missing.length) {
      const reason = `missing required: ${missing.join(", ")}`;
      this.audit(reelId, "youtube", "update", "refused", { reason, missing, dry_run: dryRun });
      if (dryRun) {
        this.log("dry run: youtube update — plan (not runnable until the missing items exist)");
        for (const line of planUpdateCalls(inputs, this.config, videoId)) this.log(`  ${line}`);
      }
      this.log(`refused: ${reason}`);
      return EXIT.refused;
    }
    if (dryRun) {
      this.audit(reelId, "youtube", "update", "dry_run", { dry_run: true, remote_id: videoId });
      this.log("dry run: youtube update — no network call, no token read");
      for (const line of planUpdateCalls(inputs, this.config, videoId)) this.log(`  ${line}`);
      return EXIT.ok;
    }

    const found = youtubeCredentials(this.roots.projectRoot, this.env);
    if (!found.credentials) {
      this.audit(reelId, "youtube", "update", "refused", { reason: "missing credentials", missing: found.missing });
      this.say(`refused: missing YouTube credentials: ${found.missing.join(", ")} (set them in .env)`);
      return EXIT.credentials;
    }
    const credentials = found.credentials;
    const secrets = [credentials.clientSecret, credentials.refreshToken];
    const client = new HttpClient({
      fetchImpl: this.fetchImpl,
      allowedHosts: YOUTUBE_HOSTS,
      timeoutMs: this.config.http.timeout_ms,
      secrets,
    });
    try {
      const accessToken = await refreshYouTubeAccessToken({ client, credentials });
      client.secrets.push(accessToken);
      await updateYouTubeSnippet(client, accessToken, videoId, buildYouTubeSnippet(inputs, this.config.youtube));
      // The snippet is the update that matters; a thumbnail can fail (Google
      // answers 403 until the channel is verified) and the run still succeeds.
      let thumbnail: "updated" | "failed" | undefined;
      if (this.config.youtube.set_thumbnail && inputs.coverPath) {
        try {
          await setYouTubeThumbnail(client, accessToken, videoId, inputs.coverPath);
          thumbnail = "updated";
        } catch (error) {
          thumbnail = "failed";
          const message = scrubError(error, client.secrets);
          this.audit(reelId, "youtube", "thumbnail", "failed", { remote_id: videoId, error: message });
          this.log(`warning: youtube title and description updated, but the thumbnail was not set: ${message}`);
        }
      }
      this.audit(reelId, "youtube", "update", "updated", {
        remote_id: videoId,
        ...(thumbnail === "failed" ? { thumbnail: "failed" } : {}),
      });
      this.log(`youtube: updated ${videoId}`);
      return EXIT.ok;
    } catch (error) {
      const message = scrubError(error, client.secrets);
      this.audit(reelId, "youtube", "update", "failed", { remote_id: videoId, error: message });
      this.log(`youtube: update failed: ${message}`);
      return EXIT.failed;
    }
  }

  auth(target: string, opts: { device?: boolean } = {}): Promise<number> | number {
    if (target === "instagram") {
      if (opts.device) {
        this.log("--device is only supported for youtube: it selects the Google device authorization flow");
        return EXIT.usage;
      }
      return this.authInstagram();
    }
    if (target === "youtube") return this.authYouTube(opts.device === true);
    this.log(`unknown auth target "${target}" (expected instagram or youtube)`);
    return EXIT.usage;
  }

  authInstagram(): number {
    const credentials = this.instagramCredentials();
    if (credentials.missing.length) {
      this.audit("", "instagram", "auth", "missing", { missing: credentials.missing });
      if (this.config.instagram.login === "facebook") {
        this.log("Instagram publishing (publish.instagram.login = facebook) uses a Facebook Page access token:");
        this.log("  1. convert the Instagram account to a professional account and link it to a Facebook Page");
        this.log("  2. create a Meta app with Facebook Login; no business portfolio is needed");
        this.log("  3. in Graph API Explorer, get a User token with instagram_basic, instagram_content_publish,");
        this.log("     instagram_manage_insights, instagram_manage_comments, pages_show_list, pages_read_engagement");
        this.log("  4. exchange it for a long-lived User token: GET /oauth/access_token?grant_type=fb_exchange_token");
        this.log("     &client_id=<app-id>&client_secret=<app-secret>&fb_exchange_token=<short-lived-token>");
        this.log("  5. read the Page token: GET /{page-id}?fields=access_token (with the long-lived User token);");
        this.log("     a Page token from a long-lived User token does not expire");
        this.log("  6. read the Instagram user id: GET /{page-id}?fields=instagram_business_account");
        this.log("  7. put the Page token in IG_ACCESS_TOKEN and the id in IG_USER_ID in .env");
      } else {
        this.log("Instagram publishing uses a long-lived Instagram User access token:");
        this.log("  1. convert the account to a professional account");
        this.log("  2. create a Meta app with Instagram Login and add the account as a tester");
        this.log("  3. generate the token in the app dashboard");
        this.log("  4. put IG_ACCESS_TOKEN and IG_USER_ID in .env");
        this.log("  (or set publish.instagram.login to \"facebook\" to use a Facebook Page token instead)");
      }
      this.log(`missing: ${credentials.missing.join(", ")}`);
      return EXIT.credentials;
    }
    this.audit("", "instagram", "auth", "ok", {});
    this.log("Instagram credentials found: IG_ACCESS_TOKEN, IG_USER_ID");
    if (this.config.instagram.login === "facebook") {
      this.log("Facebook Login: a Page token obtained from a long-lived User token does not expire; no refresh needed");
    } else {
      this.log("Long-lived tokens last about 60 days; refresh with: cli.ts refresh-token instagram");
    }
    return EXIT.ok;
  }

  async authYouTube(device = false): Promise<number> {
    try {
      const result = await runYouTubeAuth({
        projectRoot: this.roots.projectRoot,
        env: this.env,
        fetchImpl: this.fetchImpl,
        log: this.log,
        device,
        sleep: this.sleep,
        now: () => this.now().getTime(),
      });
      this.audit("", "youtube", "auth", "ok", { keys: result.written });
      this.log(`wrote ${result.written.join(", ")} to .env`);
      return EXIT.ok;
    } catch (error) {
      const message = scrubError(error);
      if (error instanceof PublishRefusal) {
        this.audit("", "youtube", "auth", "refused", { reason: message });
        this.log(`refused: ${message}`);
        return error.exitCode;
      }
      this.audit("", "youtube", "auth", "failed", { error: message });
      this.log(`youtube auth failed: ${message}`);
      return EXIT.failed;
    }
  }

  async refreshToken(target: string): Promise<number> {
    if (target !== "instagram") {
      this.log(`refresh-token supports instagram only (got "${target}")`);
      return EXIT.usage;
    }
    if (this.config.instagram.login === "facebook") {
      // ig_refresh_token exists only for Instagram Login; never call the network here.
      this.audit("", "instagram", "refresh-token", "skipped", { reason: "facebook login: page token does not expire" });
      this.log("publish.instagram.login is \"facebook\": nothing to refresh. A Page access token obtained from a"
        + " long-lived User token does not expire.");
      return EXIT.ok;
    }
    const credentials = this.instagramCredentials();
    if (!credentials.token) {
      this.audit("", "instagram", "refresh-token", "refused", { reason: "missing IG_ACCESS_TOKEN" });
      this.log("refused: IG_ACCESS_TOKEN is not set");
      return EXIT.credentials;
    }
    const secrets = [credentials.token];
    const client = new HttpClient({
      fetchImpl: this.fetchImpl,
      allowedHosts: instagramHosts("instagram"),
      timeoutMs: this.config.http.timeout_ms,
      secrets,
    });
    try {
      const refreshed = await refreshInstagramToken(client, credentials.token);
      upsertEnvFile(envFilePath(this.roots.projectRoot), { IG_ACCESS_TOKEN: refreshed.accessToken });
      const days = refreshed.expiresIn ? Math.round(refreshed.expiresIn / 86400) : null;
      this.audit("", "instagram", "refresh-token", "refreshed", { expires_in: refreshed.expiresIn });
      this.log(`refreshed the Instagram token${days ? ` (about ${days} days)` : ""}; .env updated`);
      return EXIT.ok;
    } catch (error) {
      const message = scrubError(error, secrets);
      this.audit("", "instagram", "refresh-token", "failed", { error: message });
      this.log(`refresh failed: ${message}`);
      return EXIT.failed;
    }
  }
}
