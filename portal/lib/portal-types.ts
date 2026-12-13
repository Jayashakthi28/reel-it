// Shared portal types.
//
// These field names are the HTTP contract the frontend is written against.
// Keep them exactly as they are; add new fields only when the contract does.

export type PublishStatus =
  | "not_published"
  | "queued"
  | "uploading"
  | "processing"
  | "published"
  | "scheduled"
  | "failed";

export interface PublishTarget {
  status: PublishStatus;
  remote_id: string | null;
  url: string | null;
  published_at: string | null;
  error: string | null;
  attempts: number;
  dry_run: boolean;
  /** When a scheduled post goes public (YouTube publishAt, or a pending Instagram entry). */
  scheduled_for: string | null;
}

export type ApprovalState = "approved" | "rejected" | "changes_requested" | null;

export interface Approval {
  state: ApprovalState;
  approved: boolean;
  approved_at: string | null;
  note: string | null;
  reason: string | null;
  updated_at: string | null;
}

export interface PublishTargets {
  instagram: PublishTarget | null;
  youtube: PublishTarget | null;
}

export interface PublishRecord {
  reel_id: string;
  approval: Approval;
  targets: PublishTargets;
}

export interface FileRef {
  name: string;
  rel: string;
  kind: "prompt" | "review";
}

export interface Titles {
  primary: string;
  secondary: string[];
}

export interface ReelSummary {
  id: string;
  titles: Titles;
  overall: string;
  currentStage: { id: string; status: string; persona?: string; icon?: string } | null;
  updatedAt: string | null;
  approval: Approval;
  publish: PublishTargets;
  buckets: string[];
  primaryBucket: string;
  render: boolean;
  stageProgress: { done: number; total: number };
  hasPublishRecord: boolean;
  /** Required items (title, caption, cover) the reel lacks. */
  missing: string[];
  /** Latest snapshot views/likes per platform; null when no snapshots exist. */
  stats?: import("./portal-insights.ts").ReelStats | null;
}

export interface StageView {
  id: string;
  status: string;
  round: number;
  gateFixes: number;
  model: string | null;
  provider: string | null;
  verdict: string | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  wallClockSec: number;
  ledgerWallClockSec: number | null;
  ledgerAttempts: number;
  reused: boolean;
  /** Human role for this stage, when stages.yaml defines one. */
  persona?: string;
  icon?: string;
  summary?: string;
  checks?: string[];
  prompts: FileRef[];
  reviews: FileRef[];
  artifacts: string[];
}

/** One stage role, or one post-pipeline role, in the Team page. */
export interface StagePersona {
  id: string;
  kind: string;
  persona: string;
  icon: string;
  summary: string;
  checks: string[];
  /** False for roles that run after the stage graph (publishing, analysis). */
  pipeline: boolean;
}

export interface TeamMember extends StagePersona {
  /** Model the scoreboard recommends for this stage, or null. */
  model: string | null;
  attempts: number;
  pass_rate: number | null;
  too_few: boolean;
  reason: string | null;
  alternatives: string[];
}

export interface TeamPage {
  generated_at: string;
  crew: TeamMember[];
  error: string | null;
}

export interface PlanSource {
  name: string;
  /** http(s) URL, or null for a named source without a link. */
  url: string | null;
  /** Pack-declared trust tier label, when the plan item recorded one. */
  tier?: string | null;
}

export interface PlanItem {
  /** Stable key: "plan:<id>" or "reel:<id>". */
  key: string;
  origin: "plan" | "reel";
  id: string;
  title: string;
  hook: string;
  target_date: string | null;
  priority: string | number | null;
  status: string;
  /** Scout idea fields (empty for hand-written plan items). */
  category: string | null;
  score: number | null;
  why_now: string | null;
  /** True for the nightly scout's selected picks. */
  selected: boolean;
  /** Short note recorded when research/production refined the idea. */
  refinement: string | null;
  sources: PlanSource[];
  /** Reel id when the item comes from a live reel or a produced plan idea. */
  reel_id: string | null;
  /** Live pipeline step, with its human role when known. */
  current_stage: { id: string; status: string; persona: string | null; icon: string | null } | null;
  progress: { done: number; total: number; percent: number } | null;
  /** Published or scheduled links, labelled generically. */
  links: Array<{ label: string; url: string }>;
}

