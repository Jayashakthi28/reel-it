// Shared insight types, defaults and the storage vocabulary.
//
// Channel-neutral: a snapshot is a set of platform numbers for one published
// reel at one age. Nothing here knows about a channel, a language or a topic.
// The storage contract is documented in docs/insights.md; a UI may rely on it.
export type InsightPlatform = "instagram" | "youtube";
export const INSIGHT_PLATFORMS: InsightPlatform[] = ["instagram", "youtube"];

export function isInsightPlatform(value: unknown): value is InsightPlatform {
  return value === "instagram" || value === "youtube";
}

/** Normalised metric names every snapshot carries (null = not available). */
export const CORE_METRICS = [
  "views", "likes", "comments", "shares", "saves", "reach",
  "avg_view_pct", "avg_watch_sec", "skip_rate",
] as const;
export type CoreMetric = typeof CORE_METRICS[number];

export type Metrics = Record<CoreMetric, number | null> & Record<string, number | null>;

export function emptyMetrics(): Metrics {
  const out: Record<string, number | null> = {};
  for (const name of CORE_METRICS) out[name] = null;
  return out as Metrics;
}

/** One line of <contentRoot>/reels/<id>/insights/<platform>.jsonl. */
export interface Snapshot {
  captured_at: string;
  published_at: string;
  age_hours: number;
  platform: InsightPlatform;
  remote_id: string;
  metrics: Metrics;
  /** Metric names that were requested or expected but not available. */
  missing: string[];
  /** Which API(s) produced the numbers, e.g. "youtube-data-api+youtube-analytics". */
  source: string;
  /** The scheduled age bucket this snapshot satisfied (null for an ad-hoc collect). */
  due_age_hours: number | null;
  /** Redacted, non-secret notes (skipped sub-calls, degraded permissions). */
  notes: string[];
}

/** One line of <contentRoot>/reels/<id>/insights/comments-<platform>.jsonl. */
export interface StoredComment {
  id: string;
  text: string;
  author: string | null;
  like_count: number | null;
  published_at: string | null;
  captured_at: string;
}

/** One line of <contentRoot>/reels/<id>/feedback.jsonl. */
export interface FeedbackEntry {
  ts: string;
  rating: number;
  text: string;
  tags: string[];
  source: "portal" | "cli";
}

export type LearningKind = "do" | "avoid" | "test";
export type LearningConfidence = "low" | "medium" | "high";
export type LearningSource = "metrics" | "comments" | "human" | "mixed";
export type LearningStatus = "proposed" | "active" | "retired";

export interface LearningEvidence { reel_id: string; why: string }

export interface Learning {
  id: string;
  statement: string;
  kind: LearningKind;
  evidence: LearningEvidence[];
  confidence: LearningConfidence;
  source: LearningSource;
  first_seen: string;
  last_confirmed: string;
  status: LearningStatus;
  /** Analyses since the last confirmation (drives decay; human learnings never decay). */
  unconfirmed_runs: number;
}

export interface NoiseItem { statement: string; why: string }
export interface NextTest { change: string; variable: string; hypothesis: string }

/** What a group of viewer comments is about (assigned by the analyst). */
export type CommentClusterKind = "question" | "confusion" | "praise" | "correction" | "topic_request";
export const COMMENT_CLUSTER_KINDS: CommentClusterKind[] = ["question", "confusion", "praise", "correction", "topic_request"];

export interface CommentClusterItem {
  reel_id: string;
  kind: CommentClusterKind;
  /** One-line paraphrase of what the comments say (never a quote of a username). */
  summary: string;
  /** Platform comment ids the cluster is built from (only ids the analyst was shown survive). */
  comment_ids: string[];
}

export interface TopicRequestEvidence { reel_id: string; comment_id: string }

export interface TopicRequest {
  topic: string;
  evidence: TopicRequestEvidence[];
  note: string;
  first_seen: string;
  last_seen: string;
}

export interface Confusion {
  reel_id: string;
  /** The point in the reel viewers did not understand. */
  point: string;
  /** A concrete script change that would have prevented it. */
  suggested_fix: string;
  comment_ids: string[];
}

/** Packaging variables a posting plan may vary (one per plan). */
export const PACKAGING_VARIABLES = [
  "time_bucket", "hour", "weekday", "title_style", "title_length", "caption_style", "caption_length",
  "ask_type", "hashtag_set", "hashtag_count", "cover_hook",
] as const;
export type PackagingVariable = typeof PACKAGING_VARIABLES[number];

export interface PostingSlot {
  /** 1-based order of the next reels. */
  order: number;
  /** The value of the varied variable for this reel (e.g. "evening"). */
  value: string;
  /** Optional suggested publish time (ISO 8601 with offset). */
  at: string | null;
  note: string;
}

export interface PostingPlan {
  variable: PackagingVariable;
  /** Packaging choices kept identical across the slots. */
  hold_constant: string[];
  rationale: string;
  slots: PostingSlot[];
}

