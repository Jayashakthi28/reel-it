// Post features: a deterministic snapshot of the packaging (posting time,
// title, caption, hashtags, cover hook, length) and the script's own content
// labels for one published reel, written to
// <contentRoot>/reels/<id>/insights/features.json.
//
// The feature report groups matched-age rates by one feature's buckets so the
// owner can see which packaging choices coincide with more views, likes and
// comments. It is honest by construction: n is shown per bucket, a bucket with
// fewer than TOO_FEW_BELOW reels is marked "too few" and never compared, and a
// lift percentage appears only when the bucket and the baseline both reach
// min_n_for_lift.
//
// Nothing here knows a channel or a language. Caption heuristics (ask words,
// story openers) are regexes from `insights.features`; a project adds its own.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reelDirOf } from "../pipeline/state.ts";
import { titleFromMeta } from "../publish/reel.ts";
import { readPublishRecord } from "../publish/store.ts";
import { buildReport, median, type ReportRow } from "./report.ts";
import { atomicWrite, featuresPathOf, listReelIds, readSnapshots, reelDurationSec } from "./store.ts";
import {
  INSIGHT_PLATFORMS, isInsightPlatform, type FeatureHeuristics, type InsightPlatform, type InsightsConfig,
} from "./types.ts";

export const FEATURES_VERSION = 1;
/** Buckets with fewer reels than this are "too few": shown, never compared. */
export const TOO_FEW_BELOW = 3;

export type TimeBucket = "night" | "early_morning" | "morning" | "afternoon" | "evening";
export const TIME_BUCKETS: TimeBucket[] = ["early_morning", "morning", "afternoon", "evening", "night"];
export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export type FirstLineStyle = "question" | "number" | "story" | "claim";

export interface PostTime {
  /** The UTC instant the post went (or goes) public. */
  at: string;
  source: "published_at" | "scheduled_for";
  timezone: string;
  local_date: string;
  hour: number;
  weekday: string;
  time_bucket: TimeBucket;
}

export interface TargetFeatures {
  status: string;
  remote_id: string | null;
  time: PostTime;
}

export interface PostFeatures {
  version: number;
  reel_id: string;
  computed_at: string;
  timezone: string;
  targets: Partial<Record<InsightPlatform, TargetFeatures>>;
  title: { text: string; length: number; is_question: boolean; has_number: boolean; has_emoji: boolean } | null;
  caption: {
    chars: number;
    lines: number;
    first_line: string;
    first_line_style: FirstLineStyle;
    /** The single ask type, "multiple" or "none". */
    ask_type: string;
    asks: string[];
    emoji_count: number;
  } | null;
  hashtags: { list: string[]; count: number };
  duration_sec: number | null;
  cover: { hook_text: string; words: number; chars: number } | null;
  script: { hook_type: string | null; pillar: string | null; emotion: string | null };
}

// ---------------------------------------------------------------- primitives

const EMOJI_RE = /\p{Extended_Pictographic}/gu;
const DIGIT_RE = /\p{Nd}/u;
const HASHTAG_RE = /(^|[^\p{L}\p{M}\p{N}_&])#([\p{L}\p{M}\p{N}_]+)/gu;
const QUESTION_RE = /[?？¿]/;
const QUOTE_START_RE = /^["“‘'«]/;

function chars(text: string): number {
  return Array.from(text).length;
}

export function countEmoji(text: string): number {
  return (text.match(EMOJI_RE) ?? []).length;
}

/** Hashtags in order of first appearance, without "#", deduplicated case-insensitively. */
export function extractHashtags(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of text.matchAll(HASHTAG_RE)) {
    const tag = m[2];
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

/** Local hour, weekday and date of an instant in an IANA time zone. */
export function localTime(at: Date, timezone: string): { local_date: string; hour: number; weekday: string } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", hourCycle: "h23", weekday: "short",
  }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const hour = Number(get("hour")) % 24;
  return { local_date: `${get("year")}-${get("month")}-${get("day")}`, hour, weekday: get("weekday") };
}

