// The `insights` key of reel-it.config.json: read, validate and merge defaults.
//
// Same file resolution as the engine and the publisher (configFileCandidates).
// Unknown keys and wrong types fail loudly and name the offending key. The
// Instagram API version and login are not duplicated here: they are read from
// the publisher's `publish.instagram.api_version` and `publish.instagram.login`.
import { existsSync, readFileSync } from "node:fs";
import { configFileCandidates, normalizeEngineConfig } from "../pipeline/config.ts";
import type { EngineRoots } from "../pipeline/paths.ts";
import { normalizePublishConfig } from "../publish/config.ts";
import type { InstagramLogin } from "../publish/http.ts";
import { defaultInsightsConfig, isInsightPlatform, type InsightPlatform, type InsightsConfig } from "./types.ts";

const TOP_KEYS = new Set([
  "enabled", "timezone", "features", "snapshot_ages_hours", "report_age_hours", "rolling_window", "min_n_for_lift",
  "min_reels_for_active", "decay_after_analyses", "comments", "analyst", "youtube", "instagram", "http",
]);
const COMMENTS_KEYS = new Set(["enabled", "max_per_reel", "sample_per_reel"]);
const ANALYST_KEYS = new Set(["launcher", "agent", "model"]);
const YOUTUBE_KEYS = new Set(["analytics"]);
const INSTAGRAM_KEYS = new Set(["metric_groups"]);
const HTTP_KEYS = new Set(["timeout_ms"]);
const FEATURES_KEYS = new Set(["ask_patterns", "story_patterns"]);
const ASK_TYPE_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** True when `tz` is an IANA time zone this runtime knows. */
export function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function regexList(value: unknown, key: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v)) {
    throw new Error(`${key} must be an array of non-empty regex strings`);
  }
  for (const source of value as string[]) {
    try { new RegExp(source, "iu"); } catch { throw new Error(`${key} has an invalid regex: ${JSON.stringify(source).slice(0, 80)}`); }
  }
  return [...value as string[]];
}
const METRIC_RE = /^[a-z][a-z0-9_]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function objectAt(value: unknown, key: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${key} must be an object`);
  return value;
}

function rejectUnknown(obj: Record<string, unknown>, allowed: Set<string>, prefix: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`unknown ${prefix} config key "${key}"`);
  }
}

function positiveIntAt(obj: Record<string, unknown>, key: string, prefix: string, fallback: number): number {
  if (obj[key] === undefined) return fallback;
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${prefix}.${key} must be a positive number`);
  }
  return Math.floor(value);
}

function booleanAt(obj: Record<string, unknown>, key: string, prefix: string, fallback: boolean): boolean {
  if (obj[key] === undefined) return fallback;
  if (typeof obj[key] !== "boolean") throw new Error(`${prefix}.${key} must be true or false`);
  return obj[key] as boolean;
}

function stringAt(obj: Record<string, unknown>, key: string, prefix: string, fallback: string): string {
  if (obj[key] === undefined) return fallback;
  if (typeof obj[key] !== "string") throw new Error(`${prefix}.${key} must be a string`);
  return (obj[key] as string).trim();
}

