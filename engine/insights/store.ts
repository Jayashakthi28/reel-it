// Insight storage: append-only snapshots, deduplicated comments, manual
// feedback, the learnings file and the run audit log. Paths and shapes are a
// public contract (docs/insights.md); a portal builds UI on them.
import {
  appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { reelDirOf, SLUG_RE } from "../pipeline/state.ts";
import { readPublishRecord } from "../publish/store.ts";
import { cleanForStorage } from "./sanitize.ts";
import {
  emptyLearningsFile, emptyMetrics, isInsightPlatform, type FeedbackEntry, type InsightPlatform,
  type LearningsFile, type Snapshot, type StoredComment,
} from "./types.ts";

export function insightsDirOfReel(contentRoot: string, reelId: string): string {
  return join(reelDirOf(contentRoot, reelId), "insights");
}
export function snapshotPathOf(contentRoot: string, reelId: string, platform: InsightPlatform): string {
  return join(insightsDirOfReel(contentRoot, reelId), `${platform}.jsonl`);
}
export function commentsPathOf(contentRoot: string, reelId: string, platform: InsightPlatform): string {
  return join(insightsDirOfReel(contentRoot, reelId), `comments-${platform}.jsonl`);
}
export function feedbackPathOf(contentRoot: string, reelId: string): string {
  return join(reelDirOf(contentRoot, reelId), "feedback.jsonl");
}
export function accountInsightsDir(contentRoot: string): string {
  return join(contentRoot, "insights");
}
export function learningsJsonPath(contentRoot: string): string {
  return join(accountInsightsDir(contentRoot), "learnings.json");
}
export function learningsMdPath(contentRoot: string): string {
  return join(accountInsightsDir(contentRoot), "learnings.md");
}
export function topicRequestsMdPath(contentRoot: string): string {
  return join(accountInsightsDir(contentRoot), "topic-requests.md");
}
export function postingPlanMdPath(contentRoot: string): string {
  return join(accountInsightsDir(contentRoot), "posting-plan.md");
}
export function featuresPathOf(contentRoot: string, reelId: string): string {
  return join(insightsDirOfReel(contentRoot, reelId), "features.json");
}
export function runsLogPath(contentRoot: string): string {
  return join(accountInsightsDir(contentRoot), "runs.jsonl");
}

export function assertReelId(reelId: string): void {
  if (!SLUG_RE.test(reelId)) throw new Error(`invalid reel id "${reelId}" (expected lowercase letters, digits and dashes)`);
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const out: T[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as T;
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch { /* a truncated line must not break a reader */ }
  }
  return out;
}

function appendJsonl(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(value) + "\n");
}

export function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, text);
  renameSync(temp, path);
}

// ---------------------------------------------------------------- reels

/** Reel ids under <contentRoot>/reels, sorted. */
export function listReelIds(contentRoot: string): string[] {
  const dir = join(contentRoot, "reels");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => SLUG_RE.test(name))
    .filter((name) => { try { return statSync(join(dir, name)).isDirectory(); } catch { return false; } })
    .sort();
}

export interface PublishedTarget {
  reelId: string;
  platform: InsightPlatform;
  remoteId: string;
  /** When the post went public: published_at, or scheduled_for for a scheduled upload. */
  publishedAt: string;
  url: string | null;
  /** The scheduled go-public time, when the post was scheduled. */
  scheduledFor?: string | null;
}

/**
 * Targets that are public now: publish.json says published with a remote id and
 * a timestamp, or scheduled (YouTube publishAt) with a remote id and a
 * scheduled time that has passed. A scheduled post's age counts from
 * scheduled_for, the moment it became public.
 */
