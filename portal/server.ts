// Local read-only-plus-publish portal for reel-it.
//
// CLI:
//   node --experimental-strip-types portal/server.ts \
//     --project-root <dir> [--content-root <dir>] [--port 4377]
//
// The server binds loopback only. Reads are tokenless; every POST (approve,
// publish, update, replace, feedback, insights collect/analyze) needs the
// session token in `x-portal-token` or `?token=`.
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, chmodSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  applyBaseHeaders,
  HttpError,
  readJsonBody,
  sendFileRange,
  sendJson,
  sendText,
  tokenMatches,
} from "./lib/portal-http.ts";
import { isFile, isInside, isInsideReal } from "./lib/portal-fs.ts";
import { contentTypeForMedia } from "./lib/portal-media.ts";
import {
  APPROVE_TIMEOUT_MS,
  PUBLISH_TIMEOUT_MS,
  publisherStatus,
  runEngineCli,
  runPublisherCli,
  type PublisherOutcome,
} from "./lib/portal-publisher.ts";
import {
  appendPortalFeedback,
  FeedbackInputError,
  insightsCliPath,
  isFeatureName,
  readInsightsPage,
  readReelFeedback,
  readReelPerformance,
  readReelStats,
  validatePortalFeedback,
} from "./lib/portal-insights.ts";
import {
  contentTypeForReelFile,
  isValidReelId,
  listReelIds,
  readQuota,
  readReelDetail,
  readReelSummary,
  resolveReelMedia,
} from "./lib/portal-store.ts";
import { writeJsonFile, readJsonObject } from "./lib/portal-fs.ts";
import { readModelsPage } from "./lib/portal-models.ts";
import { readPlanPage } from "./lib/portal-plan.ts";
import { readTeamPage } from "./lib/portal-team.ts";
import type {
  Portal,
  PortalOptions,
  PortalRoots,
  ReelDetail,
  ReelSummary,
} from "./lib/portal-types.ts";

/** collect --due talks to the platforms; analyze may run an agent. */
const COLLECT_TIMEOUT_MS = 10 * 60_000;
const ANALYZE_TIMEOUT_MS = 30 * 60_000;

export type { Portal, PortalOptions };

type MediaKind = "render" | "cover" | "contact-sheet";

interface StaticEntry {
  file: string;
  contentType: string;
}

/** Only these four paths are served as static files; everything else is 404. */
const STATIC_ROUTES: Record<string, StaticEntry> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/app.js": { file: "app.js", contentType: "text/javascript; charset=utf-8" },
  "/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
};

interface PortalContext {
  roots: PortalRoots;
  token: string;
  publicDir: string;
}

/** Repo root: portal/server.ts -> repo root (two path levels above the file). */
function repoRootFromModule(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

function readOrCreateTokenFile(tokenFile: string): string {
  if (existsSync(tokenFile)) {
    // Enforce 0600 on existing token file too
    chmodSync(tokenFile, 0o600);
    const token = readFileSync(tokenFile, "utf8").trim();
    if (token) return token;
  }
  const token = randomBytes(24).toString("base64url");
  writeFileSync(tokenFile, token, { mode: 0o600 });
  return token;
}

export function createPortalServer(opts: PortalOptions): Portal {
  const repoRoot = repoRootFromModule();
  const projectRoot = resolve(opts.projectRoot);
  const contentRoot = resolve(opts.contentRoot ?? join(projectRoot, "content"));
  const port = opts.port ?? 4377;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`invalid port: ${String(opts.port)}`);
  }

  let token: string;
  if (opts.token) {
    token = opts.token;
  } else if (opts.tokenFile) {
    token = readOrCreateTokenFile(opts.tokenFile);
  } else {
    token = randomBytes(24).toString("base64url");
  }
  if (!token) throw new Error("portal token must not be empty");

  const roots: PortalRoots = { projectRoot, contentRoot, repoRoot };
  const ctx: PortalContext = { roots, token, publicDir: join(repoRoot, "portal", "public") };

  const server = createServer((req, res) => {
    applyBaseHeaders(res);
    void handleRequest(req, res, ctx).catch((error: unknown) => handleRequestError(error, res));
  });

  // The getter reports the actually bound port (useful when port 0 is passed
  // to an in-process test) and stays correct after listen().
  return {
    server,
    token,
    roots,
    get url(): string {
      const address = server.address();
      const boundPort =
        address !== null && typeof address === "object" ? address.port : port;
      return `http://127.0.0.1:${boundPort}/?token=${encodeURIComponent(token)}`;
    },
  };
}

