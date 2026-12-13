// Reel discovery and view building.
//
// A reel is an immediate subdirectory of <contentRoot>/reels/. Everything in
// it is read tolerantly: a bad script.json or a half-written publish.json must
// degrade to null/defaults, never to a 500. Channel-agnostic by construction:
// the store only knows stage ids and file conventions, never a channel name.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  asInt,
  asNonEmptyString,
  asRecord,
  asString,
  isDir,
  isFile,
  listFiles,
  readJsonObject,
  readTextFile,
} from "./portal-fs.ts";
import {
  resolveContactSheet,
  resolveCover,
  resolveRender,
  type MediaContext,
  type ResolvedMedia,
  type StageArtifacts,
} from "./portal-media.ts";
import { readMissingRequired, readReleaseState } from "./portal-release.ts";
import { readStagePersonas } from "./portal-personas.ts";
import type {
  Approval,
  FileRef,
  MediaRef,
  PipelineSummary,
  PublishRecord,
  PublishStatus,
  PublishTarget,
  PublishTargets,
  Quota,
  ReelDetail,
  ReelSummary,
  ScriptScene,
  ScriptView,
  StagePersona,
  StageView,
} from "./portal-types.ts";

export interface StoreRoots {
  projectRoot: string;
  contentRoot: string;
  repoRoot: string;
}

export interface LedgerStat {
  wallSec: number;
  attempts: number;
}

const REEL_ID_RE = /^[a-z0-9][a-z0-9-]*$/;

const PUBLISH_STATUSES: readonly string[] = [
  "not_published",
  "queued",
  "uploading",
  "processing",
  "published",
  "scheduled",
  "failed",
];

const ACTIVE_STAGE_STATUSES = new Set(["running", "failed", "waiting", "waiting-quota"]);
const DONE_STAGE_STATUSES = new Set(["passed", "skipped"]);
const IN_PROGRESS_OVERALL = new Set(["running", "waiting", "waiting-quota", "unknown"]);

/** Bucket precedence for the single bucket a card is grouped under. */
const BUCKET_PRECEDENCE = ["dropped", "published", "failed", "approved", "ready", "in_progress"];

/**
 * Review outputs whose filenames do not follow the `<stage>.<ext>` convention.
 * Values are basenames; each is looked up under reviews/ first, then the reel
 * root (some stages write their review beside the reel).
 */
const KNOWN_STAGE_REVIEWS: Record<string, string[]> = {
  S2b: ["deeper-fact.json"],
  S4a: ["story-writer.json"],
  S4b: ["comprehension-check.json"],
  S5: [
    "review-listener.json",
    "review-fact-compliance.json",
    "review-engagement.json",
    "review-continuity.json",
  ],
  S6: ["scene-director.json"],
  S7: ["prop-artist.json"],
  S8: ["voice-director.json"],
  S9: ["voice-producer.json"],
  S10: ["sound-designer.json"],
  S11: ["renderer.json"],
  S12: ["reel-review.json"],
  S12a: ["cover-designer.json", "cover-review.json"],
  S12c: ["caption-writer.json"],
};

export function isValidReelId(id: string): boolean {
  return REEL_ID_RE.test(id);
}

interface PipelineParts {
  order: string[];
  stages: Record<string, Record<string, unknown>>;
}

function pipelineParts(pipeline: Record<string, unknown> | null): PipelineParts {
  const rawStages = asRecord(pipeline?.stages) ?? {};
  const stages: Record<string, Record<string, unknown>> = {};
  for (const [id, value] of Object.entries(rawStages)) {
    const record = asRecord(value);
    if (record) stages[id] = record;
  }
  const rawOrder = pipeline?.stageOrder;
  const order = Array.isArray(rawOrder)
    ? rawOrder.filter((value): value is string => typeof value === "string")
    : Object.keys(stages);
  // Keep any stage that exists but is missing from stageOrder; a truncated or
  // hand-edited pipeline.json must not hide work that is on disk.
  for (const id of Object.keys(stages)) if (!order.includes(id)) order.push(id);
  return { order, stages };
}

function stageArtifacts(stage: Record<string, unknown> | undefined): string[] {
  const artifacts = stage?.artifacts;
  return Array.isArray(artifacts) ? artifacts.filter((value): value is string => typeof value === "string") : [];
}

/** Stage artifacts in render-resolution order: S11 first, then graph order. */
function orderedArtifacts(parts: PipelineParts): StageArtifacts[] {
  const ids = [...parts.order];
  const s11 = ids.indexOf("S11");
  if (s11 > 0) {
    ids.splice(s11, 1);
    ids.unshift("S11");
  }
  return ids.map((id) => ({ id, artifacts: stageArtifacts(parts.stages[id]) }));
}