export function publishedTargets(contentRoot: string, reelId: string, now: Date = new Date()): PublishedTarget[] {
  let record;
  try {
    record = readPublishRecord(contentRoot, reelId);
  } catch {
    return [];
  }
  if (!record) return [];
  const out: PublishedTarget[] = [];
  for (const [platform, state] of Object.entries(record.targets)) {
    if (!isInsightPlatform(platform)) continue;
    if (!state.remote_id) continue;
    if (state.status === "scheduled") {
      const at = state.scheduled_for ? Date.parse(state.scheduled_for) : NaN;
      if (Number.isNaN(at) || at > now.getTime()) continue;
      out.push({
        reelId, platform, remoteId: state.remote_id, publishedAt: new Date(at).toISOString(), url: state.url,
        scheduledFor: state.scheduled_for,
      });
      continue;
    }
    // remote_id/published_at describe the last successful publish and survive a
    // later failed or dry-run attempt, so they (not `status`) decide "published".
    if (!state.published_at) continue;
    if (Number.isNaN(Date.parse(state.published_at))) continue;
    const publishedAt = state.scheduled_for && !Number.isNaN(Date.parse(state.scheduled_for))
      && Date.parse(state.scheduled_for) > Date.parse(state.published_at)
      ? new Date(Date.parse(state.scheduled_for)).toISOString()
      : state.published_at;
    out.push({
      reelId, platform, remoteId: state.remote_id, publishedAt, url: state.url, scheduledFor: state.scheduled_for,
    });
  }
  return out;
}

/** Reel duration in seconds: timing.json totalSec, then script.json meta duration fields. */
export function reelDurationSec(contentRoot: string, reelId: string): number | null {
  const dir = reelDirOf(contentRoot, reelId);
  const read = (name: string): Record<string, unknown> | null => {
    const p = join(dir, name);
    if (!existsSync(p)) return null;
    try {
      const v = JSON.parse(readFileSync(p, "utf8")) as unknown;
      return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
    } catch { return null; }
  };
  const timing = read("timing.json");
  if (typeof timing?.totalSec === "number" && timing.totalSec > 0) return timing.totalSec;
  const meta = read("script.json")?.meta as Record<string, unknown> | undefined;
  for (const key of ["duration_sec", "durationSec", "target_sec"]) {
    const v = meta?.[key];
    if (typeof v === "number" && v > 0) return v;
  }
  return null;
}

/** A short human title for a reel (script meta), or null. */
export function reelTitle(contentRoot: string, reelId: string): string | null {
  const p = join(reelDirOf(contentRoot, reelId), "script.json");
  if (!existsSync(p)) return null;
  try {
    const meta = (JSON.parse(readFileSync(p, "utf8")) as { meta?: Record<string, unknown> }).meta ?? {};
    for (const [k, v] of Object.entries(meta)) {
      if (k.startsWith("title") && typeof v === "string" && v.trim()) return v.trim();
    }
  } catch { /* ignore */ }
  return null;
}

// ---------------------------------------------------------------- snapshots

export function appendSnapshot(contentRoot: string, reelId: string, snap: Snapshot): string {
  const path = snapshotPathOf(contentRoot, reelId, snap.platform);
  appendJsonl(path, snap);
  return path;
}

export function readSnapshots(contentRoot: string, reelId: string, platform: InsightPlatform): Snapshot[] {
  return readJsonl<Snapshot>(snapshotPathOf(contentRoot, reelId, platform))
    .filter((s) => typeof s.age_hours === "number" && s.metrics && typeof s.metrics === "object")
    .map((s) => ({ ...s, metrics: { ...emptyMetrics(), ...s.metrics }, missing: Array.isArray(s.missing) ? s.missing : [] }))
    .sort((a, b) => a.age_hours - b.age_hours);
}

// ---------------------------------------------------------------- comments

/** Merge new comments into the per-platform file, deduplicated by id. Returns how many were new. */
export function mergeComments(
  contentRoot: string, reelId: string, platform: InsightPlatform, incoming: StoredComment[],
): { added: number; total: number } {
  const path = commentsPathOf(contentRoot, reelId, platform);
  const existing = readJsonl<StoredComment>(path);
  const seen = new Set(existing.map((c) => c.id));
  let added = 0;
  for (const c of incoming) {
    if (!c.id || seen.has(c.id)) continue;
    seen.add(c.id);
    appendJsonl(path, { ...c, text: cleanForStorage(c.text), author: c.author ? cleanForStorage(c.author, 200) : null });
    added++;
  }
  return { added, total: existing.length + added };
}