async function handleRequest(req: IncomingMessage, res: ServerResponse, ctx: PortalContext): Promise<void> {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const method = req.method ?? "GET";

  if (method === "GET") {
    const staticEntry = STATIC_ROUTES[url.pathname];
    if (staticEntry) return serveStatic(res, ctx, staticEntry);

    const segments = pathSegments(url.pathname);
    if (segments[0] === "api") return handleApiGet(req, res, url, segments, ctx);
    return sendText(res, 404, "Not found\n");
  }

  if (method === "POST") {
    const segments = pathSegments(url.pathname);
    if (segments[0] === "api") {
      try {
        return await handleApiPost(req, res, url, segments, ctx);
      } catch (error) {
        console.error(`[PORTAL ERROR] ${req.method} ${req.url}:`, error);
        throw error;
      }
    }
    return sendText(res, 404, "Not found\n");
  }

  sendJson(res, 405, {
    ok: false,
    error: "method_not_allowed",
    message: `${method} is not supported by the portal`,
  });
}

/** Split + percent-decode a path once; reject malformed escapes and NUL bytes. */
function pathSegments(pathname: string): string[] {
  return pathname
    .split("/")
    .filter((part) => part.length > 0)
    .map((part) => {
      let decoded: string;
      try {
        decoded = decodeURIComponent(part);
      } catch {
        throw new HttpError(400, "bad_path", "Malformed URL encoding");
      }
      if (decoded.includes("\u0000")) throw new HttpError(400, "bad_path", "NUL bytes are not allowed in paths");
      return decoded;
    });
}

function unknownApi(): HttpError {
  return new HttpError(404, "not_found", "Unknown API route");
}

function requireReelId(raw: string | undefined): string {
  if (!raw || !isValidReelId(raw)) {
    throw new HttpError(400, "bad_reel_id", "Reel id must match [a-z0-9][a-z0-9-]*");
  }
  return raw;
}

/**
 * Resolve a reel directory and require that its real path stays inside
 * <contentRoot>/reels. This rejects a symlinked reel directory as well as a
 * missing one, so a client cannot use an id to reach another tree.
 */
function reelDirOrThrow(ctx: PortalContext, id: string): string {
  const reelsDir = join(ctx.roots.contentRoot, "reels");
  const reelDir = join(reelsDir, id);
  if (!isInsideReal(reelsDir, reelDir)) {
    throw new HttpError(404, "not_found", `Unknown reel "${id}"`);
  }
  return reelDir;
}

function isMediaKind(value: string | undefined): value is MediaKind {
  return value === "render" || value === "cover" || value === "contact-sheet";
}