/** Validate a loose `insights` object and merge it over the defaults. */
export function normalizeInsightsConfig(raw: unknown = undefined): InsightsConfig {
  const cfg = defaultInsightsConfig();
  if (raw === undefined) return cfg;
  if (!isRecord(raw)) throw new Error('"insights" must be an object');
  rejectUnknown(raw, TOP_KEYS, "insights");

  if (raw.enabled !== undefined) {
    if (!Array.isArray(raw.enabled)) throw new Error('insights.enabled must be an array of "instagram" and/or "youtube"');
    for (const p of raw.enabled) {
      if (!isInsightPlatform(p)) throw new Error(`unknown insights platform "${String(p)}" in insights.enabled`);
    }
    cfg.enabled = [...new Set(raw.enabled as InsightPlatform[])];
  }
  if (raw.timezone !== undefined) {
    if (typeof raw.timezone !== "string" || !isValidTimeZone(raw.timezone.trim())) {
      throw new Error(`insights.timezone must be an IANA time zone name such as "Europe/Berlin", got ${JSON.stringify(raw.timezone)}`);
    }
    cfg.timezone = raw.timezone.trim();
  }
  const features = objectAt(raw.features, "insights.features");
  rejectUnknown(features, FEATURES_KEYS, "insights.features");
  if (features.ask_patterns !== undefined) {
    if (!isRecord(features.ask_patterns)) throw new Error("insights.features.ask_patterns must be an object of ask type -> regex list");
    const asks: Record<string, string[]> = {};
    for (const [type, list] of Object.entries(features.ask_patterns)) {
      if (!ASK_TYPE_RE.test(type)) throw new Error(`insights.features.ask_patterns key "${type}" must be lowercase snake_case`);
      if (type === "none" || type === "multiple") throw new Error(`insights.features.ask_patterns key "${type}" is reserved`);
      asks[type] = regexList(list, `insights.features.ask_patterns.${type}`);
    }
    cfg.features.ask_patterns = asks;
  }
  if (features.story_patterns !== undefined) {
    cfg.features.story_patterns = regexList(features.story_patterns, "insights.features.story_patterns");
  }
  if (raw.snapshot_ages_hours !== undefined) {
    const ages = raw.snapshot_ages_hours;
    if (!Array.isArray(ages) || !ages.length
      || ages.some((a) => typeof a !== "number" || !Number.isFinite(a) || a <= 0)) {
      throw new Error("insights.snapshot_ages_hours must be a non-empty array of positive numbers");
    }
    cfg.snapshot_ages_hours = [...new Set(ages as number[])].sort((a, b) => a - b);
  }
  cfg.report_age_hours = positiveIntAt(raw, "report_age_hours", "insights", cfg.report_age_hours);
  cfg.rolling_window = positiveIntAt(raw, "rolling_window", "insights", cfg.rolling_window);
  cfg.min_n_for_lift = positiveIntAt(raw, "min_n_for_lift", "insights", cfg.min_n_for_lift);
  cfg.min_reels_for_active = positiveIntAt(raw, "min_reels_for_active", "insights", cfg.min_reels_for_active);
  cfg.decay_after_analyses = positiveIntAt(raw, "decay_after_analyses", "insights", cfg.decay_after_analyses);

  const comments = objectAt(raw.comments, "insights.comments");
  rejectUnknown(comments, COMMENTS_KEYS, "insights.comments");
  cfg.comments.enabled = booleanAt(comments, "enabled", "insights.comments", cfg.comments.enabled);
  cfg.comments.max_per_reel = positiveIntAt(comments, "max_per_reel", "insights.comments", cfg.comments.max_per_reel);
  cfg.comments.sample_per_reel = positiveIntAt(
    comments, "sample_per_reel", "insights.comments", cfg.comments.sample_per_reel,
  );

  const analyst = objectAt(raw.analyst, "insights.analyst");
  rejectUnknown(analyst, ANALYST_KEYS, "insights.analyst");
  cfg.analyst.launcher = stringAt(analyst, "launcher", "insights.analyst", cfg.analyst.launcher);
  if (cfg.analyst.launcher) {
    // Same vocabulary as the engine's `launcher` key, validated by the engine itself.
    try {
      normalizeEngineConfig({ launcher: cfg.analyst.launcher }, {});
    } catch {
      throw new Error(`insights.analyst.launcher must be "" or an engine launcher kind, got "${cfg.analyst.launcher}"`);
    }
  }
  cfg.analyst.agent = stringAt(analyst, "agent", "insights.analyst", cfg.analyst.agent) || cfg.analyst.agent;
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(cfg.analyst.agent)) {
    throw new Error(`insights.analyst.agent must be a kebab-case skill name, got "${cfg.analyst.agent}"`);
  }
  cfg.analyst.model = stringAt(analyst, "model", "insights.analyst", cfg.analyst.model);

  const youtube = objectAt(raw.youtube, "insights.youtube");
  rejectUnknown(youtube, YOUTUBE_KEYS, "insights.youtube");
  cfg.youtube.analytics = booleanAt(youtube, "analytics", "insights.youtube", cfg.youtube.analytics);

  const instagram = objectAt(raw.instagram, "insights.instagram");
  rejectUnknown(instagram, INSTAGRAM_KEYS, "insights.instagram");
  if (instagram.metric_groups !== undefined) {
    const groups = instagram.metric_groups;
    const valid = Array.isArray(groups) && groups.length > 0 && groups.every((g) => Array.isArray(g) && g.length > 0
      && g.every((m) => typeof m === "string" && METRIC_RE.test(m)));
    if (!valid) throw new Error("insights.instagram.metric_groups must be a non-empty array of non-empty metric-name arrays");
    const banned = (groups as string[][]).flat().filter((m) => m === "impressions" || m === "plays");
    if (banned.length) {
      throw new Error(`insights.instagram.metric_groups must not request deprecated metrics: ${banned.join(", ")}`);
    }
    cfg.instagram.metric_groups = (groups as string[][]).map((g) => [...g]);
  }

  const http = objectAt(raw.http, "insights.http");
  rejectUnknown(http, HTTP_KEYS, "insights.http");
  cfg.http.timeout_ms = positiveIntAt(http, "timeout_ms", "insights.http", cfg.http.timeout_ms);
  return cfg;
}

export interface LoadedInsightsConfig {
  insights: InsightsConfig;
  /** Reused from the publisher config so the version lives in one place. */
  instagramApiVersion: string;
  /** Reused from `publish.instagram.login` so the host choice lives in one place. */
  instagramLogin: InstagramLogin;
}

export function loadInsightsConfig(roots: EngineRoots, opts: { configPath?: string } = {}): LoadedInsightsConfig {
  let parsed: Record<string, unknown> = {};
  for (const candidate of configFileCandidates(roots, opts.configPath)) {
    if (!existsSync(candidate)) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(candidate, "utf8"));
    } catch {
      throw new Error("invalid JSON in the insights config file");
    }
    if (!isRecord(raw)) throw new Error("the insights config file must contain a JSON object");
    parsed = raw;
    break;
  }
  const publish = normalizePublishConfig(parsed.publish);
  return {
    insights: normalizeInsightsConfig(parsed.insights),
    instagramApiVersion: publish.instagram.api_version,
    instagramLogin: publish.instagram.login,
  };
}
