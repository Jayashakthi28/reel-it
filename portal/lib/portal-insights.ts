// Insights views for the portal: per-reel performance, manual feedback, and the
// account-level insights page.
//
// Nothing here re-implements the storage contract (docs/insights.md): the
// readers, the feedback writer, the config loader and the deterministic report
// are imported from engine/insights. This module only shapes their output for
// the browser and validates portal input before it reaches the shared writer.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveRoots, type EngineRoots } from "../../engine/pipeline/paths.ts";
import { ageHours } from "../../engine/insights/collect.ts";
import { loadInsightsConfig } from "../../engine/insights/config.ts";
import { buildReport, normalise, type Report } from "../../engine/insights/report.ts";
import { buildFeatureReport, FEATURE_NAMES, FEATURES, type FeatureReport } from "../../engine/insights/features.ts";
import {
  addFeedback,
  publishedTargets,
  readComments,
  readFeedback,
  readLearnings,
  readRuns,
  readSnapshots,
  reelDurationSec,
  normalizeFeedback,
  type RunEntry,
} from "../../engine/insights/store.ts";
import {
  CORE_METRICS,
  defaultInsightsConfig,
  INSIGHT_PLATFORMS,
  type FeedbackEntry,
  type InsightPlatform,
  type InsightsConfig,
  type LearningsFile,
  type Snapshot,
  type StoredComment,
} from "../../engine/insights/types.ts";
import type { PortalRoots } from "./portal-types.ts";

export const FEEDBACK_TEXT_MAX = 4000;
export const FEEDBACK_TAGS_MAX = 10;
export const FEEDBACK_TAG_LEN_MAX = 40;
const TAG_RE = /^[a-z0-9][a-z0-9_-]*$/;
const COMMENTS_SHOWN = 50;
const RUNS_SHOWN = 20;

export interface LoadedConfig {
  config: InsightsConfig;
  /** A config problem, shown in the UI; defaults are used meanwhile. */
  error: string | null;
}

function engineRoots(roots: PortalRoots): EngineRoots {
  return resolveRoots({ projectRoot: roots.projectRoot, contentRoot: roots.contentRoot, pluginRoot: roots.repoRoot });
}

/** The project's `insights` config, or the defaults plus the reason when it does not load. */
export function loadPortalInsightsConfig(roots: PortalRoots): LoadedConfig {
  try {
    return { config: loadInsightsConfig(engineRoots(roots)).insights, error: null };
  } catch (error) {
    return { config: defaultInsightsConfig(), error: error instanceof Error ? error.message : String(error) };
  }
}

// ---------------------------------------------------------------- per reel

export interface MetricCell {
  value: number | null;
  /** Why the value is null (tooltip text); null when a value is present. */
  why: string | null;
}

export interface CommentView {
  id: string;
  text: string;
  author: string | null;
  like_count: number | null;
  published_at: string | null;
}

export interface ScheduledAge {
  age_hours: number;
  /** captured: a snapshot at or after this age exists; owed: due now; upcoming: not yet old enough. */
  state: "captured" | "owed" | "upcoming";
  /** When the reel reaches this age (ISO), for upcoming ages. */
  due_at: string | null;
}

export interface PlatformPerformance {
  platform: InsightPlatform;
  published: boolean;
  url: string | null;
  published_at: string | null;
  /** Current age of the published post in hours (null when unpublished). */
  age_hours: number | null;
  collect_enabled: boolean;
  snapshot_count: number;
  latest: {
    captured_at: string;
    age_hours: number;
    source: string;
    notes: string[];
    metrics: Record<string, MetricCell>;
    rates: Record<string, MetricCell>;
    view_pct_source: "native" | "derived" | null;
  } | null;
  /** Views over snapshots, oldest first (null views are kept as gaps). */
  series: Array<{ age_hours: number; captured_at: string; views: number | null }>;
  captured_ages: number[];
  schedule: ScheduledAge[];
  comments: { total: number; shown: CommentView[] };
}