async function handleApiGet(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  segments: string[],
  ctx: PortalContext,
): Promise<void> {
  if (segments.length === 2 && segments[1] === "health") {
    sendJson(res, 200, {
      ok: true,
      version: "1",
      publisher: publisherStatus(ctx.roots.repoRoot),
    });
    return;
  }

  if (segments.length === 2 && segments[1] === "reels") {
    sendReelList(res, ctx);
    return;
  }

  if (segments.length === 2 && segments[1] === "models") {
    sendJson(res, 200, readModelsPage(ctx.roots));
    return;
  }

  if (segments.length === 2 && segments[1] === "team") {
    sendJson(res, 200, readTeamPage(ctx.roots));
    return;
  }

  if (segments.length === 2 && segments[1] === "plan") {
    sendJson(res, 200, readPlanPage(ctx.roots));
    return;
  }

  if (segments.length === 2 && segments[1] === "insights") {
    const by = url.searchParams.get("by");
    if (by !== null && !isFeatureName(by)) {
      throw new HttpError(400, "bad_feature", `unknown feature "${by.slice(0, 40)}"`);
    }
    sendJson(res, 200, readInsightsPage(ctx.roots, new Date(), by ?? undefined));
    return;
  }

  if (segments[1] !== "reels") throw unknownApi();
  const id = requireReelId(segments[2]);

  if (segments.length === 3) {
    reelDirOrThrow(ctx, id);
    const detail = readReelDetail(
      ctx.roots,
      id,
      publisherStatus(ctx.roots.repoRoot),
      readQuota(ctx.roots.contentRoot),
    );
    if (!detail) throw new HttpError(404, "not_found", `Unknown reel "${id}"`);
    sendJson(res, 200, withInsights(ctx, id, detail));
    return;
  }

  if (segments.length === 4 && segments[3] === "file") {
    sendReelFile(res, ctx, id, url);
    return;
  }

  if (segments.length === 5 && segments[3] === "media" && isMediaKind(segments[4])) {
    reelDirOrThrow(ctx, id);
    const media = resolveReelMedia(ctx.roots, id, segments[4]);
    if (!media) throw new HttpError(404, "not_found", `No ${segments[4]} available for reel "${id}"`);
    sendFileRange(req, res, media, contentTypeForMedia(media.name));
    return;
  }

  throw unknownApi();
}

/** Add performance + feedback; an insights read problem never breaks the detail view. */
function withInsights(ctx: PortalContext, id: string, detail: ReelDetail): ReelDetail {
  try {
    return {
      ...detail,
      performance: readReelPerformance(ctx.roots, id),
      feedback: readReelFeedback(ctx.roots.contentRoot, id),
      insightsError: null,
    };
  } catch (error) {
    return {
      ...detail,
      performance: null,
      feedback: [],
      insightsError: error instanceof Error ? error.message : String(error),
    };
  }
}

function statsFor(ctx: PortalContext, id: string): ReelSummary["stats"] {
  try {
    return readReelStats(ctx.roots.contentRoot, id);
  } catch {
    return null;
  }
}

function sendReelList(res: ServerResponse, ctx: PortalContext): void {
  const reels: ReelSummary[] = [];
  for (const id of listReelIds(ctx.roots.contentRoot)) {
    const summary = readReelSummary(ctx.roots, id);
    if (summary) reels.push({ ...summary, stats: statsFor(ctx, id) });
  }

  const totals = {
    reels: reels.length,
    in_progress: 0,
    ready: 0,
    approved: 0,
    published: 0,
    failed: 0,
    dropped: 0,
  };
  // Totals count bucket membership: a reel lands in every bucket it carries
  // (a published reel is also approved), while totals.reels stays the number
  // of reels discovered. primaryBucket stays the single card grouping.
  for (const reel of reels) {
    for (const bucket of reel.buckets) {
      if (
        bucket === "in_progress" ||
        bucket === "ready" ||
        bucket === "approved" ||
        bucket === "published" ||
        bucket === "failed" ||
        bucket === "dropped"
      ) {
        totals[bucket] += 1;
      }
    }
  }

  sendJson(res, 200, {
    reels,
    totals,
    quota: readQuota(ctx.roots.contentRoot),
    publisher: publisherStatus(ctx.roots.repoRoot),
    generatedAt: new Date().toISOString(),
  });
}

/**
 * Validate a client-supplied reel-relative file path and return its absolute
 * path. Rejects escapes, any dotfile segment, and non-text extensions.
 */
function resolveReelFile(reelDir: string, rawRel: string): string {
  if (rawRel.includes("\u0000")) throw new HttpError(400, "bad_rel", "rel must not contain NUL bytes");
  const rel = rawRel.replace(/\\/g, "/");
  if (rel.length === 0) throw new HttpError(400, "bad_rel", "rel must not be empty");
  if (rel.startsWith("/")) throw new HttpError(403, "forbidden_path", "rel must be relative to the reel directory");

  const parts = rel.split("/").filter((part) => part.length > 0);
  if (parts.length === 0) throw new HttpError(400, "bad_rel", "rel must not be empty");
  if (parts.some((part) => part.startsWith(".") || part === "node_modules")) {
    throw new HttpError(403, "forbidden_path", "dot paths and dependency trees are not served");
  }

  const abs = resolve(reelDir, rel);
  if (!isInside(reelDir, abs)) {
    throw new HttpError(403, "forbidden_path", "rel escapes the reel directory");
  }

  const ext = extname(abs).toLowerCase();
  if (ext !== ".md" && ext !== ".txt" && ext !== ".json") {
    throw new HttpError(403, "forbidden_type", "only .md, .txt and .json reel files are served");
  }
  if (!isFile(abs)) throw new HttpError(404, "not_found", "File not found");
  // Canonical containment: a symlink inside the reel dir must not escape it.
  if (!isInsideReal(reelDir, abs)) {
    throw new HttpError(403, "forbidden_path", "rel resolves outside the reel directory");
  }
  return abs;
}