export interface PlanColumn {
  key: "ideas" | "in-production" | "ready" | "scheduled" | "published";
  label: string;
  hint: string;
  items: PlanItem[];
}

export interface PlanDailyRun {
  date: string;
  /** The daily summary markdown, capped for display. */
  text: string;
}

export interface PlanPage {
  generated_at: string;
  columns: PlanColumn[];
  totals: Record<string, number>;
  /** Plan files that contributed items (file names only). */
  files: string[];
  /** Roles that feed the board (nightly scout, daily showrunner). */
  roles: StagePersona[];
  /** Latest daily run summaries, newest first. */
  daily: PlanDailyRun[];
  error: string | null;
}

export interface ScriptScene {
  id: string;
  speaker: string;
  beat: string | null;
  text: string;
  background: string;
  layout: string | null;
  props: string[];
}

export interface ScriptView {
  meta: Record<string, unknown>;
  scenes: ScriptScene[];
  post: Record<string, unknown> | null;
}

export interface MediaRef {
  url: string;
  name: string;
  size: number;
}

export interface PipelineSummary {
  overall: string;
  pack: string | null;
  conceptName: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  droppedReason: string | null;
}

export interface ReelDetail {
  summary: ReelSummary;
  pipeline: PipelineSummary;
  stages: StageView[];
  prompts: FileRef[];
  reviews: FileRef[];
  script: ScriptView | null;
  story: string | null;
  caption: string | null;
  media: {
    render: MediaRef | null;
    cover: MediaRef | null;
    contactSheet: MediaRef | null;
  };
  publisher: PublisherStatus;
  quota: Quota | null;
  release: ReleaseState;
  /** Per-platform metrics, schedule and comments (engine/insights storage). */
  performance?: import("./portal-insights.ts").ReelPerformance | null;
  /** Manual feedback entries, newest first. */
  feedback?: import("../../engine/insights/types.ts").FeedbackEntry[];
  /** Set when performance or feedback could not be read. */
  insightsError?: string | null;
}

export type ReleaseTarget = "instagram" | "youtube";
export type ReleaseTargetOrAll = ReleaseTarget | "all";

/**
 * Read-only release readiness mirroring the publish CLI's gates. Holds only
 * presence booleans, key names and human-readable blockers: never secrets.
 */
export interface ReleaseState {
  approved: boolean;
  pipeline: string | null;
  render: boolean;
  dryRun: boolean;
  killSwitch: boolean;
  enabled: string[];
  credentials: Record<ReleaseTarget, boolean>;
  blockers: Record<ReleaseTargetOrAll, string[]>;
  allowed: Record<ReleaseTargetOrAll, boolean>;
  /** Required items (title, caption, cover) the reel lacks. */
  missing: string[];
  /** Refresh title, description and thumbnail of the published YouTube video. */
  update: { allowed: boolean; blockers: string[] };
  /** Upload anew, then delete the previous YouTube video. */
  replace: { allowed: boolean; blockers: string[] };
}

export interface Quota {
  date: string;
  used: number;
  limit: number;
  remaining: number | null;
}

export interface PublisherStatus {
  available: boolean;
  reason: string | null;
}

export interface PortalRoots {
  projectRoot: string;
  contentRoot: string;
  repoRoot: string;
}

export interface PortalOptions {
  projectRoot: string;
  contentRoot?: string;
  port?: number;
  token?: string;
  tokenFile?: string;
}

export interface Portal {
  server: import("node:http").Server;
  token: string;
  url: string;
  roots: PortalRoots;
}