export interface ReelPerformance {
  platforms: PlatformPerformance[];
  config_error: string | null;
  snapshot_ages_hours: number[];
}

/** Default reasons for metrics a platform does not report natively. */
const PLATFORM_GAPS: Record<InsightPlatform, Record<string, string>> = {
  instagram: {
    avg_view_pct: "Instagram reports no native average % viewed; see the derived rate below (watch time / duration).",
  },
  youtube: {
    avg_view_pct: "Needs the optional YouTube Analytics token (yt-analytics.readonly).",
    avg_watch_sec: "Needs the optional YouTube Analytics token (yt-analytics.readonly).",
    shares: "Needs the optional YouTube Analytics token (yt-analytics.readonly).",
    skip_rate: "YouTube does not report a skip rate.",
    reach: "YouTube does not report reach.",
    saves: "YouTube does not report saves.",
  },
};

function missingReason(platform: InsightPlatform, metric: string, snap: Snapshot): string {
  const note = snap.notes?.find((n) => typeof n === "string" && n.includes(metric));
  if (note) return note;
  return PLATFORM_GAPS[platform][metric] ?? "Not returned by the platform for this snapshot.";
}

function cell(value: unknown, why: () => string): MetricCell {
  return typeof value === "number" && Number.isFinite(value) ? { value, why: null } : { value: null, why: why() };
}

function commentTime(c: StoredComment): number {
  const t = Date.parse(c.published_at ?? "") || Date.parse(c.captured_at ?? "");
  return Number.isNaN(t) ? 0 : t;
}

function platformPerformance(
  roots: PortalRoots, reelId: string, platform: InsightPlatform, cfg: InsightsConfig, now: Date,
): PlatformPerformance {
  const target = publishedTargets(roots.contentRoot, reelId, now).find((t) => t.platform === platform) ?? null;
  const snaps = readSnapshots(roots.contentRoot, reelId, platform);
  const latestSnap = snaps.length ? snaps[snaps.length - 1] : null;
  // Whole hours keep the detail fingerprint stable between 5-second polls.
  const age = target ? Math.floor(ageHours(target.publishedAt, now)) : null;

  let latest: PlatformPerformance["latest"] = null;
  if (latestSnap) {
    const metrics: Record<string, MetricCell> = {};
    for (const name of CORE_METRICS) {
      metrics[name] = cell(latestSnap.metrics[name], () => missingReason(platform, name, latestSnap));
    }
    const n = normalise(latestSnap, reelDurationSec(roots.contentRoot, reelId));
    const rates: Record<string, MetricCell> = {};
    for (const [name, value] of Object.entries(n.rates)) {
      rates[name] = cell(value, () => {
        if (name === "view_pct") return "Needs avg % viewed, or avg watch seconds plus a known reel duration.";
        if (name === "skip_rate") return missingReason(platform, "skip_rate", latestSnap);
        const base = name.replace(/_per_view$/, "");
        if (!latestSnap.metrics.views) return "Needs a view count above zero.";
        return `Needs ${base}: ${missingReason(platform, base, latestSnap)}`;
      });
    }
    latest = {
      captured_at: latestSnap.captured_at,
      age_hours: latestSnap.age_hours,
      source: latestSnap.source,
      notes: Array.isArray(latestSnap.notes) ? latestSnap.notes.filter((x) => typeof x === "string") : [],
      metrics,
      rates,
      view_pct_source: n.viewPctSource,
    };
  }

  const capturedAges = snaps.map((s) => s.age_hours);
  const newest = capturedAges.length ? Math.max(...capturedAges) : -Infinity;
  const schedule: ScheduledAge[] = cfg.snapshot_ages_hours.map((a) => {
    if (newest >= a) return { age_hours: a, state: "captured", due_at: null };
    if (age !== null && age >= a) return { age_hours: a, state: "owed", due_at: null };
    const dueAt = target ? new Date(Date.parse(target.publishedAt) + a * 3600_000).toISOString() : null;
    return { age_hours: a, state: "upcoming", due_at: dueAt };
  });

  const comments = readComments(roots.contentRoot, reelId, platform).sort((a, b) => commentTime(b) - commentTime(a));

  return {
    platform,
    published: target !== null,
    url: target?.url ?? null,
    published_at: target?.publishedAt ?? null,
    age_hours: age,
    collect_enabled: cfg.enabled.includes(platform),
    snapshot_count: snaps.length,
    latest,
    series: snaps.map((s) => ({
      age_hours: s.age_hours,
      captured_at: s.captured_at,
      views: typeof s.metrics.views === "number" ? s.metrics.views : null,
    })),
    captured_ages: capturedAges,
    schedule,
    comments: {
      total: comments.length,
      shown: comments.slice(0, COMMENTS_SHOWN).map((c) => ({
        id: String(c.id),
        text: String(c.text),
        author: typeof c.author === "string" ? c.author : null,
        like_count: typeof c.like_count === "number" ? c.like_count : null,
        published_at: typeof c.published_at === "string" ? c.published_at : null,
      })),
    },
  };
}