/** night 21-05, early_morning 05-08, morning 08-12, afternoon 12-17, evening 17-21 (local hours). */
export function timeBucket(hour: number): TimeBucket {
  if (hour >= 5 && hour < 8) return "early_morning";
  if (hour >= 8 && hour < 12) return "morning";
  if (hour >= 12 && hour < 17) return "afternoon";
  if (hour >= 17 && hour < 21) return "evening";
  return "night";
}

export function postTime(at: string, source: PostTime["source"], timezone: string): PostTime {
  const d = new Date(at);
  const local = localTime(d, timezone);
  return { at: d.toISOString(), source, timezone, ...local, time_bucket: timeBucket(local.hour) };
}

function compile(sources: string[]): RegExp[] {
  const out: RegExp[] = [];
  for (const s of sources) {
    try { out.push(new RegExp(s, "iu")); } catch { /* validated in config; ignore here */ }
  }
  return out;
}

/** question (has ?) > number (has a digit) > story (story pattern or opening quote) > claim. */
export function firstLineStyle(line: string, heuristics: FeatureHeuristics): FirstLineStyle {
  const text = line.trim();
  if (QUESTION_RE.test(text)) return "question";
  if (DIGIT_RE.test(text)) return "number";
  if (QUOTE_START_RE.test(text) || compile(heuristics.story_patterns).some((re) => re.test(text))) return "story";
  return "claim";
}