function sendReelFile(res: ServerResponse, ctx: PortalContext, id: string, url: URL): void {
  const reelDir = reelDirOrThrow(ctx, id);

  const rawRel = url.searchParams.get("rel");
  if (rawRel === null) throw new HttpError(400, "bad_rel", "Missing rel parameter");
  const abs = resolveReelFile(reelDir, rawRel);

  let body: Buffer;
  try {
    body = readFileSync(abs);
  } catch {
    throw new HttpError(404, "not_found", "File not found");
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", contentTypeForReelFile(abs));
  res.setHeader("Content-Length", body.length);
  res.end(body);
}

async function handleApiPost(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  segments: string[],
  ctx: PortalContext,
): Promise<void> {
  // Authenticate before route or body validation: every POST is gated, even
  // one that would otherwise be a 404/400.
  enforceToken(req, url, ctx.token);

  if (segments.length === 3 && segments[1] === "insights") {
    const action = segments[2];
    if (action !== "collect" && action !== "analyze") throw unknownApi();
    const body = await readJsonBody(req);
    return handleInsightsRun(res, ctx, action, body);
  }

  if (segments.length !== 4 || segments[1] !== "reels") throw unknownApi();
  const action = segments[3];
  if (
    action !== "approve" && action !== "publish" && action !== "update" &&
    action !== "replace" && action !== "feedback" && action !== "reject" &&
    action !== "request-changes"
  ) {
    throw unknownApi();
  }
  const id = requireReelId(segments[2]);

  const body = await readJsonBody(req);
  reelDirOrThrow(ctx, id);

  if (action === "feedback") return handleFeedback(res, ctx, id, body);
  if (action === "approve") return handleApprove(res, ctx, id, body);
  if (action === "reject") return handleReject(res, ctx, id, body);
  if (action === "request-changes") return handleRequestChanges(res, ctx, id, body);
  if (action === "update") return handleUpdate(res, ctx, id, body);
  if (action === "replace") return handleReplace(res, ctx, id, body);
  return handlePublish(res, ctx, id, body);
}

function enforceToken(req: IncomingMessage, url: URL, token: string): void {
  const header = req.headers["x-portal-token"];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const provided =
    typeof fromHeader === "string" && fromHeader.length > 0
      ? fromHeader
      : url.searchParams.get("token");

  if (!provided) {
    // Drain the unread body so the connection is not reset mid-request.
    req.resume();
    throw new HttpError(401, "unauthorized", "Portal token required");
  }
  if (!tokenMatches(provided, token)) {
    req.resume();
    throw new HttpError(403, "forbidden", "Invalid portal token");
  }
}

function publisherOptions(ctx: PortalContext) {
  return {
    repoRoot: ctx.roots.repoRoot,
    projectRoot: ctx.roots.projectRoot,
    contentRoot: ctx.roots.contentRoot,
  };
}

function sendPublisherUnavailable(res: ServerResponse): void {
  sendJson(res, 503, {
    ok: false,
    error: "publisher_unavailable",
    message: "engine/publish/cli.ts is not installed yet",
  });
}

function sendPublisherOutcome(res: ServerResponse, outcome: PublisherOutcome): void {
  if (outcome.kind === "spawn-error") {
    throw new HttpError(500, "publisher_spawn_failed", outcome.message);
  }
  const { result } = outcome;
  sendJson(res, 200, {
    ok: result.code === 0,
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
  });
}

async function handleApprove(
  res: ServerResponse,
  ctx: PortalContext,
  id: string,
  body: Record<string, unknown>,
): Promise<void> {
  const rawNote = body.note;
  let note: string | undefined;
  if (rawNote !== undefined && rawNote !== null) {
    if (typeof rawNote !== "string") throw new HttpError(400, "bad_note", "note must be a string");
    if (rawNote.length > 500) throw new HttpError(400, "bad_note", "note must be 500 characters or fewer");
    note = rawNote;
  }

  if (!publisherStatus(ctx.roots.repoRoot).available) return sendPublisherUnavailable(res);

  const args = ["approve", id];
  if (note !== undefined) args.push("--note", note);
  const outcome = await runPublisherCli(publisherOptions(ctx), args, APPROVE_TIMEOUT_MS);
  sendPublisherOutcome(res, outcome);
}

async function handleReject(
  res: ServerResponse,
  ctx: PortalContext,
  id: string,
  body: Record<string, unknown>,
): Promise<void> {
  const rawReason = body.reason;
  let reason: string | undefined;
  if (rawReason !== undefined && rawReason !== null) {
    if (typeof rawReason !== "string") throw new HttpError(400, "bad_reason", "reason must be a string");
    if (rawReason.length > 500) throw new HttpError(400, "bad_reason", "reason must be 500 characters or fewer");
    reason = rawReason;
  }

  const publishPath = join(ctx.roots.contentRoot, "reels", id, "publish.json");
  const publishRaw = readJsonObject(publishPath);
  if (!publishRaw) throw new HttpError(404, "not_found", "No publish.json for this reel");

  const now = new Date().toISOString();
  const approval = publishRaw.approval ?? {};
  approval.state = "rejected";
  approval.approved = false;
  approval.reason = reason ?? null;
  approval.updated_at = now;
  approval.approved_at = null;
  approval.note = approval.note ?? null;
  publishRaw.approval = approval;

  writeJsonFile(publishPath, publishRaw);

  // Also append to feedback store for the learning loop
  if (reason) {
    appendPortalFeedback(ctx.roots.contentRoot, id, {
      rating: 1,
      text: `Rejected: ${reason}`,
      tags: ["rejected"],
      source: "portal",
    });
  }

  sendJson(res, 200, { ok: true, approval: { state: "rejected", reason, updated_at: now } });
}

async function handleRequestChanges(
  res: ServerResponse,
  ctx: PortalContext,
  id: string,
  body: Record<string, unknown>,
): Promise<void> {
  const rawNote = body.note;
  if (rawNote === undefined || rawNote === null || typeof rawNote !== "string" || rawNote.trim().length === 0) {
    throw new HttpError(400, "bad_note", "note is required for request-changes");
  }
  if (rawNote.length > 500) throw new HttpError(400, "bad_note", "note must be 500 characters or fewer");

  const publishPath = join(ctx.roots.contentRoot, "reels", id, "publish.json");
  const publishRaw = readJsonObject(publishPath);
  if (!publishRaw) throw new HttpError(404, "not_found", "No publish.json for this reel");

  const now = new Date().toISOString();
  const approval = publishRaw.approval ?? {};
  approval.state = "changes_requested";
  approval.approved = false;
  approval.note = rawNote.trim();
  approval.updated_at = now;
  approval.reason = null;
  approval.approved_at = null;
  publishRaw.approval = approval;

  writeJsonFile(publishPath, publishRaw);

  // Also append to feedback store for the learning loop
  appendPortalFeedback(ctx.roots.contentRoot, id, {
    rating: 2,
    text: `Changes requested: ${rawNote.trim()}`,
    tags: ["changes_requested"],
    source: "portal",
  });

  sendJson(res, 200, { ok: true, approval: { state: "changes_requested", note: rawNote.trim(), updated_at: now } });
}

const SCHEDULE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;

async function handlePublish(
  res: ServerResponse,
  ctx: PortalContext,
  id: string,
  body: Record<string, unknown>,
): Promise<void> {
  const target = body.target;
  if (target !== "instagram" && target !== "youtube" && target !== "all") {
    throw new HttpError(400, "bad_target", 'target must be "instagram", "youtube" or "all"');
  }
  const dryRun = body.dryRun;
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    throw new HttpError(400, "bad_dry_run", "dryRun must be a boolean");
  }
  // Optional schedule: an absolute ISO 8601 datetime with a zone. The CLI
  // enforces "in the future"; this only keeps malformed input off the argv.
  const at = body.at;
  if (at !== undefined && at !== null && (typeof at !== "string" || !SCHEDULE_RE.test(at) || Number.isNaN(Date.parse(at)))) {
    throw new HttpError(400, "bad_at", "at must be an ISO 8601 datetime with a time zone, e.g. 2026-12-20T18:30:00+05:30");
  }

  if (!publisherStatus(ctx.roots.repoRoot).available) return sendPublisherUnavailable(res);

  const args = ["publish", id, "--target", target];
  if (dryRun === true) args.push("--dry-run");
  if (typeof at === "string") args.push("--at", at);
  const outcome = await runPublisherCli(publisherOptions(ctx), args, PUBLISH_TIMEOUT_MS);
  sendPublisherOutcome(res, outcome);
}