export function readReelPerformance(roots: PortalRoots, reelId: string, now = new Date()): ReelPerformance {
  const { config, error } = loadPortalInsightsConfig(roots);
  return {
    platforms: INSIGHT_PLATFORMS.map((p) => platformPerformance(roots, reelId, p, config, now)),
    config_error: error,
    snapshot_ages_hours: config.snapshot_ages_hours,
  };
}

/** Newest first: the file is append-only, so reverse write order (clock-skew safe). */
export function readReelFeedback(contentRoot: string, reelId: string): FeedbackEntry[] {
  return readFeedback(contentRoot, reelId).reverse();
}

/** Compact per-platform counts for dashboard cards (latest snapshot), or null without snapshots. */
export type ReelStats = Partial<Record<InsightPlatform, { views: number | null; likes: number | null; age_hours: number }>>;

export function readReelStats(contentRoot: string, reelId: string): ReelStats | null {
  const out: ReelStats = {};
  for (const platform of INSIGHT_PLATFORMS) {
    const snaps = readSnapshots(contentRoot, reelId, platform);
    const s = snaps[snaps.length - 1];
    if (!s) continue;
    out[platform] = {
      views: typeof s.metrics.views === "number" ? s.metrics.views : null,
      likes: typeof s.metrics.likes === "number" ? s.metrics.likes : null,
      age_hours: s.age_hours,
    };
  }
  return Object.keys(out).length ? out : null;
}

// ---------------------------------------------------------------- feedback input

export class FeedbackInputError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Validate a portal feedback body strictly (nothing is silently dropped), then
 * normalise it with the engine's own normaliser so the line has the contract
 * shape with source "portal".
 */
export function validatePortalFeedback(body: Record<string, unknown>, now = new Date()): FeedbackEntry {
  const rating = body.rating;
  if (typeof rating !== "number" || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new FeedbackInputError("bad_rating", "rating must be an integer from 1 to 5");
  }
  const text = body.text ?? "";
  if (typeof text !== "string") throw new FeedbackInputError("bad_text", "text must be a string");
  if (text.length > FEEDBACK_TEXT_MAX) {
    throw new FeedbackInputError("bad_text", `text must be ${FEEDBACK_TEXT_MAX} characters or fewer`);
  }
  let rawTags: unknown[];
  if (body.tags === undefined || body.tags === null) rawTags = [];
  else if (typeof body.tags === "string") rawTags = body.tags.split(",");
  else if (Array.isArray(body.tags)) rawTags = body.tags;
  else throw new FeedbackInputError("bad_tags", "tags must be an array of strings or a comma-separated string");
  const tags: string[] = [];
  for (const t of rawTags) {
    if (typeof t !== "string") throw new FeedbackInputError("bad_tags", "every tag must be a string");
    const tag = t.trim().toLowerCase();
    if (!tag) continue;
    if (tag.length > FEEDBACK_TAG_LEN_MAX) {
      throw new FeedbackInputError("bad_tags", `tags must be ${FEEDBACK_TAG_LEN_MAX} characters or fewer`);
    }
    if (!TAG_RE.test(tag)) {
      throw new FeedbackInputError("bad_tags", `tag "${tag.slice(0, 40)}" may only use a-z, 0-9, "-" and "_"`);
    }
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length > FEEDBACK_TAGS_MAX) {
    throw new FeedbackInputError("bad_tags", `at most ${FEEDBACK_TAGS_MAX} tags`);
  }
  return normalizeFeedback({ rating, text, tags, source: "portal", ts: now.toISOString() });
}

