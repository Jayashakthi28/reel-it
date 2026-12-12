// collect + due: fetch per-platform metrics and comments for published reels
// and append snapshots. `due` decides which snapshot ages are owed so a
// scheduler can run `collect --due` hourly or daily without double-counting.
import { instagramGraphHost, scrubError, type InstagramLogin } from "../publish/http.ts";
import { collectInstagram, instagramInsightsStatus } from "./instagram.ts";
import {
  appendRun, appendSnapshot, listReelIds, mergeComments, publishedTargets, readSnapshots, type PublishedTarget,
} from "./store.ts";
import type { InsightPlatform, InsightsConfig, Snapshot } from "./types.ts";
import { collectYouTube, youtubeInsightsStatus, type PlatformCollectResult } from "./youtube.ts";

const HOUR = 3600 * 1000;

export function ageHours(publishedAt: string, now: Date): number {
  return Math.round(((now.getTime() - Date.parse(publishedAt)) / HOUR) * 100) / 100;
}

export interface DueItem {
  reelId: string;
  platform: InsightPlatform;
  remoteId: string;
  publishedAt: string;
  /** The scheduled age (hours) this collect would satisfy. */
  dueAgeHours: number;
  ageHours: number;
  overdueHours: number;
}

/**
 * The newest scheduled age a target owes. An age A is owed when the reel is
 * at least A hours old and no snapshot was captured at an age >= A. A late
 * snapshot satisfies every earlier age, so a missed window is never chased.
 */
export function dueAgeFor(ages: number[], currentAge: number, snapshotAges: number[]): number | null {
  const newestCaptured = snapshotAges.length ? Math.max(...snapshotAges) : -Infinity;
  let owed: number | null = null;
  for (const a of [...ages].sort((x, y) => x - y)) {
    if (currentAge >= a && newestCaptured < a) owed = a;
  }
  return owed;
}

export function computeDue(
  contentRoot: string, cfg: InsightsConfig, now: Date, reelIds: string[] = listReelIds(contentRoot),
): DueItem[] {
  const out: DueItem[] = [];
  for (const reelId of reelIds) {
    for (const t of publishedTargets(contentRoot, reelId, now)) {
      if (!cfg.enabled.includes(t.platform)) continue;
      const age = ageHours(t.publishedAt, now);
      const captured = readSnapshots(contentRoot, reelId, t.platform).map((s) => s.age_hours);
      const due = dueAgeFor(cfg.snapshot_ages_hours, age, captured);
      if (due === null) continue;
      out.push({
        reelId, platform: t.platform, remoteId: t.remoteId, publishedAt: t.publishedAt,
        dueAgeHours: due, ageHours: age, overdueHours: Math.round((age - due) * 100) / 100,
      });
    }
  }
  return out.sort((a, b) => b.overdueHours - a.overdueHours || a.reelId.localeCompare(b.reelId));
}

export interface CollectOptions {
  projectRoot: string;
  contentRoot: string;
  config: InsightsConfig;
  instagramApiVersion: string;
  /** publish.instagram.login: which Meta Instagram API (default "instagram"). */
  instagramLogin?: InstagramLogin;
  /** One reel, or all reels when omitted. */
  reelId?: string;
  /** Only collect targets that owe a scheduled snapshot. */
  dueOnly?: boolean;
  dryRun?: boolean;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}

export interface CollectOutcome {
  reelId: string;
  platform: InsightPlatform;
  result: "collected" | "dry_run" | "skipped" | "failed";
  reason?: string;
  missing?: string[];
  commentsAdded?: number;
}