/** <contentRoot>/insights/learnings.json */
export interface LearningsFile {
  generated_at: string;
  n_reels: number;
  n_with_data: number;
  analyses: number;
  summary: string;
  sample_note: string;
  learnings: Learning[];
  noise: NoiseItem[];
  next_tests: NextTest[];
  /** Latest analysis: viewer comments grouped by what they are about, per reel. */
  comment_clusters: CommentClusterItem[];
  /** Accumulated across analyses, merged by topic. */
  topic_requests: TopicRequest[];
  /** Latest analysis: points viewers did not understand, with a script fix. */
  confusions: Confusion[];
  /** Latest analysis: the next packaging experiment (one variable), or null. */
  posting_plan: PostingPlan | null;
}

export function emptyLearningsFile(): LearningsFile {
  return {
    generated_at: "", n_reels: 0, n_with_data: 0, analyses: 0, summary: "", sample_note: "",
    learnings: [], noise: [], next_tests: [],
    comment_clusters: [], topic_requests: [], confusions: [], posting_plan: null,
  };
}

export interface FeatureHeuristics {
  /** Ask type -> case-insensitive regex sources matched against caption lines. */
  ask_patterns: Record<string, string[]>;
  /** Regex sources that mark a caption's first line as a story opener. */
  story_patterns: string[];
}

export interface InsightsConfig {
  /** Platforms collect may read. Empty = none. */
  enabled: InsightPlatform[];
  /** IANA time zone used for posting-time features (hour, weekday, bucket). */
  timezone: string;
  /** Snapshot ages after published_at, in hours (ascending). */
  snapshot_ages_hours: number[];
  /** Age the report matches reels at (a reel younger than this is "immature"). */
  report_age_hours: number;
  /** How many of the most recent matched reels form the rolling median. */
  rolling_window: number;
  /** Below this many matched reels the report never prints a lift percentage. */
  min_n_for_lift: number;
  /** Distinct reels a non-human learning must hold on before it becomes active. */
  min_reels_for_active: number;
  /** A learning not reconfirmed in this many analyses is retired. */
  decay_after_analyses: number;
  comments: {
    enabled: boolean;
    /** Most comments fetched per reel per platform per collect. */
    max_per_reel: number;
    /** Comments per reel handed to the analyst after clustering. */
    sample_per_reel: number;
  };
  analyst: {
    /** "" = the engine's launcher; otherwise any engine launcher kind (manual, command, fake, ...). */
    launcher: string;
    /** Skill folder and agents-config stage key used for model resolution. */
    agent: string;
    /** Explicit model id; "" = agents config stage primary for `agent`. */
    model: string;
  };
  youtube: {
    /** Use the optional YouTube Analytics token when present. */
    analytics: boolean;
  };
  instagram: {
    /** Metric groups requested together; a failing group is retried one metric at a time. */
    metric_groups: string[][];
  };
  http: { timeout_ms: number };
  /** Deterministic caption heuristics; a project adds patterns for its own language. */
  features: FeatureHeuristics;
}

export const DEFAULT_ASK_PATTERNS: Record<string, string[]> = {
  follow: ["\\bfollow\\b", "\\bsubscribe\\b"],
  save: ["\\bsave\\b", "\\bbookmark\\b"],
  share: ["\\bshare\\b", "\\bsend (this|it) to\\b"],
  comment: ["\\bcomment\\b", "\\btell us\\b", "\\blet us know\\b", "\\bin the comments\\b"],
  tag: ["\\btag (a|your|someone)\\b"],
};

export const DEFAULT_STORY_PATTERNS: string[] = [
  "^(when|one day|yesterday|last (week|month|year|season)|this morning|years ago|once)\\b",
  "^(i|we|my|our)\\b",
];

export const DEFAULT_TIMEZONE = "UTC";

export const DEFAULT_IG_METRIC_GROUPS: string[][] = [
  ["views", "reach", "likes", "comments"],
  ["saved", "shares", "total_interactions"],
  ["ig_reels_avg_watch_time", "ig_reels_video_view_total_time"],
  ["reels_skip_rate"],
];

export function defaultInsightsConfig(): InsightsConfig {
  return {
    enabled: [],
    timezone: DEFAULT_TIMEZONE,
    snapshot_ages_hours: [24, 72, 168, 672],
    report_age_hours: 168,
    rolling_window: 20,
    min_n_for_lift: 10,
    min_reels_for_active: 3,
    decay_after_analyses: 4,
    comments: { enabled: true, max_per_reel: 200, sample_per_reel: 15 },
    analyst: { launcher: "", agent: "performance-analyst", model: "" },
    youtube: { analytics: true },
    instagram: { metric_groups: DEFAULT_IG_METRIC_GROUPS.map((g) => [...g]) },
    http: { timeout_ms: 30000 },
    features: {
      ask_patterns: Object.fromEntries(Object.entries(DEFAULT_ASK_PATTERNS).map(([k, v]) => [k, [...v]])),
      story_patterns: [...DEFAULT_STORY_PATTERNS],
    },
  };
}

/** Stable exit codes, aligned with the publisher's vocabulary. */
export const INSIGHTS_EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  invalidOutput: 3,
  credentials: 5,
} as const;