function mediaContext(roots: StoreRoots, reelId: string): MediaContext {
  return {
    projectRoot: roots.projectRoot,
    contentRoot: roots.contentRoot,
    repoRoot: roots.repoRoot,
    reelId,
    reelDir: join(roots.contentRoot, "reels", reelId),
  };
}

export function listReelIds(contentRoot: string): string[] {
  try {
    return readdirSync(join(contentRoot, "reels"), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && isValidReelId(entry.name))
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

function titlesFor(id: string, meta: Record<string, unknown> | null): { primary: string; secondary: string[] } {
  const series = asRecord(meta?.series);
  const candidates = [
    meta?.title,
    meta?.title_en,
    meta?.title_ta,
    series?.title,
    series?.title_en,
    series?.title_ta,
  ];
  const distinct: string[] = [];
  for (const candidate of candidates) {
    const title = asNonEmptyString(candidate);
    if (title && !distinct.includes(title)) distinct.push(title);
  }
  const primary = distinct.shift() ?? id;
  return { primary, secondary: distinct };
}

function normalizeTarget(raw: unknown): PublishTarget | null {
  const record = asRecord(raw);
  if (!record) return null;
  const status = asString(record.status);
  return {
    status: status !== null && PUBLISH_STATUSES.includes(status) ? (status as PublishStatus) : "not_published",
    remote_id: asString(record.remote_id),
    url: asString(record.url),
    published_at: asString(record.published_at),
    error: asString(record.error),
    attempts: Math.max(0, asInt(record.attempts, 0)),
    dry_run: record.dry_run === true,
    scheduled_for: asString(record.scheduled_for),
  };
}

function normalizePublish(reelId: string, raw: Record<string, unknown>): PublishRecord {
  const approval = asRecord(raw.approval);
  const targets = asRecord(raw.targets);
  const state = asString(approval?.state);
  const oldApproved = approval?.approved === true;
  const isApproved = state === "approved" || oldApproved;
  const derivedState = (["approved", "rejected", "changes_requested"].includes(state ?? "") ? state : (oldApproved ? "approved" : null)) as ApprovalState;
  return {
    reel_id: asString(raw.reel_id) ?? reelId,
    approval: {
      state: derivedState,
      approved: isApproved,
      approved_at: isApproved ? asString(approval?.approved_at) : null,
      note: asString(approval?.note),
      reason: asString(approval?.reason),
      updated_at: asString(approval?.updated_at),
    },
    targets: {
      instagram: normalizeTarget(targets?.instagram),
      youtube: normalizeTarget(targets?.youtube),
    },
  };
}

const DEFAULT_APPROVAL: Approval = { state: null, approved: false, approved_at: null, note: null, reason: null, updated_at: null };
const DEFAULT_TARGETS: PublishTargets = { instagram: null, youtube: null };

function bucketsFor(overall: string, publish: PublishRecord | null, hasPipeline: boolean): string[] {
  if (overall === "dropped") return ["dropped"];
  const statuses = [publish?.targets.instagram?.status ?? null, publish?.targets.youtube?.status ?? null];
  const published = statuses.includes("published");
  const buckets: string[] = [];
  if (published) buckets.push("published");
  if (overall === "failed" || statuses.includes("failed")) buckets.push("failed");
  if (publish?.approval.approved === true) buckets.push("approved");
  if (overall === "passed" && publish?.approval.approved !== true && !published) buckets.push("ready");
  if (IN_PROGRESS_OVERALL.has(overall) || !hasPipeline) buckets.push("in_progress");
  return buckets;
}

function pickPrimaryBucket(buckets: string[]): string {
  for (const bucket of BUCKET_PRECEDENCE) if (buckets.includes(bucket)) return bucket;
  return buckets[0] ?? "in_progress";
}

function currentStageFor(
  order: string[],
  stages: Record<string, Record<string, unknown>>,
): { id: string; status: string } | null {
  for (const id of order) {
    const status = asString(stages[id]?.status);
    if (status && ACTIVE_STAGE_STATUSES.has(status)) return { id, status };
  }
  for (const id of order) {
    const status = asString(stages[id]?.status) ?? "pending";
    if (status !== "passed" && status !== "skipped") return { id, status };
  }
  return null;
}

export function readReelSummary(roots: StoreRoots, id: string): ReelSummary | null {
  const reelDir = join(roots.contentRoot, "reels", id);
  if (!isDir(reelDir)) return null;

  const pipeline = readJsonObject(join(reelDir, "pipeline.json"));
  const script = readJsonObject(join(reelDir, "script.json"));
  const publishRaw = readJsonObject(join(reelDir, "publish.json"));
  const publish = publishRaw ? normalizePublish(id, publishRaw) : null;
  const parts = pipelineParts(pipeline);
  const overall = asString(pipeline?.overall) ?? "unknown";
  const buckets = bucketsFor(overall, publish, pipeline !== null);
  const done = parts.order.filter((stageId) => DONE_STAGE_STATUSES.has(asString(parts.stages[stageId]?.status) ?? "")).length;
  const current = currentStageFor(parts.order, parts.stages);
  const currentPersona = current
    ? readStagePersonas(roots).find((persona) => persona.id === current.id)
    : undefined;

  return {
    id,
    titles: titlesFor(id, asRecord(script?.meta)),
    overall,
    currentStage: current
      ? { ...current, persona: currentPersona?.persona, icon: currentPersona?.icon }
      : null,
    updatedAt: asString(pipeline?.updatedAt),
    approval: publish?.approval ?? DEFAULT_APPROVAL,
    publish: publish?.targets ?? DEFAULT_TARGETS,
    buckets,
    primaryBucket: pickPrimaryBucket(buckets),
    render: resolveRender(mediaContext(roots, id), orderedArtifacts(parts)) !== null,
    stageProgress: { done, total: parts.order.length },
    hasPublishRecord: publish !== null,
    missing: readMissingRequired(roots, id),
  };
}

function wallSeconds(startedAt: string | null, finishedAt: string | null): number {
  if (!startedAt || !finishedAt) return 0;
  const started = Date.parse(startedAt);
  const finished = Date.parse(finishedAt);
  if (!Number.isFinite(started) || !Number.isFinite(finished)) return 0;
  return Math.max(0, Math.round(((finished - started) / 1000) * 1000) / 1000);
}

function ledgerKey(reelId: string, stageId: string): string {
  return `${reelId}\u0000${stageId}`;
}

/** Per (reel, stage) ledger totals from <contentRoot>/ledger/runs.jsonl. */
export function readLedgerStats(contentRoot: string): Map<string, LedgerStat> {
  const stats = new Map<string, LedgerStat>();
  const file = join(contentRoot, "ledger", "runs.jsonl");
  if (!isFile(file)) return stats;

  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return stats;
  }

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // a truncated append is not a portal failure
    }
    const record = asRecord(parsed);
    if (!record) continue;
    const reel = asString(record.reel);
    const stage = asString(record.stage);
    if (!reel || !stage) continue;
    const wall =
      typeof record.wall_sec === "number" && Number.isFinite(record.wall_sec) ? Math.max(0, record.wall_sec) : 0;
    const key = ledgerKey(reel, stage);
    const current = stats.get(key) ?? { wallSec: 0, attempts: 0 };
    current.wallSec += wall;
    current.attempts += 1;
    stats.set(key, current);
  }
  return stats;
}