/** Collect snapshots. Returns one outcome per target considered. Never prints a secret. */
export async function collect(opts: CollectOptions): Promise<CollectOutcome[]> {
  const log = opts.log ?? ((line: string) => console.log(line));
  const now = opts.now ?? (() => new Date());
  const env = opts.env ?? process.env;
  const cfg = opts.config;
  const reelIds = opts.reelId ? [opts.reelId] : listReelIds(opts.contentRoot);
  const startedAt = now();

  let targets: Array<PublishedTarget & { dueAgeHours: number | null }>;
  if (opts.dueOnly) {
    targets = computeDue(opts.contentRoot, cfg, startedAt, reelIds).map((d) => ({
      reelId: d.reelId, platform: d.platform, remoteId: d.remoteId, publishedAt: d.publishedAt, url: null,
      dueAgeHours: d.dueAgeHours,
    }));
  } else {
    targets = reelIds.flatMap((id) => publishedTargets(opts.contentRoot, id, startedAt))
      .filter((t) => cfg.enabled.includes(t.platform))
      .map((t) => {
        const captured = readSnapshots(opts.contentRoot, t.reelId, t.platform).map((s) => s.age_hours);
        return { ...t, dueAgeHours: dueAgeFor(cfg.snapshot_ages_hours, ageHours(t.publishedAt, startedAt), captured) };
      });
  }

  const outcomes: CollectOutcome[] = [];
  if (!cfg.enabled.length) log("insights.enabled is empty: no platform will be collected");

  // Credentials are checked once per platform, by name only, and never in a dry run.
  const ready: Partial<Record<InsightPlatform, string | null>> = {};
  if (!opts.dryRun) {
    const yt = youtubeInsightsStatus(opts.projectRoot, env);
    ready.youtube = yt.ready ? null : `missing ${yt.missing.join(", ")}`;
    const ig = instagramInsightsStatus(opts.projectRoot, env);
    ready.instagram = ig.ready ? null : `missing ${ig.missing.join(", ")}`;
  }

  const igHost = instagramGraphHost(opts.instagramLogin ?? "instagram");
  for (const t of targets) {
    if (opts.dryRun) {
      const calls = t.platform === "youtube"
        ? ["GET www.googleapis.com/youtube/v3/videos?part=statistics,contentDetails",
          ...(cfg.comments.enabled ? ["GET www.googleapis.com/youtube/v3/commentThreads"] : []),
          ...(cfg.youtube.analytics ? ["GET youtubeanalytics.googleapis.com/v2/reports (only when YT_ANALYTICS_* is set)"] : [])]
        : [...cfg.instagram.metric_groups.map((g) => `GET ${igHost}/${opts.instagramApiVersion}/{media}/insights?metric=${g.join(",")}`),
          ...(cfg.comments.enabled ? [`GET ${igHost}/${opts.instagramApiVersion}/{media}/comments`] : [])];
      log(`[dry-run] ${t.reelId} ${t.platform} (due age ${t.dueAgeHours ?? "ad-hoc"}h): ${calls.join("; ")}`);
      outcomes.push({ reelId: t.reelId, platform: t.platform, result: "dry_run" });
      continue;
    }
    const notReady = ready[t.platform];
    if (notReady) {
      log(`${t.reelId} ${t.platform}: skipped (${notReady})`);
      outcomes.push({ reelId: t.reelId, platform: t.platform, result: "skipped", reason: notReady });
      continue;
    }
    const capturedAt = now().toISOString();
    try {
      const r: PlatformCollectResult = t.platform === "youtube"
        ? await collectYouTube({
          projectRoot: opts.projectRoot, env, fetchImpl: opts.fetchImpl, timeoutMs: cfg.http.timeout_ms,
          videoId: t.remoteId, publishedAt: t.publishedAt, capturedAt, analytics: cfg.youtube.analytics,
          commentsEnabled: cfg.comments.enabled, maxComments: cfg.comments.max_per_reel,
        })
        : await collectInstagram({
          projectRoot: opts.projectRoot, env, fetchImpl: opts.fetchImpl, timeoutMs: cfg.http.timeout_ms,
          apiVersion: opts.instagramApiVersion, login: opts.instagramLogin ?? "instagram", mediaId: t.remoteId, capturedAt,
          metricGroups: cfg.instagram.metric_groups, commentsEnabled: cfg.comments.enabled,
          maxComments: cfg.comments.max_per_reel,
        });
      const snap: Snapshot = {
        captured_at: capturedAt,
        published_at: t.publishedAt,
        age_hours: ageHours(t.publishedAt, new Date(capturedAt)),
        platform: t.platform,
        remote_id: t.remoteId,
        metrics: r.metrics,
        missing: r.missing,
        source: r.source,
        due_age_hours: t.dueAgeHours,
        notes: r.notes,
      };
      appendSnapshot(opts.contentRoot, t.reelId, snap);
      const merged = mergeComments(opts.contentRoot, t.reelId, t.platform, r.comments);
      log(`${t.reelId} ${t.platform}: views=${r.metrics.views ?? "n/a"} missing=[${r.missing.join(",")}] comments+${merged.added}`);
      for (const note of r.notes) log(`  note: ${note}`);
      outcomes.push({
        reelId: t.reelId, platform: t.platform, result: "collected", missing: r.missing, commentsAdded: merged.added,
      });
    } catch (error) {
      const reason = scrubError(error).slice(0, 400);
      log(`${t.reelId} ${t.platform}: failed: ${reason}`);
      outcomes.push({ reelId: t.reelId, platform: t.platform, result: "failed", reason });
    }
  }

  appendRun(opts.contentRoot, {
    ts: now().toISOString(),
    action: "collect",
    result: outcomes.some((o) => o.result === "failed") ? "partial" : "ok",
    dry_run: !!opts.dryRun,
    due_only: !!opts.dueOnly,
    reel: opts.reelId ?? null,
    collected: outcomes.filter((o) => o.result === "collected").length,
    skipped: outcomes.filter((o) => o.result === "skipped").length,
    failed: outcomes.filter((o) => o.result === "failed").map((o) => ({ reel_id: o.reelId, platform: o.platform, reason: o.reason })),
  });
  return outcomes;
}
