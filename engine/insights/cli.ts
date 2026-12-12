// CLI: node --experimental-strip-types engine/insights/cli.ts <cmd> [options]
//
//   collect [<reel-id>|--all] [--due] [--dry-run]
//   due [--json]
//   report [--json] [--age <hours>] [--by <feature>]
//   features [<reel-id>|--backfill] [--force] [--json]
//   feedback add <reel-id> --rating 1-5 [--text "..."] [--tags a,b]
//   feedback list <reel-id> [--json]
//   analyze [--ingest <run|latest>]
//   learnings [--all] [--json] [--init]
//   auth youtube-analytics
//
// Roots follow the engine's conventions (--project-root, --plugin-root,
// --content-root, --config). Secrets are read from the environment or
// <project-root>/.env and never printed.
import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadEngineConfig } from "../pipeline/config.ts";
import { resolveRoots, type EngineRoots } from "../pipeline/paths.ts";
import { analyze } from "./analyze.ts";
import { collect, computeDue } from "./collect.ts";
import { loadInsightsConfig } from "./config.ts";
import { buildReport, formatReport } from "./report.ts";
import {
  backfillFeatures, buildFeatureReport, FEATURE_NAMES, FEATURES, formatFeatureReport, readFeatures, recordFeatures,
} from "./features.ts";
import { renderLearningsMarkdown, renderPostingPlanMarkdown, renderTopicRequestsMarkdown } from "./learnings.ts";
import {
  addFeedback, assertReelId, learningsMdPath, normalizeFeedback, postingPlanMdPath, topicRequestsMdPath, readFeedback, readLearnings, writeLearnings,
} from "./store.ts";
import { INSIGHTS_EXIT } from "./types.ts";
import { listReelIds } from "./store.ts";
import type { PostFeatures } from "./features.ts";

function listReelIdsWithFeatures(contentRoot: string): PostFeatures[] {
  return listReelIds(contentRoot).map((id) => readFeatures(contentRoot, id)).filter((f): f is PostFeatures => f !== null);
}
import { authYouTubeAnalytics } from "./youtube.ts";

interface Args { positionals: string[]; flags: Record<string, string | boolean> }

const VALUE_FLAGS = new Set([
  "project-root", "plugin-root", "content-root", "config", "agents-config", "pipeline-dir",
  "rating", "text", "tags", "age", "ingest", "by",
]);

export function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue; }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (VALUE_FLAGS.has(key) && next !== undefined) { flags[key] = next; i++; }
      else flags[key] = true;
    } else positionals.push(a);
  }
  return { positionals, flags };
}

function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function buildRoots(flags: Record<string, string | boolean>): EngineRoots {
  return resolveRoots({
    projectRoot: flagStr(flags, "project-root"),
    pluginRoot: flagStr(flags, "plugin-root"),
    contentRoot: flagStr(flags, "content-root"),
    agentsConfigPath: flagStr(flags, "agents-config"),
    pipelineDir: flagStr(flags, "pipeline-dir"),
  });
}

export const USAGE = `usage:
  cli.ts collect [<reel-id>|--all] [--due] [--dry-run]
  cli.ts due [--json]
  cli.ts report [--json] [--age <hours>] [--by <feature>]
  cli.ts features [<reel-id>|--backfill] [--force] [--json]
  cli.ts feedback add <reel-id> --rating 1-5 [--text "..."] [--tags a,b]
  cli.ts feedback list <reel-id> [--json]
  cli.ts analyze [--ingest <run-dir-name|latest>]
  cli.ts learnings [--all] [--json] [--init]
  cli.ts auth youtube-analytics
global options: --project-root <path> --content-root <path> --plugin-root <path> --config <path>`;