function refsSorted(refs: Map<string, FileRef>): FileRef[] {
  return [...refs.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

function promptRefsFor(stageId: string, promptNames: string[]): FileRef[] {
  return promptNames
    .filter((name) => name.startsWith(`${stageId}-`) || name.startsWith(`${stageId}.`))
    .map((name) => ({ name, rel: `prompts/${name}`, kind: "prompt" as const }));
}

/**
 * Review refs for one stage: the `<stage>.*` / `<stage>-*` convention, the
 * stage's recorded reviewPath basename, and the known agent outputs above.
 * Only files that exist are returned, so the UI never links a dead file.
 */
function reviewRefsFor(
  reelDir: string,
  stageId: string,
  stage: Record<string, unknown> | undefined,
  reviewNames: string[],
): FileRef[] {
  const refs = new Map<string, FileRef>();
  const addExisting = (rel: string) => {
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!clean || clean.startsWith("/")) return;
    if (!isFile(join(reelDir, clean))) return;
    if (!refs.has(clean)) refs.set(clean, { name: basename(clean), rel: clean, kind: "review" });
  };
  const conventional = (name: string): string => {
    if (isFile(join(reelDir, "reviews", name))) return `reviews/${name}`;
    if (isFile(join(reelDir, name))) return name;
    // Engine convention: reviews/ except the final reel review at the root.
    return name === "reel-review.json" ? name : `reviews/${name}`;
  };

  for (const name of reviewNames) {
    if (name.startsWith(`${stageId}.`) || name.startsWith(`${stageId}-`)) addExisting(`reviews/${name}`);
  }

  const reviewPath = asNonEmptyString(stage?.reviewPath);
  if (reviewPath) addExisting(conventional(basename(reviewPath)));

  for (const known of KNOWN_STAGE_REVIEWS[stageId] ?? []) {
    addExisting(conventional(known));
  }
  return refsSorted(refs);
}

/** Every review file in the reel directory, including root-level agent reviews. */
function allReviewRefs(
  reelDir: string,
  reviewNames: string[],
  parts: PipelineParts,
): FileRef[] {
  const refs = new Map<string, FileRef>();
  const add = (rel: string) => {
    const clean = rel.replace(/\\/g, "/").replace(/^\.\//, "");
    if (!clean || clean.startsWith("/")) return;
    if (!isFile(join(reelDir, clean))) return;
    refs.set(clean, { name: basename(clean), rel: clean, kind: "review" });
  };

  for (const name of reviewNames) add(`reviews/${name}`);
  for (const stage of Object.values(parts.stages)) {
    const reviewPath = asNonEmptyString(stage.reviewPath);
    if (!reviewPath) continue;
    if (reviewPath.startsWith("/")) {
      add(`reviews/${basename(reviewPath)}`);
      add(basename(reviewPath));
    } else {
      add(reviewPath);
    }
  }
  // Known root-level review outputs (e.g. a final reel review).
  for (const names of Object.values(KNOWN_STAGE_REVIEWS)) {
    for (const name of names) add(name);
  }
  return refsSorted(refs);
}

function buildStageView(
  reelId: string,
  stageId: string,
  stage: Record<string, unknown> | undefined,
  promptNames: string[],
  reviewNames: string[],
  reelDir: string,
  ledger: Map<string, LedgerStat>,
  persona: StagePersona | undefined,
): StageView {
  const startedAt = asString(stage?.startedAt);
  const finishedAt = asString(stage?.finishedAt);
  const stat = ledger.get(ledgerKey(reelId, stageId));
  return {
    id: stageId,
    status: asString(stage?.status) ?? "pending",
    round: asInt(stage?.round, 1),
    gateFixes: asInt(stage?.gateFixes, 0),
    model: asNonEmptyString(stage?.model),
    provider: asNonEmptyString(stage?.provider),
    verdict: asString(stage?.verdict),
    error: asString(stage?.error),
    startedAt,
    finishedAt,
    wallClockSec: wallSeconds(startedAt, finishedAt),
    ledgerWallClockSec:
      stat && stat.attempts > 0 ? Math.round(stat.wallSec * 1000) / 1000 : null,
    ledgerAttempts: stat?.attempts ?? 0,
    reused: stage?.reused === true,
    persona: persona?.persona,
    icon: persona?.icon,
    summary: persona?.summary,
    checks: persona?.checks,
    prompts: promptRefsFor(stageId, promptNames),
    reviews: reviewRefsFor(reelDir, stageId, stage, reviewNames),
    artifacts: stageArtifacts(stage),
  };
}

function conceptNameOf(conceptPath: string | null): string | null {
  if (!conceptPath) return null;
  const name = basename(conceptPath);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(0, dot) : name;
}

function firstString(...values: unknown[]): string | null {
  for (const value of values) if (typeof value === "string") return value;
  return null;
}

function scriptView(raw: Record<string, unknown> | null): ScriptView | null {
  if (!raw) return null;
  const meta = asRecord(raw.meta) ?? {};
  const scenesRaw = Array.isArray(raw.scenes) ? raw.scenes : [];
  const scenes: ScriptScene[] = scenesRaw.map((entry, index) => {
    const scene = asRecord(entry) ?? {};
    const visual = asRecord(scene.visual) ?? {};
    const props: string[] = [];
    const pushProp = (value: unknown) => {
      if (typeof value !== "string") return;
      const prop = value.trim();
      if (prop && !props.includes(prop)) props.push(prop);
    };
    pushProp(visual.prop);
    if (Array.isArray(visual.props)) for (const prop of visual.props) pushProp(prop);
    return {
      id: typeof scene.id === "string" ? scene.id : String(index + 1),
      speaker: typeof scene.speaker === "string" ? scene.speaker : "",
      beat: typeof scene.beat === "string" ? scene.beat : null,
      text: firstString(scene.text, scene.text_en, scene.text_ta) ?? "",
      background: typeof visual.background === "string" ? visual.background : "",
      layout: typeof visual.layout === "string" ? visual.layout : null,
      props,
    };
  });
  return { meta, scenes, post: asRecord(raw.post) };
}

function mediaRef(media: ResolvedMedia | null, url: string): MediaRef | null {
  return media ? { url, name: media.name, size: media.size } : null;
}

export function readReelDetail(
  roots: StoreRoots,
  id: string,
  publisher: { available: boolean; reason: string | null },
  quota: Quota | null,
): ReelDetail | null {
  const summary = readReelSummary(roots, id);
  if (!summary) return null;
  const reelDir = join(roots.contentRoot, "reels", id);

  const pipeline = readJsonObject(join(reelDir, "pipeline.json"));
  const scriptRaw = readJsonObject(join(reelDir, "script.json"));
  const parts = pipelineParts(pipeline);
  const ledger = readLedgerStats(roots.contentRoot);
  const promptNames = listFiles(join(reelDir, "prompts"));
  const reviewNames = listFiles(join(reelDir, "reviews"));
  const personas = new Map(readStagePersonas(roots).map((persona) => [persona.id, persona]));

  const stages = parts.order.map((stageId) =>
    buildStageView(id, stageId, parts.stages[stageId], promptNames, reviewNames, reelDir, ledger, personas.get(stageId)),
  );
  const prompts: FileRef[] = promptNames.map((name) => ({
    name,
    rel: `prompts/${name}`,
    kind: "prompt",
  }));
  const reviews = allReviewRefs(reelDir, reviewNames, parts);

  const ctx = mediaContext(roots, id);
  const render = resolveRender(ctx, orderedArtifacts(parts));
  const pipelineSummary: PipelineSummary = {
    overall: asString(pipeline?.overall) ?? "unknown",
    pack: asNonEmptyString(pipeline?.pack),
    conceptName: conceptNameOf(asNonEmptyString(pipeline?.conceptPath)),
    createdAt: asString(pipeline?.createdAt),
    updatedAt: asString(pipeline?.updatedAt),
    droppedReason: asString(pipeline?.droppedReason),
  };

  return {
    summary,
    pipeline: pipelineSummary,
    stages,
    prompts,
    reviews,
    script: scriptView(scriptRaw),
    story: readTextFile(join(reelDir, "story.md")),
    caption: readTextFile(join(reelDir, "caption.txt")),
    media: {
      render: mediaRef(render, `/api/reels/${id}/media/render`),
      cover: mediaRef(resolveCover(reelDir), `/api/reels/${id}/media/cover`),
      contactSheet: mediaRef(resolveContactSheet(reelDir), `/api/reels/${id}/media/contact-sheet`),
    },
    publisher,
    quota,
    release: readReleaseState(roots, {
      approved: summary.approval.approved,
      pipeline: asNonEmptyString(pipeline?.overall),
      render: render !== null,
      reelId: id,
      published: {
        instagram: summary.publish.instagram?.status === "published",
        // A scheduled YouTube upload already exists on the platform (private until publishAt).
        youtube: (summary.publish.youtube?.status === "published" || summary.publish.youtube?.status === "scheduled")
          && !!summary.publish.youtube.remote_id,
      },
    }),
  };
}

/** Resolve one media kind server-side; the client never supplies a path. */
export function resolveReelMedia(
  roots: StoreRoots,
  id: string,
  kind: "render" | "cover" | "contact-sheet",
): ResolvedMedia | null {
  const reelDir = join(roots.contentRoot, "reels", id);
  if (!isDir(reelDir)) return null;
  if (kind === "cover") return resolveCover(reelDir);
  if (kind === "contact-sheet") return resolveContactSheet(reelDir);
  const pipeline = readJsonObject(join(reelDir, "pipeline.json"));
  return resolveRender(mediaContext(roots, id), orderedArtifacts(pipelineParts(pipeline)));
}

export function readQuota(contentRoot: string): Quota | null {
  const raw = readJsonObject(join(contentRoot, ".state", "quota.json"));
  if (!raw) return null;
  const date = asString(raw.date);
  const used = typeof raw.used === "number" && Number.isFinite(raw.used) ? raw.used : null;
  const limit = typeof raw.limit === "number" && Number.isFinite(raw.limit) ? raw.limit : null;
  if (!date || used === null || limit === null) return null;
  return { date, used, limit, remaining: limit > 0 ? Math.max(0, limit - used) : null };
}

/** Content-Type for a reel file served by /file (validated before this call). */
export function contentTypeForReelFile(name: string): string {
  return name.toLowerCase().endsWith(".json")
    ? "application/json; charset=utf-8"
    : "text/plain; charset=utf-8";
}