/** Ask types whose patterns match any caption line that is not only hashtags. */
export function detectAsks(caption: string, heuristics: FeatureHeuristics): string[] {
  const lines = caption.split(/\n/).map((l) => l.trim()).filter((l) => l && !/^(#[^\s#]+\s*)+$/u.test(l));
  const found: string[] = [];
  for (const [type, sources] of Object.entries(heuristics.ask_patterns)) {
    const res = compile(sources);
    if (lines.some((l) => res.some((re) => re.test(l)))) found.push(type);
  }
  return found;
}

function readJsonObject(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function metaString(meta: Record<string, unknown>, key: string): string | null {
  const v = meta[key];
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

// ---------------------------------------------------------------- compute + store

export interface ComputeFeaturesOptions {
  timezone: string;
  heuristics: FeatureHeuristics;
  now?: Date;
}

/**
 * Compute the feature snapshot for a reel from its current files. Returns null
 * when no target is published or scheduled (there is no post to describe).
 */
export function computeFeatures(contentRoot: string, reelId: string, opts: ComputeFeaturesOptions): PostFeatures | null {
  const record = readPublishRecord(contentRoot, reelId);
  if (!record) return null;
  const targets: PostFeatures["targets"] = {};
  for (const [platform, state] of Object.entries(record.targets)) {
    if (!isInsightPlatform(platform)) continue;
    // Published: the real go-public time. Scheduled: the time it will go public.
    // A YouTube schedule recorded as live has published_at == scheduled_for.
    let at: string | null = null;
    let source: PostTime["source"] = "published_at";
    if (state.status === "published" && state.published_at) {
      at = state.published_at;
      if (state.scheduled_for && Date.parse(state.scheduled_for) === Date.parse(state.published_at)) source = "scheduled_for";
    } else if (state.status === "scheduled" && state.scheduled_for) {
      at = state.scheduled_for;
      source = "scheduled_for";
    }
    if (!at || Number.isNaN(Date.parse(at))) continue;
    targets[platform] = { status: state.status, remote_id: state.remote_id, time: postTime(at, source, opts.timezone) };
  }
  if (!Object.keys(targets).length) return null;

  const dir = reelDirOf(contentRoot, reelId);
  const meta = (readJsonObject(join(dir, "script.json"))?.meta ?? {}) as Record<string, unknown>;
  const titleText = titleFromMeta(meta && typeof meta === "object" ? meta : {});
  const title = titleText
    ? {
      text: titleText,
      length: chars(titleText),
      is_question: QUESTION_RE.test(titleText),
      has_number: DIGIT_RE.test(titleText),
      has_emoji: countEmoji(titleText) > 0,
    }
    : null;

  const captionPath = join(dir, "caption.txt");
  const captionText = existsSync(captionPath) ? readFileSync(captionPath, "utf8").replace(/\r\n?/g, "\n").trim() : "";
  const hashtags = extractHashtags(captionText);
  let caption: PostFeatures["caption"] = null;
  if (captionText) {
    const lines = captionText.split("\n").map((l) => l.trim()).filter(Boolean);
    const first = lines[0] ?? "";
    const asks = detectAsks(captionText, opts.heuristics);
    caption = {
      chars: chars(captionText),
      lines: lines.length,
      first_line: first,
      first_line_style: firstLineStyle(first, opts.heuristics),
      ask_type: asks.length === 0 ? "none" : asks.length === 1 ? asks[0] : "multiple",
      asks,
      emoji_count: countEmoji(captionText),
    };
  }

  let duration = reelDurationSec(contentRoot, reelId);
  if (duration === null) {
    for (const p of INSIGHT_PLATFORMS) {
      const snaps = readSnapshots(contentRoot, reelId, p);
      const d = snaps.map((s) => s.metrics.duration_sec).find((v) => typeof v === "number" && v > 0);
      if (typeof d === "number") { duration = d; break; }
    }
  }

  const brief = readJsonObject(join(dir, "cover-brief.json"));
  const hook = typeof brief?.hookText === "string" ? brief.hookText.trim() : "";
  const cover = hook ? { hook_text: hook, words: hook.split(/\s+/).filter(Boolean).length, chars: chars(hook) } : null;

  return {
    version: FEATURES_VERSION,
    reel_id: reelId,
    computed_at: (opts.now ?? new Date()).toISOString(),
    timezone: opts.timezone,
    targets,
    title,
    caption,
    hashtags: { list: hashtags, count: hashtags.length },
    duration_sec: duration,
    cover,
    script: { hook_type: metaString(meta, "hook_type"), pillar: metaString(meta, "pillar"), emotion: metaString(meta, "emotion") },
  };
}

export function readFeatures(contentRoot: string, reelId: string): PostFeatures | null {
  const raw = readJsonObject(featuresPathOf(contentRoot, reelId));
  if (!raw || typeof raw.reel_id !== "string" || !raw.targets || typeof raw.targets !== "object") return null;
  return raw as unknown as PostFeatures;
}

/** Compute and write features.json. Returns the snapshot, or null when nothing is published. */
export function recordFeatures(contentRoot: string, reelId: string, opts: ComputeFeaturesOptions): PostFeatures | null {
  const features = computeFeatures(contentRoot, reelId, opts);
  if (!features) return null;
  atomicWrite(featuresPathOf(contentRoot, reelId), JSON.stringify(features, null, 2) + "\n");
  return features;
}

export interface BackfillResult { written: string[]; skipped: Array<{ reel_id: string; reason: string }> }

/** Write features.json for published reels; existing files are kept unless `force`. */
export function backfillFeatures(
  contentRoot: string, opts: ComputeFeaturesOptions & { force?: boolean; reelIds?: string[] },
): BackfillResult {
  const out: BackfillResult = { written: [], skipped: [] };
  for (const reelId of opts.reelIds ?? listReelIds(contentRoot)) {
    if (!opts.force && existsSync(featuresPathOf(contentRoot, reelId))) {
      out.skipped.push({ reel_id: reelId, reason: "features.json exists (use --force to recompute)" });
      continue;
    }
    let features: PostFeatures | null;
    try {
      features = recordFeatures(contentRoot, reelId, opts);
    } catch (error) {
      out.skipped.push({ reel_id: reelId, reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (features) out.written.push(reelId);
    else out.skipped.push({ reel_id: reelId, reason: "not published or scheduled" });
  }
  return out;
}

// ---------------------------------------------------------------- feature report

type Extract = (f: PostFeatures, platform: InsightPlatform) => string | string[] | null;

interface FeatureDef { description: string; kind: "packaging" | "content"; order?: string[]; extract: Extract }

function range(n: number | null | undefined, edges: Array<[number, string]>, last: string): string | null {
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  for (const [max, label] of edges) if (n <= max) return label;
  return last;
}

const time = (f: PostFeatures, p: InsightPlatform) => f.targets[p]?.time ?? null;

export const FEATURES: Record<string, FeatureDef> = {
  time_bucket: {
    description: "time of day the post went public (local time zone)", kind: "packaging",
    order: TIME_BUCKETS, extract: (f, p) => time(f, p)?.time_bucket ?? null,
  },
  hour: {
    description: "local hour the post went public", kind: "packaging",
    extract: (f, p) => { const t = time(f, p); return t ? String(t.hour).padStart(2, "0") : null; },
  },
  weekday: {
    description: "local weekday the post went public", kind: "packaging",
    order: WEEKDAYS, extract: (f, p) => time(f, p)?.weekday ?? null,
  },
  title_style: {
    description: "title is a question, has a number, or is a statement", kind: "packaging",
    order: ["question", "number", "statement"],
    extract: (f) => (f.title ? f.title.is_question ? "question" : f.title.has_number ? "number" : "statement" : null),
  },
  title_length: {
    description: "title length in characters", kind: "packaging", order: ["<=30", "31-60", ">60"],
    extract: (f) => range(f.title?.length, [[30, "<=30"], [60, "31-60"]], ">60"),
  },
  title_emoji: {
    description: "title contains an emoji", kind: "packaging", order: ["emoji", "no emoji"],
    extract: (f) => (f.title ? f.title.has_emoji ? "emoji" : "no emoji" : null),
  },
  caption_style: {
    description: "caption first-line style (question / claim / number / story)", kind: "packaging",
    order: ["question", "claim", "number", "story"], extract: (f) => f.caption?.first_line_style ?? null,
  },
  caption_length: {
    description: "caption length in characters", kind: "packaging", order: ["<=150", "151-500", ">500"],
    extract: (f) => range(f.caption?.chars, [[150, "<=150"], [500, "151-500"]], ">500"),
  },
  caption_lines: {
    description: "non-empty caption lines", kind: "packaging", order: ["1-3", "4-6", "7+"],
    extract: (f) => range(f.caption?.lines, [[3, "1-3"], [6, "4-6"]], "7+"),
  },
  ask_type: {
    description: "the caption's ask (follow / save / share / comment / ...)", kind: "packaging",
    extract: (f) => f.caption?.ask_type ?? null,
  },
  caption_emoji: {
    description: "emoji in the caption", kind: "packaging", order: ["0", "1-2", "3+"],
    extract: (f) => range(f.caption?.emoji_count, [[0, "0"], [2, "1-2"]], "3+"),
  },
  hashtag_count: {
    description: "number of hashtags", kind: "packaging", order: ["0", "1-3", "4-5", "6+"],
    extract: (f) => range(f.hashtags?.count, [[0, "0"], [3, "1-3"], [5, "4-5"]], "6+"),
  },
  hashtag_set: {
    description: "the exact hashtag set (sorted)", kind: "packaging",
    extract: (f) => (f.hashtags ? f.hashtags.list.map((t) => t.toLowerCase()).sort().join(" ") || "(none)" : null),
  },
  hashtag: {
    description: "each hashtag (a reel counts once in every tag it uses)", kind: "packaging",
    extract: (f) => (f.hashtags?.list.length ? f.hashtags.list.map((t) => `#${t.toLowerCase()}`) : null),
  },
  cover_hook_words: {
    description: "words in the cover hook", kind: "packaging", order: ["1-3", "4-5", "6+", "no cover brief"],
    extract: (f) => (f.cover ? range(f.cover.words, [[3, "1-3"], [5, "4-5"]], "6+") : "no cover brief"),
  },
  duration: {
    description: "reel length in seconds", kind: "content", order: ["<30", "30-59", "60-89", "90+"],
    extract: (f) => range(f.duration_sec, [[29.999, "<30"], [59.999, "30-59"], [89.999, "60-89"]], "90+"),
  },
  hook_type: { description: "script meta hook_type", kind: "content", extract: (f) => f.script?.hook_type ?? null },
  pillar: { description: "script meta pillar", kind: "content", extract: (f) => f.script?.pillar ?? null },
  emotion: { description: "script meta emotion", kind: "content", extract: (f) => f.script?.emotion ?? null },
};

export const FEATURE_NAMES = Object.keys(FEATURES);

export const FEATURE_METRICS = ["views", "likes_per_view", "comments_per_view", "shares_per_view", "saves_per_view", "view_pct"] as const;
export type FeatureMetric = typeof FEATURE_METRICS[number];

export interface FeatureBucket {
  bucket: string;
  n: number;
  reel_ids: string[];
  /** True when n < TOO_FEW_BELOW: medians are shown, nothing is compared. */
  too_few: boolean;
  medians: Record<FeatureMetric, number | null>;
  /** Bucket median vs the platform's overall median; null when too few or no value. */
  vs_overall: Record<FeatureMetric, "above" | "below" | "equal" | null>;
  /** Only when this bucket and the baseline both have >= min_n_for_lift reels. */
  lift_pct: Record<FeatureMetric, number | null>;
}

export interface FeaturePlatformReport {
  platform: InsightPlatform;
  n_matched: number;
  overall: Record<FeatureMetric, number | null>;
  buckets: FeatureBucket[];
}

export interface FeatureReport {
  feature: string;
  description: string;
  kind: "packaging" | "content";
  generated_at: string;
  timezone: string;
  report_age_hours: number;
  min_n_for_lift: number;
  too_few_below: number;
  platforms: FeaturePlatformReport[];
  /** Reels with a matched snapshot but no features.json (run `features --backfill`). */
  no_features: string[];
  immature: number;
  notes: string[];
}

function round(v: number | null, digits = 4): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

function metricValue(row: ReportRow, metric: FeatureMetric): number | null {
  if (metric === "views") return typeof row.views === "number" ? row.views : null;
  return row.rates[metric]?.value ?? null;
}

function medians(rows: ReportRow[]): Record<FeatureMetric, number | null> {
  const out = {} as Record<FeatureMetric, number | null>;
  for (const m of FEATURE_METRICS) {
    out[m] = round(median(rows.map((r) => metricValue(r, m)).filter((v): v is number => v !== null)));
  }
  return out;
}

export function buildFeatureReport(contentRoot: string, cfg: InsightsConfig, feature: string, now: Date = new Date()): FeatureReport {
  const def = FEATURES[feature];
  if (!def) throw new Error(`unknown feature "${feature}" (expected one of: ${FEATURE_NAMES.join(", ")})`);
  const report = buildReport(contentRoot, cfg, now);
  const featureCache = new Map<string, PostFeatures | null>();
  const featuresOf = (id: string) => {
    if (!featureCache.has(id)) featureCache.set(id, readFeatures(contentRoot, id));
    return featureCache.get(id)!;
  };
  const noFeatures = new Set<string>();
  const platforms: FeaturePlatformReport[] = [];
  for (const platform of INSIGHT_PLATFORMS) {
    const matched = report.rows.filter((r) => r.platform === platform && r.matched);
    if (!matched.length) continue;
    const overall = medians(matched);
    const groups = new Map<string, ReportRow[]>();
    for (const row of matched) {
      const f = featuresOf(row.reel_id);
      if (!f) { noFeatures.add(row.reel_id); continue; }
      const raw = def.extract(f, platform);
      const values = raw === null ? ["unknown"] : Array.isArray(raw) ? raw : [raw];
      for (const v of values) {
        if (!groups.has(v)) groups.set(v, []);
        groups.get(v)!.push(row);
      }
    }
    const order = def.order ?? [];
    const keys = [...groups.keys()].sort((a, b) => {
      const ia = order.indexOf(a); const ib = order.indexOf(b);
      if (a === "unknown" || b === "unknown") return a === "unknown" ? 1 : -1;
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib);
      return a.localeCompare(b);
    });
    const buckets: FeatureBucket[] = keys.map((bucket) => {
      const rows = groups.get(bucket)!;
      const n = rows.length;
      const tooFew = n < TOO_FEW_BELOW;
      const med = medians(rows);
      const vs = {} as FeatureBucket["vs_overall"];
      const lift = {} as FeatureBucket["lift_pct"];
      for (const m of FEATURE_METRICS) {
        vs[m] = null;
        lift[m] = null;
        const a = med[m]; const b = overall[m];
        if (tooFew || a === null || b === null) continue;
        const diff = a - b;
        vs[m] = Math.abs(diff) < 1e-12 ? "equal" : diff > 0 ? "above" : "below";
        if (n >= cfg.min_n_for_lift && matched.length >= cfg.min_n_for_lift && b !== 0) {
          lift[m] = round((diff / Math.abs(b)) * 100, 1);
        }
      }
      return { bucket, n, reel_ids: [...new Set(rows.map((r) => r.reel_id))].sort(), too_few: tooFew, medians: med, vs_overall: vs, lift_pct: lift };
    });
    platforms.push({ platform, n_matched: matched.length, overall, buckets });
  }

  const notes: string[] = [];
  const immature = report.rows.filter((r) => !r.matched).length;
  if (immature) notes.push(`${immature} reel/platform row(s) younger than ${cfg.report_age_hours}h are immature and left out.`);
  if (noFeatures.size) notes.push(`no features.json for: ${[...noFeatures].sort().join(", ")} (run insights features --backfill).`);
  notes.push(`buckets with fewer than ${TOO_FEW_BELOW} reels are "too few": medians shown, never compared.`);
  if (platforms.some((p) => p.n_matched < cfg.min_n_for_lift)) {
    notes.push(`fewer than ${cfg.min_n_for_lift} matched reels on a platform: no lift percentages, only above/below the overall median.`);
  }
  notes.push("buckets differ in more than this one feature; a difference here coincides with the feature, it does not prove cause.");
  if (feature === "hashtag") notes.push("a reel is counted once in every hashtag bucket it uses, so bucket counts add up to more than n.");
  return {
    feature, description: def.description, kind: def.kind, generated_at: now.toISOString(), timezone: cfg.timezone,
    report_age_hours: cfg.report_age_hours, min_n_for_lift: cfg.min_n_for_lift, too_few_below: TOO_FEW_BELOW,
    platforms, no_features: [...noFeatures].sort(), immature, notes,
  };
}

function fmt(metric: FeatureMetric, v: number | null): string {
  if (v === null) return "-";
  if (metric === "views") return String(Math.round(v));
  if (metric === "view_pct") return `${v.toFixed(1)}`;
  return `${(v * 100).toFixed(2)}%`;
}

const SHORT: Record<FeatureMetric, string> = {
  views: "views", likes_per_view: "likes/v", comments_per_view: "comments/v", shares_per_view: "shares/v",
  saves_per_view: "saves/v", view_pct: "view%",
};

/** Plain-text tables, stable for a given input. */
export function formatFeatureReport(r: FeatureReport): string {
  const out = [
    `insights report by ${r.feature}: ${r.description} [${r.kind}]`,
    `matched age ${r.report_age_hours}h; time zone ${r.timezone}; "too few" below ${r.too_few_below} reels; lift % only from ${r.min_n_for_lift} reels`,
  ];
  if (!r.platforms.length) out.push("", "(no matched reels yet: collect snapshots after the report age)");
  for (const p of r.platforms) {
    const header = ["bucket", "n", ...FEATURE_METRICS.map((m) => SHORT[m])];
    const lines: string[][] = [header, ["(overall)", String(p.n_matched), ...FEATURE_METRICS.map((m) => fmt(m, p.overall[m]))]];
    for (const b of p.buckets) {
      lines.push([
        b.bucket, b.too_few ? `${b.n} too few` : String(b.n),
        ...FEATURE_METRICS.map((m) => {
          let s = fmt(m, b.medians[m]);
          if (b.vs_overall[m] === "above") s += " ^";
          else if (b.vs_overall[m] === "below") s += " v";
          if (b.lift_pct[m] !== null) s += ` (${b.lift_pct[m]! >= 0 ? "+" : ""}${b.lift_pct[m]}%)`;
          return s;
        }),
      ]);
    }
    const widths = header.map((_, i) => Math.max(...lines.map((l) => l[i].length)));
    out.push("", `${p.platform}: ${p.n_matched} matched reel(s); bucket values are medians, ^/v = above/below the overall median`);
    out.push(...lines.map((l) => l.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd()));
  }
  if (r.notes.length) out.push("", ...r.notes.map((n) => `note: ${n}`));
  return out.join("\n") + "\n";
}