/** Append one feedback line through the engine's writer. */
export function appendPortalFeedback(contentRoot: string, reelId: string, entry: FeedbackEntry): void {
  addFeedback(contentRoot, reelId, entry);
}

// ---------------------------------------------------------------- account page

export const DEFAULT_PAGE_FEATURE = "time_bucket";

export function isFeatureName(value: unknown): value is string {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(FEATURES, value);
}

export interface InsightsPage {
  report: Report | null;
  report_error: string | null;
  /** The "By feature" view: one feature's buckets with n and median rates. */
  by_feature: {
    feature: string;
    features: Array<{ name: string; kind: "packaging" | "content"; description: string }>;
    report: FeatureReport | null;
    error: string | null;
  };
  learnings: LearningsFile | null;
  learnings_error: string | null;
  runs: RunEntry[];
  config: {
    enabled: InsightPlatform[];
    snapshot_ages_hours: number[];
    report_age_hours: number;
    rolling_window: number;
    min_n_for_lift: number;
    analyst_launcher: string;
    timezone: string;
    error: string | null;
  };
  cli_available: boolean;
  generated_at: string;
}

export function insightsCliPath(repoRoot: string): string {
  return join(repoRoot, "engine", "insights", "cli.ts");
}

export function readInsightsPage(roots: PortalRoots, now = new Date(), feature: string = DEFAULT_PAGE_FEATURE): InsightsPage {
  const { config, error } = loadPortalInsightsConfig(roots);
  let report: Report | null = null;
  let reportError: string | null = null;
  try {
    report = buildReport(roots.contentRoot, config, now);
  } catch (e) {
    reportError = e instanceof Error ? e.message : String(e);
  }
  const chosen = isFeatureName(feature) ? feature : DEFAULT_PAGE_FEATURE;
  let featureReport: FeatureReport | null = null;
  let featureError: string | null = null;
  try {
    featureReport = buildFeatureReport(roots.contentRoot, config, chosen, now);
  } catch (e) {
    featureError = e instanceof Error ? e.message : String(e);
  }
  let learnings: LearningsFile | null = null;
  let learningsError: string | null = null;
  try {
    learnings = readLearnings(roots.contentRoot);
  } catch (e) {
    learningsError = e instanceof Error ? e.message : String(e);
  }
  const runs = readRuns(roots.contentRoot).slice(-RUNS_SHOWN).reverse();
  return {
    report,
    report_error: reportError,
    by_feature: {
      feature: chosen,
      features: FEATURE_NAMES.map((name) => ({ name, kind: FEATURES[name].kind, description: FEATURES[name].description })),
      report: featureReport,
      error: featureError,
    },
    learnings,
    learnings_error: learningsError,
    runs,
    config: {
      enabled: config.enabled,
      snapshot_ages_hours: config.snapshot_ages_hours,
      report_age_hours: config.report_age_hours,
      rolling_window: config.rolling_window,
      min_n_for_lift: config.min_n_for_lift,
      analyst_launcher: config.analyst.launcher,
      timezone: config.timezone,
      error,
    },
    cli_available: existsSync(insightsCliPath(roots.repoRoot)),
    generated_at: now.toISOString(),
  };
}
