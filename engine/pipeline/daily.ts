// Daily showrunner: turn today's selected plan ideas into reels.
//
// It reuses the normal pipeline (`PipelineRunner.newReel` is the same path the
// `new` command uses), runs at most `cadence.max_parallel` reels, refuses to
// start a reel that would exceed the remaining voice-request budget, and never
// publishes unless `cadence.auto_publish` is true. The per-reel idea brief and
// why-now/sources are written into the reel and into early research prompts.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EngineConfig } from "./config.ts";
import { createLauncher, createResolver } from "./runtime.ts";
import { NullGrader, type Grader } from "./models.ts";
import { PipelineRunner } from "./runner.ts";
import { loadQuota } from "./quota.ts";
import { resolveConfiguredDir, resolveRoots, type EngineRoots } from "./paths.ts";
import { loadStageGraph, type StageDef } from "./stages.ts";
import { loadPublishConfig } from "../publish/config.ts";
import { PublishRunner } from "../publish/runner.ts";
import {
  dateStr, duePlanItems, scoutRunDateOf, slugify, updateManagedPlanItem,
  type LocatedPlanItem, type PlanItemRecord, type PlanSourceRecord,
} from "./plan-store.ts";
import { reelDirOf, type IdeaContext, type PipelineState } from "./state.ts";

export interface DailyDeps {
  roots: EngineRoots;
  config: EngineConfig;
  now?: Date;
  launcher?: ReturnType<typeof createLauncher>;
  resolver?: ReturnType<typeof createResolver>;
  grader?: Grader;
}

export interface DailyOptions {
  pack?: string;
  /** Production date (YYYY-MM-DD); defaults to today. */
  date?: string;
  maxParallel?: number;
  until?: string;
  dryRun?: boolean;
  quiet?: boolean;
}

export interface DailyReelResult {
  reel_id: string;
  plan_item_id: string;
  title: string;
  status: string;
  models: string[];
  failures: string[];
  refinement: string | null;
  carried_over: boolean;
  carried_reason: string | null;
  published: string[];
}

export interface DailyResult {
  ok: boolean;
  date: string;
  pack: string;
  picks: number;
  /** No plan item was selected for this date; the command reports it as a failure. */
  no_picks: boolean;
  reels: DailyReelResult[];
  /** Due picks beyond today's `reels_per_day` cap; untouched in the plan, due again next day. */
  deferred: Array<{ plan_item_id: string; title: string; target_date?: string; score?: number }>;
  carried: Array<{ plan_item_id: string; title: string; reason: string; tts_needed: number; tts_remaining: number | null }>;
  auto_publish: boolean;
  summary_path: string | null;
  json_path: string | null;
}

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function readJson(path: string): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { return null; }
}