function readDryRun(body: Record<string, unknown>): boolean {
  const dryRun = body.dryRun;
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    throw new HttpError(400, "bad_dry_run", "dryRun must be a boolean");
  }
  return dryRun === true;
}

/** Refresh title, description and thumbnail of an already published YouTube video. */
async function handleUpdate(
  res: ServerResponse,
  ctx: PortalContext,
  id: string,
  body: Record<string, unknown>,
): Promise<void> {
  const target = body.target ?? "youtube";
  if (target !== "youtube") {
    throw new HttpError(400, "bad_target", 'update supports target "youtube" only');
  }
  const dryRun = readDryRun(body);
  if (!publisherStatus(ctx.roots.repoRoot).available) return sendPublisherUnavailable(res);

  const args = ["update", id, "--target", "youtube"];
  if (dryRun) args.push("--dry-run");
  const outcome = await runPublisherCli(publisherOptions(ctx), args, PUBLISH_TIMEOUT_MS);
  sendPublisherOutcome(res, outcome);
}

/** Upload the reel to YouTube again, then delete the previously published video. */
async function handleReplace(
  res: ServerResponse,
  ctx: PortalContext,
  id: string,
  body: Record<string, unknown>,
): Promise<void> {
  const target = body.target ?? "youtube";
  if (target !== "youtube") {
    throw new HttpError(400, "bad_target", 'replace supports target "youtube" only');
  }
  // A destructive action: the client must say so explicitly.
  if (body.confirm !== true) {
    throw new HttpError(400, "confirm_required", "replace deletes the previous video; send confirm: true");
  }
  const dryRun = readDryRun(body);
  if (!publisherStatus(ctx.roots.repoRoot).available) return sendPublisherUnavailable(res);

  const args = ["publish", id, "--target", "youtube", "--replace"];
  if (dryRun) args.push("--dry-run");
  const outcome = await runPublisherCli(publisherOptions(ctx), args, PUBLISH_TIMEOUT_MS);
  sendPublisherOutcome(res, outcome);
}