export function readComments(contentRoot: string, reelId: string, platform: InsightPlatform): StoredComment[] {
  const seen = new Set<string>();
  return readJsonl<StoredComment>(commentsPathOf(contentRoot, reelId, platform)).filter((c) => {
    if (typeof c.id !== "string" || seen.has(c.id)) return false;
    seen.add(c.id);
    return typeof c.text === "string";
  });
}

// ---------------------------------------------------------------- feedback

export function normalizeFeedback(input: {
  rating: unknown; text?: unknown; tags?: unknown; source?: unknown; ts?: unknown;
}): FeedbackEntry {
  const rating = Number(input.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error("rating must be an integer from 1 to 5");
  const text = typeof input.text === "string" ? cleanForStorage(input.text, 4000).trim() : "";
  const rawTags = Array.isArray(input.tags)
    ? input.tags
    : typeof input.tags === "string" ? input.tags.split(",") : [];
  const tags = [...new Set(rawTags.map((t) => String(t).trim().toLowerCase()).filter((t) => /^[a-z0-9][a-z0-9_-]{0,39}$/.test(t)))];
  const source = input.source === "portal" ? "portal" : "cli";
  const ts = typeof input.ts === "string" && !Number.isNaN(Date.parse(input.ts)) ? input.ts : new Date().toISOString();
  return { ts, rating, text, tags, source };
}

export function addFeedback(contentRoot: string, reelId: string, entry: FeedbackEntry): string {
  assertReelId(reelId);
  if (!existsSync(reelDirOf(contentRoot, reelId))) throw new Error(`no reel directory for "${reelId}"`);
  const path = feedbackPathOf(contentRoot, reelId);
  appendJsonl(path, entry);
  return path;
}

export function readFeedback(contentRoot: string, reelId: string): FeedbackEntry[] {
  return readJsonl<FeedbackEntry>(feedbackPathOf(contentRoot, reelId))
    .filter((f) => typeof f.rating === "number");
}

// ---------------------------------------------------------------- learnings + runs

export function readLearnings(contentRoot: string): LearningsFile {
  const path = learningsJsonPath(contentRoot);
  if (!existsSync(path)) return emptyLearningsFile();
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LearningsFile>;
    const arr = <T>(v: T[] | undefined): T[] => (Array.isArray(v) ? v : []);
    return {
      ...emptyLearningsFile(), ...raw,
      learnings: arr(raw.learnings),
      noise: arr(raw.noise),
      next_tests: arr(raw.next_tests),
      comment_clusters: arr(raw.comment_clusters),
      topic_requests: arr(raw.topic_requests),
      confusions: arr(raw.confusions),
      posting_plan: raw.posting_plan && typeof raw.posting_plan === "object" && !Array.isArray(raw.posting_plan)
        ? raw.posting_plan : null,
    };
  } catch {
    throw new Error("learnings.json is not valid JSON");
  }
}

export function writeLearnings(
  contentRoot: string, file: LearningsFile, markdown: string,
  extra: { topicRequests?: string; postingPlan?: string } = {},
): void {
  atomicWrite(learningsJsonPath(contentRoot), JSON.stringify(file, null, 2) + "\n");
  atomicWrite(learningsMdPath(contentRoot), markdown);
  if (extra.topicRequests !== undefined) atomicWrite(topicRequestsMdPath(contentRoot), extra.topicRequests);
  if (extra.postingPlan !== undefined) atomicWrite(postingPlanMdPath(contentRoot), extra.postingPlan);
}

export interface RunEntry {
  ts: string;
  action: "collect" | "analyze";
  result: string;
  [key: string]: unknown;
}

export function appendRun(contentRoot: string, entry: RunEntry): void {
  appendJsonl(runsLogPath(contentRoot), entry);
}

export function readRuns(contentRoot: string): RunEntry[] {
  return readJsonl<RunEntry>(runsLogPath(contentRoot));
}