function isDirectory(path: string): boolean {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function listDir(dir: string): string[] {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

/** Effective stage graph, applying the same engine-config pipelineDir precedence. */
function stageGraphFor(roots: EngineRoots, config: EngineConfig) {
  let effective = roots;
  if (config.pipelineDir) {
    effective = resolveRoots({
      ...roots,
      pipelineDir: resolveConfiguredDir(config.pipelineDir, roots.projectRoot, {
        projectRoot: roots.projectRoot, pluginRoot: roots.pluginRoot, contentRoot: roots.contentRoot,
      }),
    });
  }
  return loadStageGraph(effective.pipelineDir, { enableOptional: config.optionalStages });
}

/** Voice requests a reel would spend: every enabled stage that declares them. */
function ttsRequestsFor(stages: StageDef[], state?: PipelineState | null): number {
  if (!state) return stages.reduce((sum, stage) => sum + Math.max(0, stage.tts_requests ?? 0), 0);
  return stages.reduce((sum, stage) => {
    const current = state.stages[stage.id];
    if (current && ["passed", "skipped"].includes(current.status)) return sum;
    return sum + Math.max(0, stage.tts_requests ?? 0);
  }, 0);
}

function ideaContextFor(item: PlanItemRecord, config: EngineConfig): IdeaContext {
  return {
    plan_item_id: item.id,
    title: item.title,
    brief: item.brief || item.hook || item.title,
    why_now: item.why_now || "",
    sources: item.sources ?? [],
    category: item.category,
    score: item.score,
    refine_stages: config.cadence.research_stages,
  };
}

function sourceLine(source: PlanSourceRecord): string {
  const name = source.name?.trim() || source.url || "source";
  const tier = source.tier?.trim() ? ` [${source.tier}]` : "";
  return source.url && source.name ? `- ${name}${tier} - ${source.url}` : `- ${name}${tier}`;
}

/** The concept file every stage reads; the research stages also get it in their prompt. */
function ideaMarkdown(item: PlanItemRecord, idea: IdeaContext): string {
  return [
    `# ${item.title}`,
    "",
    item.hook ? `**Hook:** ${item.hook}` : "",
    "",
    "## Why now",
    "",
    item.why_now || "(no timing note)",
    "",
    "## Brief (expand and refine)",
    "",
    item.brief || item.hook || item.title,
    "",
    "This idea was selected by the nightly scout. Expand and sharpen it; you may reframe it, but keep the same story and do not shrink it to a generic topic.",
    "Keep the sources below and add stronger ones when the research finds them.",
    "",
    "## Sources",
    "",
    ...(item.sources?.length ? item.sources.map(sourceLine) : ["- (no sources recorded)"]),
    "",
    `Category: ${item.category ?? "(unset)"}`,
    `Scout score: ${item.score ?? "(unset)"}`,
    "",
  ].filter((line, index, all) => !(line === "" && all[index - 1] === "" && index > 0)).join("\n");
}

function reelIdFor(contentRoot: string, item: PlanItemRecord): string {
  const base = slugify(item.reel_id || item.id || item.title);
  const reelsDir = join(contentRoot, "reels");
  const pathFor = (id: string) => join(reelsDir, id, "pipeline.json");
  // A free base id is always used as-is. Only a real pipeline.json collision
  // with a different plan item forces a -2, -3... suffix.
  if (!existsSync(pathFor(base))) return base;
  const existing = readJson(pathFor(base));
  const existingIdea = existing?.idea && typeof existing.idea === "object" && !Array.isArray(existing.idea)
    ? existing.idea as Record<string, unknown> : null;
  const existingPlan = String(existingIdea?.plan_item_id ?? existing?.plan_item_id ?? "");
  // Reuse only a reel this plan item created, or one the item explicitly names.
  if (existingPlan === item.id || (item.reel_id && !existingPlan)) return base;
  let n = 2;
  while (existsSync(pathFor(`${base}-${n}`))) n++;
  return `${base}-${n}`;
}

function firstSectionLine(text: string | null, heading: RegExp): string {
  if (!text) return "";
  const match = heading.exec(text);
  if (!match) return "";
  const rest = text.slice(match.index + match[0].length);
  for (const line of rest.split(/\r?\n/)) {
    const clean = line.replace(/^[\s>*#\-–—\d.]+/, "").trim();
    if (clean) return clean;
  }
  return "";
}

function urlsIn(text: string | null): string[] {
  return text?.match(/https?:\/\/[^\s<>"')\]]+/g)?.map((url) => url.replace(/[.,;:!?]+$/, "")) ?? [];
}

function mergeSources(existing: PlanSourceRecord[] | undefined, extra: PlanSourceRecord[]): PlanSourceRecord[] {
  const out: PlanSourceRecord[] = [];
  const seen = new Set<string>();
  for (const source of [...(existing ?? []), ...extra]) {
    const key = source.url?.trim() || source.name?.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(source);
  }
  return out;
}

/**
 * Read back what the research/production stages actually made. The plan item
 * gets a short refinement note and any newly found sources.
 */
function refinementFromReel(reelDir: string, item: PlanItemRecord): { refinement: string; sources: PlanSourceRecord[] } {
  const script = readJson(join(reelDir, "script.json"));
  const meta = script?.meta && typeof script.meta === "object" && !Array.isArray(script.meta)
    ? script.meta as Record<string, unknown> : {};
  const story = readText(join(reelDir, "story.md"));
  const scriptMd = readText(join(reelDir, "script.md"));
  const scriptSources: PlanSourceRecord[] = [];
  const rawSources = meta.sources;
  if (Array.isArray(rawSources)) {
    for (const entry of rawSources) {
      if (typeof entry === "string" && /^https?:\/\//i.test(entry)) scriptSources.push({ name: entry, url: entry });
      else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
        const record = entry as Record<string, unknown>;
        const url = String(record.url ?? "").trim();
        const name = String(record.name ?? record.title ?? url).trim();
        if (name) scriptSources.push({ name, url: /^https?:\/\//i.test(url) ? url : undefined });
      }
    }
  }
  for (const url of [...urlsIn(story), ...urlsIn(scriptMd)]) scriptSources.push({ name: url, url });
  const learned = firstSectionLine(story, /^#{1,6}\s+what the viewer learns\s*$/im);
  const refinement = learned
    ? `Research/production expanded the idea: ${learned.slice(0, 240)}`
    : "Research/production ran; no refinement note was written.";
  return { refinement, sources: mergeSources(item.sources, scriptSources) };
}

function modelsUsed(state: PipelineState): string[] {
  const out: string[] = [];
  for (const id of state.stageOrder) {
    const stage = state.stages[id];
    if (!stage) continue;
    if (stage.model) out.push(`${id}=${stage.model}`);
    for (const [agent, model] of Object.entries(stage.reviewerModels ?? {})) {
      if (model) out.push(`${id}:${agent}=${model}`);
    }
  }
  return out;
}

function countPublishedToday(contentRoot: string, date: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const reelsDir = join(contentRoot, "reels");
  for (const id of listDir(reelsDir)) {
    const record = readJson(join(reelsDir, id, "publish.json"));
    const targets = record?.targets;
    if (!targets || typeof targets !== "object" || Array.isArray(targets)) continue;
    for (const [platform, target] of Object.entries(targets as Record<string, unknown>)) {
      if (!target || typeof target !== "object" || Array.isArray(target)) continue;
      const entry = target as Record<string, unknown>;
      if (entry.status !== "published") continue;
      if (!String(entry.published_at ?? "").startsWith(date)) continue;
      counts[platform] = (counts[platform] ?? 0) + 1;
    }
  }
  return counts;
}

function publishNotice(statuses: Array<{ platform: string; code: number; note: string }>): string {
  return statuses.map((entry) => `${entry.platform}: ${entry.code === 0 ? "ok" : "failed"} (${entry.note})`).join("; ");
}

function makeRunner(deps: DailyDeps, graphTap?: (runner: PipelineRunner) => void): PipelineRunner {
  const runner = new PipelineRunner({
    roots: deps.roots,
    pipelineDir: deps.config.pipelineDir || undefined,
    config: deps.config,
    launcher: deps.launcher ?? createLauncher(deps.config),
    resolver: deps.resolver ?? createResolver(deps.config),
    grader: deps.grader ?? new NullGrader(),
  });
  graphTap?.(runner);
  return runner;
}

async function runWithLimit<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Produce today's selected ideas. One reel per plan item, bounded parallelism,
 * quota-aware scheduling, and a human-readable daily summary. At most
 * `cadence.reels_per_day` reels are scheduled: carried-over reels from
 * earlier days count first, then the highest-score due picks (ties: newest
 * scout run first). Due picks beyond the cap stay in the plan, untouched,
 * and are due again the next day.
 */
export async function runDaily(deps: DailyDeps, opts: DailyOptions = {}): Promise<DailyResult> {
  const now = deps.now ?? new Date();
  const date = opts.date ?? dateStr(now);
  const pack = (opts.pack ?? deps.config.cadence.pack ?? "").trim();
  if (!pack) throw new Error("daily needs a pack: pass --pack or set cadence.pack in the engine config");
  const maxParallel = Math.max(1, opts.maxParallel ?? deps.config.cadence.max_parallel);
  const graph = stageGraphFor(deps.roots, deps.config);
  const ttsDailyLimit = deps.config.ttsDailyLimit;
  const quota = loadQuota(deps.roots.contentRoot, ttsDailyLimit);
  let ttsRemaining = ttsDailyLimit > 0 ? Math.max(0, ttsDailyLimit - quota.used) : Number.POSITIVE_INFINITY;

  // Due pool: today's picks plus selected leftovers from earlier days.
  // Annotate each with its reel (if one already exists) so carried-over
  // reels can count first; a reel that already passed is done, not due.
  const annotated = duePlanItems(deps.roots.contentRoot, date).map((located) => {
    const item = located.item;
    const reelId = reelIdFor(deps.roots.contentRoot, item);
    const existingPath = join(reelDirOf(deps.roots.contentRoot, reelId), "pipeline.json");
    let state: PipelineState | null = null;
    if (existsSync(existingPath)) {
      try { state = makeRunner(deps).load(reelId); } catch { state = null; }
    }
    let scoutMtime = 0;
    try { scoutMtime = statSync(located.file).mtimeMs; } catch { /* unknown file age sorts last */ }
    return {
      located, item, reelId, state,
      carriedReel: !!state && state.overall !== "passed",
      scoutRun: scoutRunDateOf(located.file),
      scoutMtime,
    };
  }).filter((entry) => entry.state?.overall !== "passed");

  const byScoreThenScout = (
    a: (typeof annotated)[number], b: (typeof annotated)[number],
  ): number => (b.item.score ?? 0) - (a.item.score ?? 0)
    || b.scoutRun.localeCompare(a.scoutRun)
    || b.scoutMtime - a.scoutMtime
    || a.item.title.localeCompare(b.item.title);
  // Carried-over reels (already created on an earlier day, still unfinished)
  // count first — oldest first — then the remaining slots go to the
  // highest-score due picks, ties to the newest scout run.
  const carriedReels = annotated.filter((e) => e.carriedReel).sort((a, b) =>
    (a.item.target_date ?? "").localeCompare(b.item.target_date ?? "") || byScoreThenScout(a, b));
  const freshPicks = annotated.filter((e) => !e.carriedReel).sort(byScoreThenScout);
  const pool = [...carriedReels, ...freshPicks];

  // At most `reels_per_day` reels are scheduled today, however many scout
  // runs wrote picks for this date. Leftover due picks stay untouched in
  // the plan and remain due (target_date in the past) for the next day.
  const reelsPerDay = Math.max(1, Math.floor(deps.config.cadence.reels_per_day) || 1);
  const picks = pool.slice(0, reelsPerDay);
  const deferred: DailyResult["deferred"] = pool.slice(reelsPerDay).map((entry) => ({
    plan_item_id: entry.item.id,
    title: entry.item.title,
    ...(entry.item.target_date ? { target_date: entry.item.target_date } : {}),
    ...(entry.item.score != null ? { score: entry.item.score } : {}),
  }));

  const carried: DailyResult["carried"] = [];
  const reels: DailyReelResult[] = [];
  const queue: Array<{ located: LocatedPlanItem; item: PlanItemRecord; reelId: string; state: PipelineState; ttsNeeded: number }> = [];

  for (const entry of picks) {
    const located = entry.located;
    const item = located.item;
    const existingRunner = makeRunner(deps);
    const reelId = entry.reelId;
    const reelDir = reelDirOf(deps.roots.contentRoot, reelId);
    let state: PipelineState | null = entry.state;
    const ttsNeeded = ttsRequestsFor(graph.stages, state);
    if (ttsNeeded > ttsRemaining) {
      const reason = `needs ${ttsNeeded} voice request(s); ${ttsRemaining} left today`;
      carried.push({ plan_item_id: item.id, title: item.title, reason, tts_needed: ttsNeeded, tts_remaining: ttsRemaining });
      if (located.managed) updateManagedPlanItem(deps.roots.contentRoot, item.id, { status_note: `carried over: ${reason}` });
      continue;
    }

    if (opts.dryRun) {
      reels.push({
        reel_id: reelId, plan_item_id: item.id, title: item.title,
        status: state?.overall ?? "would-create", models: state ? modelsUsed(state) : [],
        failures: [], refinement: null, carried_over: false, carried_reason: null, published: [],
      });
      ttsRemaining -= ttsNeeded;
      continue;
    }

    if (!state) {
      const idea = ideaContextFor(item, deps.config);
      const conceptPath = join(reelDir, "idea.md");
      mkdirSync(reelDir, { recursive: true });
      writeFileSync(conceptPath, ideaMarkdown(item, idea));
      state = existingRunner.newReel(pack, reelId, conceptPath, { idea });
      if (located.managed) {
        updateManagedPlanItem(deps.roots.contentRoot, item.id, {
          reel_id: reelId, status: "in-production", status_note: "created by daily",
        });
      }
    }
    queue.push({ located, item, reelId, state, ttsNeeded });
    // Reserve the requests now; the actual quota gate still runs at S9.
    ttsRemaining -= ttsNeeded;
  }

  const ran = opts.dryRun ? [] : await runWithLimit(queue, maxParallel, async (task) => {
    const runner = makeRunner(deps);
    const state = runner.load(task.reelId);
    const failures: string[] = [];
    let current: PipelineState;
    try {
      current = await runner.runAll(state, { until: opts.until });
    } catch (error) {
      current = state;
      failures.push(error instanceof Error ? error.message : String(error));
    }
    const dir = reelDirOf(deps.roots.contentRoot, task.reelId);
    const refinement = refinementFromReel(dir, task.item);
    const carriedOver = current.overall === "waiting-quota";
    if (carriedOver) {
      const waitingId = current.stageOrder.find((id) => current.stages[id]?.status === "waiting-quota");
      failures.push((waitingId ? current.stages[waitingId]?.error : null) ?? "voice budget spent");
    }
    for (const id of current.stageOrder) {
      const stage = current.stages[id];
      if (stage.status === "failed" || stage.status === "dropped") failures.push(`${id}: ${stage.error ?? stage.verdict ?? stage.status}`);
    }
    let status = "in-production";
    if (current.overall === "passed") status = "ready";
    else if (current.overall === "dropped") status = "in-production";
    if (task.located.managed) {
      updateManagedPlanItem(deps.roots.contentRoot, task.item.id, {
        status,
        reel_id: task.reelId,
        refinement: refinement.refinement,
        sources: refinement.sources,
        status_note: current.overall === "passed" ? "ready to publish" : `daily run: ${current.overall}`,
      });
    }
    return {
      reel_id: task.reelId,
      plan_item_id: task.item.id,
      title: task.item.title,
      status: current.overall,
      models: modelsUsed(current),
      failures,
      refinement: refinement.refinement,
      carried_over: carriedOver,
      carried_reason: carriedOver ? "daily voice budget spent during the run" : null,
      published: [],
    } satisfies DailyReelResult;
  });

  reels.push(...ran);

  // Automatic publishing is opt-in, capped per platform/day, and sequential.
  if (deps.config.cadence.auto_publish && !opts.dryRun) {
    let publishConfig;
    try { publishConfig = loadPublishConfig(deps.roots); }
    catch (error) {
      for (const reel of reels) reel.failures.push(`publish config: ${error instanceof Error ? error.message : String(error)}`);
      publishConfig = null;
    }
    if (publishConfig) {
      const used = countPublishedToday(deps.roots.contentRoot, date);
      const rendersDir = deps.config.dirs.rendersDir
        ? resolveConfiguredDir(deps.config.dirs.rendersDir, deps.roots.projectRoot, {
          projectRoot: deps.roots.projectRoot, pluginRoot: deps.roots.pluginRoot, contentRoot: deps.roots.contentRoot,
        }) : undefined;
      for (const reel of reels) {
        if (reel.status !== "passed") continue;
        for (const platform of publishConfig.enabled) {
          const cap = deps.config.cadence.publish_caps[platform] ?? 0;
          if (cap > 0 && (used[platform] ?? 0) >= cap) {
            reel.failures.push(`publish ${platform}: daily cap reached (${used[platform] ?? 0}/${cap})`);
            continue;
          }
          const publisher = new PublishRunner({ roots: deps.roots, config: publishConfig, rendersDir });
          let code: number;
          try {
            code = await publisher.publish(reel.reel_id, { target: platform, dryRun: false });
          } catch (error) {
            reel.failures.push(`publish ${platform}: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
          const record = readJson(join(deps.roots.contentRoot, "reels", reel.reel_id, "publish.json"));
          const target = record?.targets && typeof record.targets === "object" && !Array.isArray(record.targets)
            ? (record.targets as Record<string, unknown>)[platform] as Record<string, unknown> | undefined : undefined;
          const status = String(target?.status ?? "unknown");
          const note = publishNotice([{ platform, code, note: status }]);
          if (code === 0) {
            used[platform] = (used[platform] ?? 0) + 1;
            reel.published.push(`${platform}:${status}`);
            if (reel.plan_item_id) {
              const planStatus = status === "published" ? "published" : status === "scheduled" ? "scheduled" : "ready";
              updateManagedPlanItem(deps.roots.contentRoot, reel.plan_item_id, {
                status: planStatus,
                status_note: note,
              });
            }
          } else {
            reel.failures.push(note);
          }
        }
      }
    }
  }

  const summaryPath = opts.dryRun ? null : join(deps.roots.contentRoot, "plan", "daily", `${date}.md`);
  const jsonPath = opts.dryRun ? null : join(deps.roots.contentRoot, "plan", "daily", `${date}.json`);
  const noPicks = pool.length === 0;
  const markdown = renderDailySummary({
    date, pack, picks: picks.length, reels, carried, deferred,
    autoPublish: deps.config.cadence.auto_publish, noPicks,
  });
  if (!opts.dryRun) {
    mkdirSync(join(deps.roots.contentRoot, "plan", "daily"), { recursive: true });
    writeFileSync(summaryPath!, markdown);
    writeFileSync(jsonPath!, JSON.stringify({ date, pack, picks: picks.length, no_picks: noPicks, reels, carried, deferred }, null, 2) + "\n");
  }

  if (!opts.quiet) {
    console.log(`Daily ${date} (pack ${pack}): ${picks.length} pick(s), ${reels.length} reel(s), ${carried.length} carried${deferred.length ? `, ${deferred.length} deferred` : ""}`);
    for (const reel of reels) {
      console.log(`  ${reel.reel_id} ${reel.status}${reel.failures.length ? ` failures=${reel.failures.length}` : ""}${reel.published.length ? ` published=${reel.published.join(",")}` : ""}`);
    }
    for (const item of carried) console.log(`  carried ${item.plan_item_id}: ${item.reason}`);
    if (noPicks) {
      console.error(
        `daily: no selected picks for ${date}. Run "scout --date ${date}" or add a plan item ` +
        `with selected: true (or status: planned) and target_date: ${date}.`,
      );
    }
    if (summaryPath) console.log(`wrote ${summaryPath}`);
  }

  const failed = reels.some((reel) => reel.status === "failed" || reel.status === "dropped");
  return {
    ok: !failed && !noPicks,
    date,
    pack,
    picks: picks.length,
    no_picks: noPicks,
    reels,
    deferred,
    carried,
    auto_publish: deps.config.cadence.auto_publish,
    summary_path: summaryPath,
    json_path: jsonPath,
  };
}

function renderDailySummary(input: {
  date: string; pack: string; picks: number; reels: DailyReelResult[];
  carried: DailyResult["carried"]; deferred: DailyResult["deferred"]; autoPublish: boolean; noPicks: boolean;
}): string {
  const lines = [
    `# Daily run - ${input.date}`,
    "",
    `- Pack: ${input.pack}`,
    `- Picks for today: ${input.picks}`,
    `- Auto-publish: ${input.autoPublish ? "on" : "off (human approval required)"}`,
    "",
    "## Picks and reels",
    "",
  ];
  if (input.noPicks) {
    lines.push(
      `- No selected picks for ${input.date}. Run \`scout --date ${input.date}\` or add a plan item ` +
      `with \`selected: true\` (or \`status: planned\`) and \`target_date: ${input.date}\`.`,
      "",
    );
  } else if (!input.reels.length) {
    lines.push("- No reel was produced today.", "");
  }
  for (const reel of input.reels) {
    lines.push(`### ${reel.title}`);
    lines.push("");
    lines.push(`- Plan item: ${reel.plan_item_id}`);
    lines.push(`- Reel: ${reel.reel_id}`);
    lines.push(`- Status: ${reel.status}${reel.status === "passed" ? " (ready to publish)" : ""}`);
    lines.push(`- Models: ${reel.models.length ? reel.models.join(", ") : "(none recorded)"}`);
    if (reel.refinement) lines.push(`- Refinement: ${reel.refinement}`);
    if (reel.published.length) lines.push(`- Published: ${reel.published.join(", ")}`);
    if (reel.failures.length) {
      lines.push("- Failures:");
      for (const failure of reel.failures) lines.push(`  - ${failure}`);
    }
    lines.push("");
  }
  if (input.carried.length) {
    lines.push("## Carried over");
    lines.push("");
    for (const item of input.carried) lines.push(`- ${item.title} (${item.plan_item_id}): ${item.reason}`);
    lines.push("");
  }
  if (input.deferred.length) {
    lines.push("## Deferred to the next day");
    lines.push("");
    for (const item of input.deferred) lines.push(`- ${item.title} (${item.plan_item_id})`);
    lines.push("");
  }
  return lines.join("\n");
}