export interface CliDeps {
  log?: (line: string) => void;
  err?: (line: string) => void;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const log = deps.log ?? ((l: string) => console.log(l));
  const err = deps.err ?? ((l: string) => console.error(l));
  const now = deps.now ?? (() => new Date());
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];
  if (!cmd || cmd === "help" || flags.help === true) { log(USAGE); return INSIGHTS_EXIT.ok; }
  if (!["collect", "due", "report", "features", "feedback", "analyze", "learnings", "auth"].includes(cmd)) {
    err(USAGE);
    return INSIGHTS_EXIT.usage;
  }

  const roots = buildRoots(flags);
  const configPath = flagStr(flags, "config");
  let loaded;
  try {
    loaded = loadInsightsConfig(roots, { configPath });
  } catch (error) {
    err(error instanceof Error ? error.message : String(error));
    return INSIGHTS_EXIT.usage;
  }
  const cfg = loaded.insights;
  const contentRoot = roots.contentRoot;

  if (cmd === "collect") {
    const reelId = positionals[1];
    if (reelId && flags.all === true) { err("collect takes a reel id or --all, not both"); return INSIGHTS_EXIT.usage; }
    if (reelId) {
      try { assertReelId(reelId); } catch (e) { err((e as Error).message); return INSIGHTS_EXIT.usage; }
    }
    const outcomes = await collect({
      projectRoot: roots.projectRoot, contentRoot, config: cfg, instagramApiVersion: loaded.instagramApiVersion,
      instagramLogin: loaded.instagramLogin,
      reelId, dueOnly: flags.due === true, dryRun: flags["dry-run"] === true,
      now, env: deps.env, fetchImpl: deps.fetchImpl, log,
    });
    if (!outcomes.length) log(flags.due === true ? "nothing due" : "no published reels to collect");
    return outcomes.some((o) => o.result === "failed") ? INSIGHTS_EXIT.failed : INSIGHTS_EXIT.ok;
  }

  if (cmd === "due") {
    const due = computeDue(contentRoot, cfg, now());
    if (flags.json === true) { log(JSON.stringify(due, null, 2)); return INSIGHTS_EXIT.ok; }
    if (!due.length) { log("nothing due"); return INSIGHTS_EXIT.ok; }
    for (const d of due) {
      log(`${d.reelId} ${d.platform} due_age=${d.dueAgeHours}h age=${Math.round(d.ageHours)}h overdue=${Math.round(d.overdueHours)}h`);
    }
    return INSIGHTS_EXIT.ok;
  }

  if (cmd === "report") {
    const ageFlag = flagStr(flags, "age");
    const config = { ...cfg };
    if (ageFlag !== undefined) {
      const age = Number(ageFlag);
      if (!Number.isFinite(age) || age <= 0) { err("--age must be a positive number of hours"); return INSIGHTS_EXIT.usage; }
      config.report_age_hours = age;
    }
    const by = flags.by;
    if (by !== undefined) {
      if (by === true || !FEATURES[String(by)]) {
        err(`--by needs a feature: ${FEATURE_NAMES.map((n) => `${n} (${FEATURES[n].kind})`).join(", ")}`);
        return INSIGHTS_EXIT.usage;
      }
      const fr = buildFeatureReport(contentRoot, config, String(by), now());
      log(flags.json === true ? JSON.stringify(fr, null, 2) : formatFeatureReport(fr).trimEnd());
      return INSIGHTS_EXIT.ok;
    }
    const report = buildReport(contentRoot, config, now());
    log(flags.json === true ? JSON.stringify(report, null, 2) : formatReport(report).trimEnd());
    return INSIGHTS_EXIT.ok;
  }

  if (cmd === "features") {
    const reelId = positionals[1];
    const opts = { timezone: cfg.timezone, heuristics: cfg.features, now: now() };
    if (reelId && flags.backfill === true) { err("features takes a reel id or --backfill, not both"); return INSIGHTS_EXIT.usage; }
    if (reelId) {
      try { assertReelId(reelId); } catch (e) { err((e as Error).message); return INSIGHTS_EXIT.usage; }
      // A single reel is always recomputed from its current files.
      const f = recordFeatures(contentRoot, reelId, opts);
      if (!f) { err(`${reelId} has no published or scheduled target; no features written`); return INSIGHTS_EXIT.failed; }
      log(flags.json === true ? JSON.stringify(f, null, 2) : `wrote features for ${reelId}`);
      return INSIGHTS_EXIT.ok;
    }
    if (flags.backfill !== true) {
      // Read-only listing of what is stored.
      const all = listReelIdsWithFeatures(contentRoot);
      if (flags.json === true) { log(JSON.stringify(all, null, 2)); return INSIGHTS_EXIT.ok; }
      if (!all.length) { log("no features.json yet (run: insights features --backfill)"); return INSIGHTS_EXIT.ok; }
      for (const f of all) {
        const times = Object.entries(f.targets).map(([p, t]) => `${p} ${t!.time.weekday} ${String(t!.time.hour).padStart(2, "0")}h ${t!.time.time_bucket}`).join("; ");
        log(`${f.reel_id}: ${times} | caption ${f.caption?.first_line_style ?? "-"}/${f.caption?.ask_type ?? "-"} | #${f.hashtags.count} | ${f.duration_sec ?? "-"}s`);
      }
      return INSIGHTS_EXIT.ok;
    }
    const r = backfillFeatures(contentRoot, { ...opts, force: flags.force === true });
    if (flags.json === true) { log(JSON.stringify(r, null, 2)); return INSIGHTS_EXIT.ok; }
    for (const id of r.written) log(`wrote features for ${id}`);
    for (const s of r.skipped) if (s.reason !== "not published or scheduled") log(`skipped ${s.reel_id}: ${s.reason}`);
    log(`features: ${r.written.length} written, ${r.skipped.filter((s) => s.reason !== "not published or scheduled").length} kept, time zone ${cfg.timezone}`);
    return INSIGHTS_EXIT.ok;
  }

  if (cmd === "feedback") {
    const sub = positionals[1];
    const reelId = positionals[2];
    if (!reelId || (sub !== "add" && sub !== "list")) { err(USAGE); return INSIGHTS_EXIT.usage; }
    try { assertReelId(reelId); } catch (e) { err((e as Error).message); return INSIGHTS_EXIT.usage; }
    if (sub === "add") {
      try {
        const entry = normalizeFeedback({
          rating: flagStr(flags, "rating"), text: flagStr(flags, "text"), tags: flagStr(flags, "tags"),
          source: "cli", ts: now().toISOString(),
        });
        addFeedback(contentRoot, reelId, entry);
        log(`feedback recorded for ${reelId}: rating ${entry.rating}${entry.tags.length ? `, tags ${entry.tags.join(",")}` : ""}`);
        return INSIGHTS_EXIT.ok;
      } catch (e) {
        err((e as Error).message);
        return INSIGHTS_EXIT.usage;
      }
    }
    const entries = readFeedback(contentRoot, reelId);
    if (flags.json === true) { log(JSON.stringify(entries, null, 2)); return INSIGHTS_EXIT.ok; }
    if (!entries.length) { log(`no feedback for ${reelId}`); return INSIGHTS_EXIT.ok; }
    for (const f of entries) {
      log(`${f.ts}  ${f.rating}/5  [${f.tags.join(",")}]  (${f.source})  ${f.text}`);
    }
    return INSIGHTS_EXIT.ok;
  }

  if (cmd === "analyze") {
    let engine;
    try {
      engine = loadEngineConfig(roots, { configPath, env: deps.env });
    } catch (e) {
      err((e as Error).message);
      return INSIGHTS_EXIT.usage;
    }
    const ingestFlag = flags.ingest;
    return analyze({
      roots, config: cfg, engine, now, log,
      ingest: ingestFlag === undefined ? undefined : ingestFlag === true ? "latest" : String(ingestFlag),
    });
  }

  if (cmd === "learnings") {
    let file;
    try { file = readLearnings(contentRoot); } catch (e) { err((e as Error).message); return INSIGHTS_EXIT.failed; }
    if (flags.init === true) {
      // A pack that lists learnings.md in always_include needs the file to exist
      // (a missing always_include file is a blocking defect). Never overwrites.
      if (existsSync(learningsMdPath(contentRoot))) { log("learnings.md already exists; left unchanged"); return INSIGHTS_EXIT.ok; }
      writeLearnings(contentRoot, file, renderLearningsMarkdown(file), {
        ...(existsSync(topicRequestsMdPath(contentRoot)) ? {} : { topicRequests: renderTopicRequestsMarkdown(file) }),
        ...(existsSync(postingPlanMdPath(contentRoot)) ? {} : { postingPlan: renderPostingPlanMarkdown(file) }),
      });
      log("wrote an empty learnings.json, learnings.md, topic-requests.md and posting-plan.md");
      return INSIGHTS_EXIT.ok;
    }
    const list = flags.all === true ? file.learnings : file.learnings.filter((l) => l.status === "active");
    if (flags.json === true) { log(JSON.stringify({ ...file, learnings: list }, null, 2)); return INSIGHTS_EXIT.ok; }
    log(`learnings (${flags.all === true ? "all" : "active"}): ${list.length}; generated ${file.generated_at || "never"}; reels with data ${file.n_with_data}`);
    for (const l of list) {
      log(`- [${l.status}] ${l.kind.toUpperCase()} ${l.statement} (${l.id}; ${l.source}; ${l.confidence}; ${new Set(l.evidence.map((e) => e.reel_id)).size} reel(s))`);
    }
    return INSIGHTS_EXIT.ok;
  }

  // auth
  if (positionals[1] !== "youtube-analytics") { err(USAGE); return INSIGHTS_EXIT.usage; }
  try {
    const r = await authYouTubeAnalytics({ projectRoot: roots.projectRoot, env: deps.env, fetchImpl: deps.fetchImpl, log });
    log(`wrote ${r.written.join(", ")} to .env (values not shown)`);
    return INSIGHTS_EXIT.ok;
  } catch (e) {
    err(`youtube-analytics auth failed: ${(e as Error).message}`);
    return /YT_ANALYTICS_CLIENT_ID/.test((e as Error).message) ? INSIGHTS_EXIT.credentials : INSIGHTS_EXIT.failed;
  }
}

const isEntry = !!process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = INSIGHTS_EXIT.failed;
    },
  );
}