/**
 * Append one manual feedback line (source "portal") through the engine's
 * insights store writer. The insights CLI hard-codes source "cli", so the
 * portal calls the same writer in-process instead of spawning it.
 */
function handleFeedback(
  res: ServerResponse,
  ctx: PortalContext,
  id: string,
  body: Record<string, unknown>,
): void {
  let entry;
  try {
    entry = validatePortalFeedback(body);
  } catch (error) {
    if (error instanceof FeedbackInputError) throw new HttpError(400, error.code, error.message);
    throw new HttpError(400, "bad_feedback", error instanceof Error ? error.message : String(error));
  }
  appendPortalFeedback(ctx.roots.contentRoot, id, entry);
  sendJson(res, 200, { ok: true, entry, feedback: readReelFeedback(ctx.roots.contentRoot, id) });
}

/** Run `insights collect --due` or `insights analyze` through the CLI (argv, no shell). */
async function handleInsightsRun(
  res: ServerResponse,
  ctx: PortalContext,
  action: "collect" | "analyze",
  body: Record<string, unknown>,
): Promise<void> {
  if (body.confirm !== true) {
    throw new HttpError(400, "confirm_required", `${action} needs confirm: true`);
  }
  const cliPath = insightsCliPath(ctx.roots.repoRoot);
  if (!isFile(cliPath)) {
    sendJson(res, 503, { ok: false, error: "insights_unavailable", message: "engine/insights/cli.ts is not installed" });
    return;
  }
  const args = action === "collect" ? ["collect", "--due"] : ["analyze"];
  const timeout = action === "collect" ? COLLECT_TIMEOUT_MS : ANALYZE_TIMEOUT_MS;
  const outcome = await runEngineCli(cliPath, publisherOptions(ctx), args, timeout);
  if (outcome.kind === "spawn-error") {
    throw new HttpError(500, "insights_spawn_failed", outcome.message);
  }
  const { result } = outcome;
  // The manual launcher stops after writing prompt.md and says where the
  // analysis is expected; prompt.md sits next to it.
  const manual = /after your agent writes (.+)[\\/]analysis\.json/.exec(result.stdout);
  sendJson(res, 200, {
    ok: result.code === 0,
    code: result.code,
    stdout: result.stdout,
    stderr: result.stderr,
    promptPath: manual ? join(manual[1], "prompt.md") : null,
  });
}

function serveStatic(res: ServerResponse, ctx: PortalContext, entry: StaticEntry): void {
  const abs = join(ctx.publicDir, entry.file);
  // Only real files inside portal/public are served; a symlink cannot escape.
  if (!isInsideReal(ctx.publicDir, abs)) {
    sendText(res, 404, "Not found\n");
    return;
  }
  let body: Buffer;
  try {
    body = readFileSync(abs);
  } catch {
    // The frontend is built by a separate task; it may not exist yet.
    sendText(res, 503, "Portal frontend is not available yet.\n");
    return;
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", entry.contentType);
  res.setHeader("Content-Length", body.length);
  res.end(body);
}

function handleRequestError(error: unknown, res: ServerResponse): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  if (error instanceof HttpError) {
    sendJson(res, error.status, { ok: false, error: error.code, message: error.message });
    return;
  }
  sendJson(res, 500, { ok: false, error: "internal_error", message: "Unexpected portal error" });
}

// --- CLI ---

const USAGE =
  "usage: node --experimental-strip-types portal/server.ts --project-root <dir> " +
  "[--content-root <dir>] [--port 4377] [--token-file <path>]";

interface CliArgs {
  projectRoot: string;
  contentRoot?: string;
  port: number;
  tokenFile?: string;
}

function parseCliArgs(argv: string[]): CliArgs {
  let projectRoot = process.cwd();
  let contentRoot: string | undefined;
  let port = 4377;
  let tokenFile: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new Error(`missing value for ${arg}`);
      i += 1;
      return next;
    };

    if (arg === "--project-root") projectRoot = value();
    else if (arg === "--content-root") contentRoot = value();
    else if (arg === "--port") {
      const parsed = Number(value());
      if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error("--port must be an integer between 0 and 65535");
      }
      port = parsed;
    } else if (arg === "--token-file") {
      tokenFile = value();
    } else if (arg === "--help" || arg === "-h") {
      console.log(USAGE);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  return { projectRoot, contentRoot, port, tokenFile };
}

async function main(): Promise<void> {
  let args: CliArgs;
  try {
    args = parseCliArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`reel-it portal: ${error instanceof Error ? error.message : String(error)}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const portal = createPortalServer(args);
  portal.server.on("error", (error: Error) => {
    console.error(`reel-it portal: cannot listen: ${error.message}`);
    process.exitCode = 1;
  });

  // Loopback only. There is deliberately no host flag: the token-guarded
  // approve/publish endpoints must never be reachable from another machine.
  portal.server.listen(args.port, "127.0.0.1", () => {
    const address = portal.server.address();
    const boundPort = typeof address === "object" && address !== null ? address.port : args.port;
    console.log(`reel-it portal: http://127.0.0.1:${boundPort}/?token=${encodeURIComponent(portal.token)}`);
    console.log("The token is required for approve/publish (send x-portal-token or ?token=).");
  });
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (isDirectInvocation()) {
  void main();
}
