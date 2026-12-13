// The runner: resumable per-reel state machine over stages.yaml.
// Transitions: S5 REVISE -> back to S4 (or to the earliest stage a blocking
// defect owns, when that stage is earlier), max 3 rounds, then DROPPED;
// S12 blocking defects -> reset from the owning stage onward; S6g may flag
// NEEDS-ASSET, which un-skips S7; S9 is refused while the daily quota is spent.
//
// Launcher adapters (launcher.ts / runtime.ts) decide how agent stages run:
// manual prepares a prompt and stops for the user's own agent to do the work;
// the following run picks the finished outputs up and moves on.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { normalizeEngineConfig, type EngineConfig } from "./config.ts";
import {
  checkScriptDefaults, packScriptDefaults, readNeedsAsset, type NeedsAssetResult,
} from "./contracts.ts";
import {
  buildToolFingerprint, checkToolReuse, clearToolFingerprint, writeToolFingerprint,
  type ToolReuse,
} from "./fingerprint.ts";
import { finishEntry, newEntry } from "./ledger.ts";
import {
  EX_TEMPFAIL, FakeLauncher, ManualLauncher, ManualLaunchError, RateLimitError, TempFailError,
  isProviderError, providerDownMinutes,
  type Launcher, type LaunchRequest, type LaunchResult,
} from "./launcher.ts";
import {
  VisionUnavailableError, canonical, isVisionCapable, loadAgentsConfig, providerForModel,
  resolveCandidates, routerHealthDown, sameModel, verdictToScore, visionModelsFor,
  type AgentsConfig, type Grader, type ModelResolver, type RouterPick,
} from "./models.ts";
import { packDirOf, resolveConfiguredDir, resolveRoots, resolveWithinRoots, type EngineRoots } from "./paths.ts";
import { writePrompt } from "./prompt.ts";
import { canSpend, loadQuota, recordSpend } from "./quota.ts";
import {
  isTerminal, loadState, nextPendingStage, resetFrom, resetStage, saveState, SLUG_RE,
  initState, reelDirOf, type IdeaContext, type LedgerEntry, type PipelineState, type StageState,
} from "./state.ts";
import { fillAll, loadStageGraph, type StageDef } from "./stages.ts";
import { appendRecord, buildRecord, classifyError, readRecords } from "../scorecard/ledger.ts";
import { selectModel, type SelectionResult } from "../scorecard/policy.ts";
import { loadPriceTable, type PriceTable } from "../scorecard/prices.ts";
import { difficultyFor, loadPolicyConfig, type PolicyConfig } from "../scorecard/selection-config.ts";
import type { Difficulty, ErrorKind, RunRecord, RunVerdict } from "../scorecard/types.ts";

const execFileP = promisify(execFile);
const MAX_ROUNDS = 3;
/**
 * Gate fix rounds, per owning agent stage, counted separately from the review
 * rounds above. A mechanical gate failure (a contract violation named by the
 * renderer/TTS checker) is cheap and deterministic, so it may send the stage
 * back even after that stage has spent all its review rounds. Sharing one
 * budget starved exactly this case: a scene plan that used its 3 rounds on
 * review fixes then failed `prepare-reel` had nowhere to go and killed the reel.
 */
const MAX_GATE_FIX_ROUNDS = 3;
/** Reviewer output retries: the attempt itself + one same-model retry + fallback models. */
const MAX_REVIEW_ATTEMPTS = 4;
/**
 * Clock-skew tolerance for the freshness check: an output counts as written
 * during this attempt when its mtime is at least (attempt start - 2s).
 */
const FRESH_SKEW_MS = 2000;

/** First non-empty line of a gate/model error, short enough for a ledger note. */
function firstLine(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find((l) => l.length) ?? "";
  return line.slice(0, 200);
}

/** Engine configuration as seen by the runner (all fields optional on input). */
export interface PipelineConfig {
  routerCli?: string; paseoBin?: string; ttsDailyLimit?: number;
  launcher?: EngineConfig["launcher"] | string;
  command?: string[] | string;
  /** Project stage-graph override (dir containing stages.yaml, or the file). */
  pipelineDir?: string;
  stagesPath?: string;
  /** Named dirs for command templates ({ttsDir}, {videoDir}, arbitrary names). */
  dirs?: Record<string, string>;
  paths?: Record<string, string>;
  ttsDir?: string; videoDir?: string; toolsDir?: string;
  paseoWorkspace?: string; paseoMode?: string;
  paseoModes?: Record<string, string>; paseoProviders?: Record<string, string>;
  visionFallback?: string; vision_fallback?: string;
  /** Optional stage ids to enable (stages.yaml `optional: true` entries). */
  optionalStages?: string[] | string;
  scorecard?: boolean;
  [key: string]: unknown;
}
export interface RunnerDeps {
  contentRoot?: string;
  /** User project root (their packs/, content/, config/). */
  projectRoot?: string;
  /** reel-it installation root (engine, skills/, packs/example, tools/). */
  pluginRoot?: string;
  /** Legacy unified root (= both roots); also used for shell cwd. */
  repoRoot?: string;
  skillsDir?: string; packsDir?: string; agentsConfigPath?: string;
  roots?: EngineRoots;
  pipelineDir?: string;
  config: PipelineConfig;
  launcher: Launcher; resolver: ModelResolver; grader: Grader;
}

interface ReviewFile {
  verdict?: string; scores?: Record<string, number>; defects?: { owning_stage?: string; severity?: string }[];
  line_fixes?: unknown[];
  tokens?: { input?: number | null; output?: number | null; total?: number | null };
}

export class PipelineRunner {
  deps: RunnerDeps;
  roots: EngineRoots;
  config: EngineConfig;
  stages: StageDef[];
  /** Optional stages declared by stages.yaml but not enabled for this run. */
  disabledOptionalStages: StageDef[];
  /** Top-level vars: from the loaded stages.yaml. */
  stageVars: Record<string, string>;
  agents: AgentsConfig;
  private difficultyByStage = new Map<string, string>();
  private scorecardRecords: RunRecord[] | null = null;
  private policyCache: PolicyConfig | null = null;
  private priceCache: PriceTable | null | undefined = undefined;
  /** Model produced none of a stage's outputs: never use it again in this run. */
  private noOutputModels = new Set<string>();
  /** Stages where a no-output failure happened: stop exploring models there for this run. */
  private noExploreStages = new Set<string>();
  /** Gate output (or fix note) for the next attempt only. */
  private pendingFix: string | null = null;

  constructor(deps: RunnerDeps) {
    this.config = normalizeEngineConfig(deps.config ?? {});
    let roots = deps.roots ?? resolveRoots({
      pluginRoot: deps.pluginRoot ?? deps.repoRoot,
      projectRoot: deps.projectRoot ?? deps.repoRoot,
      contentRoot: deps.contentRoot,
      skillsDir: deps.skillsDir,
      packsDir: deps.packsDir,
      pipelineDir: deps.pipelineDir,
      agentsConfigPath: deps.agentsConfigPath,
    });
    // Stage-graph precedence: explicit --pipeline-dir / deps.pipelineDir >
    // engine-config pipelineDir > project config/reel-it/stages.yaml >
    // bundled plugin stages.yaml (the last two are resolved in resolveRoots).
    const configuredPipeline = deps.pipelineDir ?? this.config.pipelineDir;
    if (configuredPipeline) {
      roots = resolveRoots({
        ...roots,
        pipelineDir: resolveConfiguredDir(configuredPipeline, roots.projectRoot, {
          projectRoot: roots.projectRoot, pluginRoot: roots.pluginRoot, contentRoot: roots.contentRoot,
        }),
      });
    }
    this.roots = roots;
    // Normalised deps kept for internal use: repoRoot means the project root
    // (shell cwd), contentRoot is always the resolved content root.
    this.deps = {
      ...deps,
      roots: this.roots,
      projectRoot: this.roots.projectRoot,
      pluginRoot: this.roots.pluginRoot,
      repoRoot: this.roots.projectRoot,
      contentRoot: this.roots.contentRoot,
      pipelineDir: this.roots.pipelineDir,
      config: this.config,
    };
    const graph = loadStageGraph(this.roots.pipelineDir, { enableOptional: this.config.optionalStages });
    this.stages = graph.stages;
    this.disabledOptionalStages = graph.disabledOptional;
    this.stageVars = graph.vars;
    this.agents = loadAgentsConfig(this.roots);
  }

  newReel(pack: string, reelId: string, conceptPath: string, opts: { idea?: IdeaContext | null } = {}): PipelineState {
    if (!SLUG_RE.test(pack)) throw new Error(`invalid pack id "${pack}"`);
    if (!SLUG_RE.test(reelId)) throw new Error(`invalid reel id "${reelId}" (use lowercase letters, digits, hyphens)`);
    const s = initState({
      pack, reelId, conceptPath, contentRoot: this.deps.contentRoot,
      stageOrder: this.stages.map((d) => d.id),
      idea: opts.idea ?? null,
    });
    saveState(this.deps.contentRoot, s);
    return s;
  }

  load(reelId: string): PipelineState { return loadState(this.deps.contentRoot, reelId); }
  private save(s: PipelineState): void { saveState(this.deps.contentRoot, s); }
  private def(id: string): StageDef { const d = this.stages.find((x) => x.id === id); if (!d) throw new Error(`unknown stage ${id}`); return d; }
  private vars(s: PipelineState): Record<string, string> {
    const { pluginRoot, projectRoot, contentRoot, skillsDir } = this.roots;
    const base: Record<string, string> = {
      reel: s.reelId, pack: s.pack, reelDir: reelDirOf(this.deps.contentRoot, s.reelId),
      contentRoot: this.deps.contentRoot, repoRoot: projectRoot, concept: s.conceptPath,
      projectRoot, pluginRoot, skillsDir,
      packDir: packDirOf(this.roots, s.pack),
      toolsDir: join(pluginRoot, "tools"),
      ttsDir: join(pluginRoot, "tools", "tts"),
      videoDir: join(pluginRoot, "templates", "remotion-project"),
      engineDir: join(pluginRoot, "engine"),
    };
    // Project overrides: stages.yaml top-level vars first, then engine-config
    // dirs (which may point {ttsDir}/{videoDir} at a project's own toolchain
    // and add arbitrary named dirs). Values resolve relative to the project
    // root and may themselves use the base placeholders.
    for (const [k, v] of Object.entries(this.stageVars)) {
      base[k] = resolveConfiguredDir(v, projectRoot, base);
    }
    for (const [k, v] of Object.entries(this.config.dirs)) {
      base[k] = resolveConfiguredDir(v, projectRoot, base);
    }
    return base;
  }
  private absOutputs(s: PipelineState, def: StageDef): string[] {
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    const extra = Object.values(this.config.dirs).map((d) => resolveConfiguredDir(d, this.roots.projectRoot, this.vars(s)));
    return fillAll(def.outputs, this.vars(s)).map((o) =>
      resolveWithinRoots(this.roots, reelDir, o, { kind: "output", extraAllowed: extra }));
  }
  private absInputs(s: PipelineState, def: StageDef): string[] {
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    const extra = Object.values(this.config.dirs).map((d) => resolveConfiguredDir(d, this.roots.projectRoot, this.vars(s)));
    return fillAll(def.inputs, this.vars(s)).map((i) =>
      resolveWithinRoots(this.roots, reelDir, i, { kind: "input", conceptPath: s.conceptPath, extraAllowed: extra }));
  }
  /**
   * Selected-idea context for an early research stage. Only the stages the
   * daily command names in `refine_stages` receive it; every stage still sees
   * the same text in the reel's concept file.
   */
  private ideaNoteFor(s: PipelineState, def: StageDef): string | null {
    const idea = s.idea;
    if (!idea || !Array.isArray(idea.refine_stages) || !idea.refine_stages.includes(def.id)) return null;
    const sources = (idea.sources ?? []).map((source) => {
      const name = source.name?.trim() || source.url || "source";
      const tier = source.tier?.trim() ? ` [${source.tier}]` : "";
      return `- ${name}${tier}${source.url && source.name ? ` - ${source.url}` : ""}`;
    });
    return [
      `Plan item: ${idea.plan_item_id}`,
      `Title: ${idea.title}`,
      `Brief: ${idea.brief}`,
      `Why now: ${idea.why_now}`,
      idea.category ? `Category: ${idea.category}` : "",
      typeof idea.score === "number" ? `Scout score: ${idea.score}` : "",
      sources.length ? `Sources:\n${sources.join("\n")}` : "",
    ].filter((line) => line.trim()).join("\n");
  }

  private readReview(path: string): ReviewFile | null {
    try { return JSON.parse(readFileSync(path, "utf8")) as ReviewFile; } catch { return null; }
  }

  /** True when p exists and was last written at/after `startMs - FRESH_SKEW_MS`. */
  private writtenDuringAttempt(p: string, startMs: number): boolean {
    try { return statSync(p).mtimeMs >= startMs - FRESH_SKEW_MS; } catch { return false; }
  }

  /** Like readReview, but trusts the file only when this attempt wrote it. */
  private freshReview(path: string, startMs?: number): ReviewFile | null {
    if (startMs != null && !this.writtenDuringAttempt(path, startMs)) return null;
    return this.readReview(path);
  }

  /**
   * Move a launched attempt's leftover expected outputs out of their expected
   * paths (into `<reelDir>/.stale/<relative path>`, or `<path>.prev` outside the
   * reel dir), so a stage can never be judged by work an earlier round or run
   * left behind. The old content stays on disk for inspection; a launch that
   * writes nothing therefore finds its expected path empty and takes the
   * no-output recovery path instead of adopting the stale file. Tool stages
   * never get here: their idempotent reuse is fingerprint-based.
   */
  private stashStaleOutputs(s: PipelineState, def: StageDef): void {
    let outputs: string[];
    try { outputs = this.absOutputs(s, def); } catch { return; }
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    for (const p of outputs) {
      if (!existsSync(p)) continue;
      try {
        const rel = relative(reelDir, p);
        const inReel = rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
        const target = inReel ? join(reelDir, ".stale", rel) : `${p}.prev`;
        mkdirSync(dirname(target), { recursive: true });
        renameSync(p, target);
      } catch { /* unmovable leftover: the mtime freshness check still rejects it */ }
    }
  }

  private async pickFor(cfgKey: string | undefined, summary: string): Promise<RouterPick | null> {
    const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
    return this.deps.resolver.pick(summary, cfg);
  }

  private candidates(cfgKey: string | undefined, summary: string, pick: RouterPick | null,
    opts: { generatorModel?: string | null; isReview?: boolean }): string[] {
    const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
    if (pick) this.difficultyByStage.set(cfgKey ?? "", pick.difficulty);
    return resolveCandidates(cfg, this.agents, { pick, ...opts });
  }

  /** Vision requirement for a stage: stage def flag OR agents-config needs_vision. */
  private needsVision(def: StageDef, cfgKey?: string): boolean {
    const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
    return Boolean(def.needs_vision || cfg?.needs_vision);
  }

  /** vision_fallback from stage def > stage config > agents defaults > engine config. */
  private visionFallback(def: StageDef, cfgKey?: string): string {
    const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
    return (def.vision_fallback ?? cfg?.vision_fallback ?? this.agents.defaults.vision_fallback
      ?? this.config.visionFallback ?? "fail").toLowerCase();
  }

  /**
   * Hard-refuse a needs_vision stage whose candidate chain holds no
   * vision-capable model. Throws VisionUnavailableError ("no vision model
   * available ...") so the stage fails loudly, or pauses for manual review
   * when vision_fallback is "manual".
   */
  private requireVisionCandidates(def: StageDef, cfgKey: string | undefined, candidates: string[], pick: RouterPick | null): void {
    if (!this.needsVision(def, cfgKey)) return;
    const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
    const vision = candidates.filter((c) => isVisionCapable(c, cfg, this.agents, pick));
    if (!vision.length) {
      const list = visionModelsFor(cfg, this.agents);
      throw new VisionUnavailableError(
        def.id,
        `no candidate is vision-capable (configure defaults.vision_models in the agents config${list.length ? `; configured: ${list.join(", ")}` : ""}, or set vision_fallback: manual)`,
        this.visionFallback(def, cfgKey),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Model scorecard: selection policy + run ledger
  // -------------------------------------------------------------------------

  private policy(): PolicyConfig {
    if (!this.policyCache) this.policyCache = loadPolicyConfig(this.roots);
    return this.policyCache;
  }
  private prices(): PriceTable | null {
    if (this.priceCache === undefined) this.priceCache = loadPriceTable(this.roots);
    return this.priceCache;
  }
  private records(): RunRecord[] {
    if (!this.scorecardRecords) this.scorecardRecords = readRecords(this.deps.contentRoot);
    return this.scorecardRecords;
  }
  private get usesRouter(): boolean { return this.deps.resolver.kind === "router"; }
  private roleFor(cfgKey?: string): string {
    const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
    return cfg?.router_role ?? cfg?.role ?? "general";
  }
  private difficultyOf(stage: string): Difficulty { return difficultyFor(stage, this.policy()); }

  /**
   * Order candidates by the selection policy. Returns null when the policy is off
   * or an external router answered with a pick (its alternatives are the chain).
   * A router that did not answer falls back to the local evidence.
   */
  private rankCandidates(stage: string, cfgKey: string | undefined, candidates: string[], opts: {
    reel: string; agent?: string; round?: number; generatorModel?: string | null;
    difficulty?: Difficulty; routerPick?: RouterPick | null;
  }): SelectionResult | null {
    if (this.config.scorecard === false) return null;
    if (this.usesRouter && opts.routerPick) return null;
    const def = this.stages.find((d) => d.id === stage);
    const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
    // A model that produced no outputs on this stage already burned its try:
    // trying more untried models is exactly what we must not do again in this
    // run, so exploration is off for the rest of the reel.
    const policy = this.noExploreStages.has(stage)
      ? { ...this.policy(), exploration: { ...this.policy().exploration, enabled: false } }
      : this.policy();
    return selectModel({
      candidates, role: this.roleFor(cfgKey), stage,
      reel: opts.reel, agent: opts.agent, round: opts.round ?? 1, difficulty: opts.difficulty,
      generatorModel: opts.generatorModel ?? null,
      needsVision: def ? this.needsVision(def, cfgKey) : Boolean(cfg?.needs_vision),
      visionModels: visionModelsFor(cfg, this.agents),
      records: this.records(), config: policy, prices: this.prices(),
    });
  }

  /** Append one attempt record (JSONL). Never throws: a scorecard must not break a run. */
  private appendScorecard(input: {
    reel: string; pack: string; stage: string; role: string; model: string; attempt: number;
    verdict: RunVerdict; reviewVerdict?: string | null; reviewerScore?: number | null;
    tokens?: LaunchResult["tokens"] | null; costUsd?: number | null; wallSec?: number;
    errorKind?: ErrorKind | null; error?: string | null; note?: string | null; launcher?: string;
  }): void {
    if (this.config.scorecard === false) return;
    try {
      const record = buildRecord({
        ...input,
        difficulty: this.difficultyOf(input.stage),
        launcher: input.launcher ?? this.deps.launcher.kind,
        reportedCostUsd: input.costUsd ?? null,
        prices: this.prices(),
      });
      appendRecord(this.deps.contentRoot, record);
      this.records().push(record);
    } catch { /* metrics are best effort, never a run blocker */ }
  }

  private recordVerdict(st: StageState): RunVerdict {
    if (st.status === "failed" || st.status === "waiting-quota") return "error";
    if (st.status === "dropped") return "fail";
    const v = (st.verdict ?? "").toUpperCase();
    if (v === "PASS" || v === "NEEDS-ASSET") return "pass";
    if (v === "REVISE") return "revise";
    if (v === "DROP") return "fail";
    if (v === "SKIPPED") return "skipped";
    return st.status === "passed" ? "pass" : "error";
  }

  private errorKindOf(st: StageState): ErrorKind | null {
    if (st.status === "waiting-quota") return "quota";
    if (st.status !== "failed") return null;
    return classifyError(st.error) ?? "gate";
  }

  /** Record a finished agent/tool attempt. Panel stages and S4 are recorded when their gate resolves. */
  private async recordStageAttempt(s: PipelineState, def: StageDef, st: StageState, entry: LedgerEntry): Promise<void> {
    if (this.config.scorecard === false) return;
    if (entry.reused) return; // reused tool stage: nothing was attempted, keep it out of the scorecard
    if (def.kind === "gate" || def.kind === "panel") return;
    if (def.id === "S4") return; // recorded by the S5 panel, whose verdict is the real gate
    // S12 runs as a review stage: its model lives in reviewerModels, not stage.model.
    const model = st.model ?? Object.values(st.reviewerModels)[0] ?? null;
    if (!model || model === "mechanical-gates") return;
    if (!["passed", "dropped", "failed", "waiting-quota"].includes(st.status)) return; // a temporary hold ("waiting") is not a model outcome
    if (st.error?.startsWith("awaiting manual")) return;
    const review = st.reviewPath ? this.readReview(st.reviewPath) : null;
    const score = review?.verdict ? verdictToScore(review.verdict, review.scores)
      : st.verdict ? verdictToScore(st.verdict, null) : null;
    this.appendScorecard({
      reel: s.reelId, pack: s.pack, stage: def.id, role: this.roleFor(def.config_key),
      model, attempt: st.round, verdict: this.recordVerdict(st),
      reviewVerdict: review?.verdict ?? st.verdict ?? null,
      reviewerScore: score,
      tokens: { input: entry.tokens.input, output: entry.tokens.output },
      costUsd: entry.costUsd ?? null,
      wallSec: entry.wallClockSec,
      errorKind: this.errorKindOf(st),
      error: st.status === "failed" || st.status === "waiting-quota" ? st.error : null,
      note: st.error && /missing outputs/.test(st.error) ? "no outputs" : null,
      launcher: def.kind === "tool" ? "tool" : this.deps.launcher.kind,
    });
    // Every stage grade goes back to the configured grader (a router, when one is set).
    // S11 is graded by S12 (the render's real verdict), so it is not graded twice.
    if (def.id !== "S11" && score != null) {
      try {
        await this.deps.grader.grade({
          model, role: this.roleFor(def.config_key), score,
          difficulty: this.difficultyOf(def.id),
          note: `${s.reelId} ${def.id} ${this.recordVerdict(st)}`,
        });
      } catch { /* grading must never break a run */ }
    }
  }

  /**
   * Record the script stage (S4) and every panel member when the S5 panel resolves.
   * Called before round counters move, so `attempt` is the round that produced the work.
   */
  private recordPanel(s: PipelineState, def: StageDef, st: StageState, entry: LedgerEntry,
    reviews: { agent: string; review: ReviewFile }[], verdict: string): void {
    if (this.config.scorecard === false) return;
    const s4 = s.stages.S4;
    const s4Entry = [...s.ledger].reverse().find((e) => e.stage === "S4");
    const listener = reviews.find((r) => r.agent === "review-listener")?.review ?? null;
    if (s4?.model) {
      this.appendScorecard({
        reel: s.reelId, pack: s.pack, stage: "S4", role: this.roleFor("script-writer"),
        model: s4.model, attempt: s4.round,
        verdict: verdict === "PASS" ? "pass" : verdict === "REVISE" ? "revise" : "fail",
        reviewVerdict: verdict,
        reviewerScore: listener?.verdict ? verdictToScore(listener.verdict, listener.scores) : null,
        tokens: s4Entry ? { input: s4Entry.tokens.input, output: s4Entry.tokens.output } : null,
        costUsd: s4Entry?.costUsd ?? null,
        wallSec: s4Entry?.wallClockSec ?? 0,
        note: "gate: S5 script panel on the S4 script",
        launcher: this.deps.launcher.kind,
      });
    }
    const shared = entry.wallClockSec / Math.max(1, reviews.length);
    for (const { agent, review } of reviews) {
      const model = st.reviewerModels[agent];
      if (!model) continue;
      this.appendScorecard({
        reel: s.reelId, pack: s.pack, stage: def.id, role: this.roleFor(agent),
        model, attempt: st.round, verdict: "pass", reviewVerdict: review.verdict ?? null,
        reviewerScore: null,
        tokens: review.tokens
          ? { input: review.tokens.input ?? null, output: review.tokens.output ?? null, total: review.tokens.total ?? null }
          : null,
        wallSec: shared,
        note: `panel member (${agent}); stage time split across reviewers`,
        launcher: this.deps.launcher.kind,
      });
    }
  }

  /** A later review sent work back to this stage: a rework event for its model. */
  private recordRouteBack(s: PipelineState, owner: string, rev: ReviewFile, note: string): void {
    if (this.config.scorecard === false) return;
    const st = s.stages[owner];
    if (!st?.model) return;
    this.appendScorecard({
      reel: s.reelId, pack: s.pack, stage: owner, role: this.roleFor(this.def(owner).config_key),
      model: st.model, attempt: st.round, verdict: "revise", reviewVerdict: rev.verdict ?? null,
      reviewerScore: null, tokens: null, wallSec: 0, note: `routed rejection: ${note}`,
    });
  }

  /**
   * Log one automated recovery: on the failed attempt's pipeline ledger entry
   * (attempt, reason, model) and as a scorecard failure record, so rework shows
   * up in the model's first-pass/failure metrics instead of vanishing.
   */
  private noteRecovery(s: PipelineState, entryDef: StageDef, reason: string, model: string | null,
    scored?: { def: StageDef; attempt: number }): void {
    const at = new Date().toISOString();
    const entry = [...s.ledger].reverse().find((e) => e.stage === entryDef.id);
    const scoredDef = scored?.def ?? entryDef;
    const attempt = scored?.attempt ?? s.stages[entryDef.id].round;
    if (entry) {
      entry.recoveries ??= [];
      entry.recoveries.push({ attempt, reason, model, at });
    }
    // The failed attempt already has its own scorecard record when the runner
    // recorded the stage itself (agent gate/no-output failures). Gate and panel
    // stages, and a malformed reviewer file inside a passing stage, have none:
    // record them so the scorecard counts the rework.
    const alreadyRecorded = (entryDef.kind === "agent" && !reason.startsWith("review json"))
      || reason.startsWith("provider error:"); // launchOne already recorded it with its real error kind
    if (alreadyRecorded) return;
    this.appendScorecard({
      reel: s.reelId, pack: s.pack, stage: scoredDef.id, role: this.roleFor(scoredDef.config_key),
      model: model ?? "unknown", attempt, verdict: "error",
      errorKind: "gate", error: reason, note: `recovery: ${reason}`, wallSec: 0,
      launcher: scoredDef.kind === "tool" ? "tool" : this.deps.launcher.kind,
    });
  }

  /**
   * Write the short dropped-reason summary (last blocking items) next to the
   * reel and into the scorecard ledger, then keep the reel dropped.
   */
  private writeDropSummary(s: PipelineState, stageId: string, reason: string, items: unknown,
    model?: string | null): void {
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    const list = (Array.isArray(items) ? items : items == null ? [] : [items])
      .map((i) => typeof i === "string" ? i : JSON.stringify(i))
      .filter((i) => i.trim())
      .slice(0, 5)
      .map((i) => `- ${i.trim().slice(0, 300)}`);
    const lines = [
      `# Dropped: ${s.reelId}`,
      ``,
      `- Stage: ${stageId}`,
      `- Rounds: ${s.stages[stageId]?.round ?? "?"} (max ${MAX_ROUNDS})`,
      `- Reason: ${reason}`,
      `- At: ${new Date().toISOString()}`,
      ``,
      `## Last blocking items`,
      ``,
      ...(list.length ? list : ["- (none reported)"]),
      ``,
    ];
    writeFileSync(join(reelDir, "dropped-reason.md"), lines.join("\n"));
    s.droppedReason = `${stageId}: ${reason}`;
    const st = s.stages[stageId];
    // Attribute the drop to the model that owns the dropped artifact, not to a
    // reviewer whose verdict merely reported it.
    const ownerModel = model ?? st?.model ?? (st ? Object.values(st.reviewerModels)[0] : null) ?? null;
    this.appendScorecard({
      reel: s.reelId, pack: s.pack, stage: stageId, role: this.roleFor(this.def(stageId).config_key),
      model: ownerModel ?? "unknown", attempt: st?.round ?? 1, verdict: "fail",
      reviewVerdict: "DROP", reviewerScore: null, tokens: null, wallSec: 0,
      note: `dropped after ${MAX_ROUNDS} rounds: ${reason}`,
      launcher: this.deps.launcher.kind,
    });
  }

  private async shell(cmd: string, vars: Record<string, string>): Promise<void> {
    const filled = cmd.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? "");
    try {
      await execFileP("sh", ["-c", filled], { cwd: this.deps.repoRoot, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    } catch (e) {
      const x = e as { code?: number | string; stdout?: string; stderr?: string; message?: string };
      // The gate's real output is the fix instruction: keep stdout and stderr.
      const detail = [x.stdout, x.stderr].filter((t) => t && t.trim()).join("\n--- stderr ---\n").trim();
      if (Number(x.code) === EX_TEMPFAIL) {
        // EX_TEMPFAIL: the command is telling us "not now", not "no".
        // Never fail the reel on this; hold the stage and resume later.
        throw new TempFailError("", `command asked for a retry later (exit ${EX_TEMPFAIL}): ${filled}\n${(detail || "").slice(0, 1200)}`);
      }
      throw new Error(`command failed: ${filled}\n${(detail || x.message || String(e)).slice(0, 1500)}`);
    }
  }

  private async grade(s: PipelineState, generatorStageId: string, verdict: string,
    scores: Record<string, number> | undefined, note: string, noGrade: boolean): Promise<void> {
    if (noGrade) return;
    const model = s.stages[generatorStageId]?.model;
    if (!model) return;
    const cfgKey = this.def(generatorStageId).config_key;
    const role = (cfgKey && (this.agents.stages[cfgKey]?.router_role ?? this.agents.stages[cfgKey]?.role)) || "general";
    const score = verdictToScore(verdict, scores);
    await this.deps.grader.grade({ model, role, score, difficulty: this.difficultyByStage.get(cfgKey ?? "") ?? "standard", note });
  }

  /** Launch one agent, walking candidates on rate limits (health-down + next alternative). */
  private async launchOne(s: PipelineState, def: StageDef, agent: string, cfgKey: string | undefined,
    outputs: string[], inputPaths: string[], opts: {
      isReview?: boolean; generatorModel?: string | null; fixNote?: string | null;
      /** Retry exactly this model (same-model retry after a malformed output). */
      forceModel?: string | null;
      /** Models already burnt in this attempt; never offer them again. */
      skipModels?: string[];
      /** Prompt filename suffix (retries inside one round must not overwrite it). */
      suffix?: string;
    }): Promise<LaunchResult> {
    const st = s.stages[def.id];
    const pick = await this.pickFor(cfgKey, `${s.reelId} ${def.id} ${agent}`);
    const candidates = this.candidates(cfgKey, "", pick, opts);
    // needs_vision: never launch a text-only model; fail (or pause for manual
    // review) with a clear "no vision model available" status instead.
    this.requireVisionCandidates(def, cfgKey, candidates, pick);
    if (!candidates.length) throw new Error(`${def.id} ${agent}: no usable model candidate (avoid list / reviewer==generator filter removed all)`);
    // The selection policy reorders config candidates unless a router already owns the pick.
    const ranked = this.rankCandidates(def.id, cfgKey, candidates, {
      reel: s.reelId, agent, round: st.round, generatorModel: opts.generatorModel, routerPick: pick,
    });
    let chain = ranked && ranked.order.length ? ranked.order : candidates;
    // Defence in depth: the policy chain must never reintroduce a non-vision
    // model (its own fallback list is not vision-filtered by resolveCandidates).
    if (this.needsVision(def, cfgKey)) {
      const cfg = cfgKey ? this.agents.stages[cfgKey] : undefined;
      chain = chain.filter((m) => isVisionCapable(m, cfg, this.agents, pick));
      this.requireVisionCandidates(def, cfgKey, chain, pick);
    }
    if (opts.forceModel) chain = [opts.forceModel];
    if (opts.skipModels?.length) {
      const skip = opts.skipModels;
      chain = chain.filter((m) => !skip.some((x) => sameModel(x, m)));
    }
    // A model that already produced no outputs for a stage is spent for this run.
    if (this.noOutputModels.size) {
      const usable = chain.filter((m) => !this.noOutputModels.has(canonical(m)));
      if (usable.length) chain = usable;
    }
    let lastErr: Error | null = null;
    // A provider error mid-stage leaves partial outputs: the next model in
    // this same round is told exactly what already exists to finish from.
    let partialFixNote: string | null = opts.fixNote ?? null;
    for (const model of chain) {
      const providerInfo = providerForModel(pick, model);
      const req: LaunchRequest = {
        stageId: def.id, agent, round: st.round, model,
        name: `${s.reelId} ${def.id} r${st.round}`,
        promptText: "", promptPath: "", reelDir: reelDirOf(this.deps.contentRoot, s.reelId),
        cwd: this.deps.repoRoot, outputs,
        provider: providerInfo.provider, paseoProvider: providerInfo.provider, variant: providerInfo.variant,
      };
      const promptPath = writePrompt({
        roots: this.roots, skillsDir: this.roots.skillsDir, packDir: packDirOf(this.roots, s.pack),
        pack: s.pack, reelId: s.reelId, stageId: def.id, agent,
        round: st.round, model, inputs: inputPaths, outputs,
        feedback: st.round > 1 ? s.feedback : null,
        fixNote: partialFixNote,
        idea: this.ideaNoteFor(s, def),
        includeGolden: def.include_golden,
        acceptanceFromPack: def.acceptance_from_pack,
        inlineCap: this.config.inlineCap,
        maxPromptChars: this.config.maxPromptChars,
      }, req.reelDir, opts.suffix ?? "");
      req.promptPath = promptPath;
      req.promptText = readFileSync(promptPath, "utf8");
      const recordAssignment = (assigned: string): void => {
        const info = providerForModel(pick, assigned);
        if (opts.isReview) {
          st.reviewerModels[agent] = assigned;
          st.reviewerProviders ??= {};
          if (info.provider) st.reviewerProviders[agent] = info.provider;
        } else {
          st.model = assigned;
          st.provider = info.provider ?? null;
          st.variant = info.variant ?? null;
        }
        if (pick) st.routerPick = pick;
      };
      try {
        const r = await this.deps.launcher.launch(req);
        recordAssignment(r.model);
        st.agentId = r.agentId;
        return r;
      } catch (e) {
        if (e instanceof ManualLaunchError) {
          // Record the assigned model so status shows what the prompt asked for.
          recordAssignment(model);
          st.agentId = `manual-${def.id}-r${st.round}`;
          throw e;
        }
        // A provider error (quota/rate-limit/unavailable/overloaded/...),
        // thrown as RateLimitError or carried in a launcher's error text, is
        // not a failed round and not a quality grade: mark the model down
        // with the router and relaunch this same round on the next candidate,
        // handing it whatever partial outputs the dead model already wrote.
        const providerError = e instanceof RateLimitError ? e
          : isProviderError(e instanceof Error ? e.message : String(e))
            ? new RateLimitError(model, e instanceof Error ? e.message : String(e))
            : null;
        if (providerError) {
          lastErr = providerError;
          this.appendScorecard({
            reel: s.reelId, pack: s.pack, stage: def.id, role: this.roleFor(cfgKey),
            model, attempt: st.round, verdict: "error",
            errorKind: classifyError(providerError.message) ?? "rate-limit", error: providerError.message,
            wallSec: 0, note: `${agent} provider error; fell back to the next candidate in the same round`,
          });
          this.noteRecovery(s, def,
            `provider error: ${providerError.message.split(/\r?\n/).find((l) => l.trim())?.slice(0, 200) ?? "provider error"} -> next candidate, same round`, model);
          if (this.config.routerCli && existsSync(this.config.routerCli)) {
            await routerHealthDown(this.config.routerCli, model, providerError.message.slice(0, 200), providerDownMinutes(providerError.message));
          }
          const existing = outputs.filter((p) => existsSync(p));
          const missing = outputs.filter((p) => !existsSync(p));
          partialFixNote = [
            `The previous model (${model}) stopped on a provider error before finishing this stage, so this is the same round continued, not a rework round.`,
            existing.length
              ? `Expected outputs that ALREADY EXIST (written by the previous model during this attempt) — keep them and finish/repair them, do not discard or rewrite them from scratch:\n${existing.map((p) => `- ${p}`).join("\n")}`
              : "No expected output was written before the provider error.",
            missing.length
              ? `Still missing — write these in full:\n${missing.map((p) => `- ${p}`).join("\n")}`
              : "No expected output is missing; verify the existing outputs are complete and consistent.",
            "Write or finish every missing output listed above.",
          ].join("\n\n");
          continue;
        }
        throw e;
      }
    }
    throw lastErr ?? new Error(`${def.id} ${agent}: all model candidates exhausted`);
  }

  private get isManual(): boolean { return this.deps.launcher.kind === "manual"; }

  /**
   * A reel is deliverable only when its final review (the agent stage that
   * reviews a rendered artifact and writes `reel-review.json`) says PASS.
   * Every stage can be green while that file says REVISE — a hand-repaired
   * render is exactly that case — so the overall state asks this question
   * instead of trusting the stage statuses alone.
   */
  private deliverableCheck(s: PipelineState): { ok: boolean; reason: string; stageId: string | null } {
    for (const def of this.stages) {
      if (!def.generator_stage) continue;
      const out = this.absOutputs(s, def).find((p) => p.endsWith("reel-review.json"));
      if (!out) continue;
      if (!existsSync(out)) return { ok: false, reason: `${def.id}: reel-review.json is missing`, stageId: def.id };
      const verdict = (this.readReview(out)?.verdict ?? "").toUpperCase();
      if (verdict !== "PASS") {
        return {
          ok: false,
          reason: `${def.id}: reel-review verdict is ${verdict || "(none)"} — a render is not deliverable without PASS`,
          stageId: def.id,
        };
      }
    }
    return { ok: true, reason: "", stageId: null };
  }

  /** Close out a run whose every stage is done: pass only a deliverable reel. */
  private settleOverall(s: PipelineState): void {
    if (s.overall !== "running") return;
    if (!s.stageOrder.every((id) => ["passed", "skipped"].includes(s.stages[id].status))) return;
    const check = this.deliverableCheck(s);
    if (check.ok) { s.overall = "passed"; return; }
    s.overall = "failed";
    if (check.stageId && s.stages[check.stageId]) {
      s.stages[check.stageId].status = "failed";
      s.stages[check.stageId].error = check.reason;
    }
  }

  /** Manual mode: the user's agent already wrote every output of this stage. */
  private manualStageDone(s: PipelineState, def: StageDef): boolean {
    if (!this.isManual) return false;
    return this.absOutputs(s, def).every((p) => existsSync(p));
  }

  /**
   * Manual panel preparation: write (and print) prompts for every reviewer whose
   * outputs are still missing, then stop via ManualLaunchError. Reviewers whose
   * outputs already exist are not re-prepared.
   */
  private async prepareManualPanel(s: PipelineState, def: StageDef, inputs: string[], fixNote?: string | null): Promise<never> {
    const st = s.stages[def.id];
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    const generatorModel = s.stages.S4.model;
    let firstPath = "";
    let firstReq: LaunchRequest | null = null;
    for (const agent of def.agents ?? []) {
      const outs = this.absOutputs(s, def).filter((p) => p.endsWith(`${agent}.json`) ||
        (agent === "review-listener" && p.endsWith("comprehension.md")));
      // A fix round re-prepares every reviewer even when its file already exists.
      if (!fixNote && outs.every((p) => existsSync(p)) && outs.length) continue;
      const pick = await this.pickFor(agent, `${s.reelId} ${def.id} ${agent}`);
      const candidates = this.candidates(agent, "", pick, { isReview: true, generatorModel });
      this.requireVisionCandidates(def, agent, candidates, pick);
      if (!candidates.length) throw new Error(`${def.id} ${agent}: no usable model candidate (avoid list / reviewer==generator filter removed all)`);
      const model = candidates[0];
      const providerInfo = providerForModel(pick, model);
      const promptPath = writePrompt({
        roots: this.roots, skillsDir: this.roots.skillsDir, packDir: packDirOf(this.roots, s.pack),
        pack: s.pack, reelId: s.reelId, stageId: def.id, agent,
        round: st.round, model, inputs, outputs: outs,
        feedback: st.round > 1 ? s.feedback : null,
        fixNote: fixNote ?? null,
        includeGolden: def.include_golden,
        acceptanceFromPack: def.acceptance_from_pack,
        inlineCap: this.config.inlineCap,
        maxPromptChars: this.config.maxPromptChars,
      }, reelDir);
      const req: LaunchRequest = {
        stageId: def.id, agent, round: st.round, model,
        name: `${s.reelId} ${def.id} r${st.round}`,
        promptText: readFileSync(promptPath, "utf8"), promptPath,
        reelDir, cwd: this.deps.repoRoot, outputs: outs,
        provider: providerInfo.provider, paseoProvider: providerInfo.provider, variant: providerInfo.variant,
      };
      st.reviewerModels[agent] = model;
      st.reviewerProviders ??= {};
      if (providerInfo.provider) st.reviewerProviders[agent] = providerInfo.provider;
      if (pick) st.routerPick = pick;
      if (this.deps.launcher instanceof ManualLauncher) this.deps.launcher.prepare(req);
      else await this.deps.launcher.launch(req);
      if (!firstPath) { firstPath = promptPath; firstReq = req; }
    }
    throw new ManualLaunchError(firstPath || reelDirOf(this.deps.contentRoot, s.reelId), firstReq as unknown as LaunchRequest);
  }

  private async runGates(s: PipelineState, def: StageDef): Promise<void> {
    if (this.deps.launcher.isFake) { // tests: no shell; the S8 1-request check below still applies
      if (def.id === "S8") {
        const p = join(reelDirOf(this.deps.contentRoot, s.reelId), "voice-plan.json");
        const plan = this.readReview(p) as { requests?: number; request_count?: number; requestCount?: number } | null;
        const n = plan?.requests ?? plan?.request_count ?? plan?.requestCount;
        if (n != null && n !== 1) throw new Error(`S8 gate: voice plan must be exactly 1 request, got ${n}`);
      }
      return;
    }
    for (const cmd of fillAll(def.gates, this.vars(s))) await this.shell(cmd, this.vars(s));
  }

  /**
   * Every declared output must exist — and, when `freshAfterMs` is given, must
   * have been written during this attempt (mtime >= start - 2s). A missing or
   * stale output throws the same "missing outputs" error, which routes into the
   * no-output recovery path instead of adopting leftover work.
   */
  private requireOutputs(s: PipelineState, def: StageDef, opts: { freshAfterMs?: number } = {}): void {
    const missing = this.absOutputs(s, def).filter((p) =>
      !existsSync(p) || (opts.freshAfterMs != null && !this.writtenDuringAttempt(p, opts.freshAfterMs)));
    if (missing.length) throw new Error(`${def.id}: missing outputs: ${missing.join(", ")}`);
  }

  // -------------------------------------------------------------------------
  // Tool-stage idempotency: a tool stage whose declared inputs and command are
  // unchanged since its last passing run is reused instead of executed again.
  // Reuse is decided before the S9 quota gate, so a preserved TTS output never
  // spends another voice request. Sidecar format: ./fingerprint.ts.
  // -------------------------------------------------------------------------

  private toolCommands(s: PipelineState, def: StageDef): string[] {
    return fillAll(def.commands ?? [], this.vars(s));
  }

  private toolFingerprintFor(s: PipelineState, def: StageDef) {
    return buildToolFingerprint({
      stage: def.id,
      commands: this.toolCommands(s, def),
      inputs: this.absInputs(s, def),
      reelDir: reelDirOf(this.deps.contentRoot, s.reelId),
      projectRoot: this.roots.projectRoot,
    });
  }

  /** Reuse decision for a tool stage; null means run its command normally. */
  private reusableToolStage(s: PipelineState, def: StageDef): ToolReuse | null {
    if (def.kind !== "tool") return null;
    try {
      return checkToolReuse({
        reelDir: reelDirOf(this.deps.contentRoot, s.reelId),
        projectRoot: this.roots.projectRoot,
        stage: def.id,
        commands: this.toolCommands(s, def),
        inputs: this.absInputs(s, def),
        outputs: this.absOutputs(s, def),
      });
    } catch {
      return null; // an unresolvable path is a normal run/failure, never a reuse
    }
  }

  /** Record the passing run's fingerprint (or clear a stale sidecar if it cannot be computed). */
  private recordToolFingerprint(s: PipelineState, def: StageDef): void {
    const st = s.stages[def.id];
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    const record = this.toolFingerprintFor(s, def);
    st.reused = false;
    if (!record) {
      clearToolFingerprint(reelDir, def.id);
      st.fingerprint = null;
      return;
    }
    try {
      writeToolFingerprint(reelDir, record);
      st.fingerprint = record.fingerprint;
    } catch {
      // A sidecar write must never turn a successful (possibly paid) run into
      // a failed stage: keep the pass, leave no fingerprint, and try again next run.
      st.fingerprint = null;
    }
  }

  /**
   * Mark a tool stage passed without running it. The pipeline ledger gets an
   * entry with `reused: true` (ttsRequests 0), so `status`/`ledger` show the
   * reuse; no scorecard record is appended, because nothing was attempted.
   */
  private markToolReused(s: PipelineState, def: StageDef, reuse: ToolReuse): void {
    const st = s.stages[def.id];
    const now = new Date().toISOString();
    st.status = "passed";
    st.verdict = "REUSED";
    st.error = null;
    st.startedAt = now;
    st.finishedAt = now;
    st.reused = true;
    st.fingerprint = reuse.record.fingerprint;
    st.artifacts = this.absOutputs(s, def);
    // Legacy mtime reuse has no sidecar yet: backfill it so the next run hashes.
    // Best effort: a failed backfill must not undo a valid reuse.
    if (reuse.reason === "legacy") {
      try {
        writeToolFingerprint(reelDirOf(this.deps.contentRoot, s.reelId), reuse.record);
      } catch { /* keep the reuse; the next run falls back to mtimes again */ }
    }
    const entry = newEntry(def.id, st.round, st.model, st.agentId, now, 0);
    entry.reused = true;
    entry.fingerprint = reuse.record.fingerprint;
    s.ledger.push(entry);
    finishEntry(entry);
    this.save(s);
  }

  // -------------------------------------------------------------------------
  // Recovery: bounded fix rounds instead of failing a real run on a fixable
  // problem (a failed gate, no outputs, or a malformed review file).
  // -------------------------------------------------------------------------

  /**
   * Review rounds a stage has spent: every attempt, minus the fix rounds a
   * mechanical gate drove. The review cap is about a model that cannot satisfy
   * reviewers; a gate bounce must not consume it.
   */
  private reviewRounds(st: StageState): number {
    return st.round - (st.gateFixes ?? 0);
  }

  /** Gate stage whose failure an earlier agent stage can fix. */
  private fixOwnerOf(def: StageDef): StageDef | null {
    if (def.fix_owner) {
      const explicit = this.stages.find((d) => d.id === def.fix_owner);
      return explicit && explicit.kind === "agent" ? explicit : null;
    }
    const idx = this.stages.findIndex((d) => d.id === def.id);
    if (idx < 0) return null;
    // The nearest preceding agent stage that names this gate as its review stage.
    for (let i = idx - 1; i >= 0; i--) {
      const cand = this.stages[i];
      if (cand.kind === "agent" && cand.review_stage === def.id) return cand;
    }
    return null;
  }

  private gateFixNote(error: string): string {
    return [
      "Fix only what this failed gate/command reports. Keep every part of your previous work that already passed.",
      "",
      error.trim().slice(0, 2000),
    ].join("\n");
  }

  private reviewSchemaNote(def: StageDef, reviewPath: string): string {
    return [
      `Your previous output was not usable: ${reviewPath} is missing, or is not JSON with a "verdict".`,
      "Write that one file again as valid JSON only (no prose, no markdown fence):",
      `{"stage": "${def.id}", "artifact": "<path>", "reviewer_model": "<your model>", "round": <round>, "scores": {"<criterion>": 0}, "verdict": "PASS" | "REVISE" | "DROP", "line_fixes": [], "defects": [], "summary": "<one line>"}`,
      "Everything else about your review stays the same.",
    ].join("\n");
  }

  /**
   * Launch a reviewer and validate its review file. A missing/stale/invalid
   * review is a recoverable model failure, not a dead reel: retry the same model
   * once with the schema error, then walk the next fallback models. Every retry
   * is logged in the run ledger. Throws only when every attempt still wrote junk.
   * When `attemptStartMs` is set, a review file is accepted only if this attempt
   * wrote it (mtime >= start - 2s); a file left by an earlier round/run counts
   * as no output and never becomes the verdict.
   */
  private async launchReviewerValidated(s: PipelineState, def: StageDef, agent: string,
    cfgKey: string | undefined, outputs: string[], inputPaths: string[],
    opts: { isReview?: boolean; generatorModel?: string | null; initialFix?: string | null; attemptStartMs?: number },
    reviewPath: string): Promise<{ result: LaunchResult; review: ReviewFile }> {
    const tried: string[] = [];
    let lastProviderError: Error | null = null;
    for (let attempt = 0; attempt < MAX_REVIEW_ATTEMPTS; attempt++) {
      const fixNote = attempt === 0 ? (opts.initialFix ?? this.pendingFix) : this.reviewSchemaNote(def, reviewPath);
      if (attempt === 0) this.pendingFix = null;
      let result: LaunchResult;
      try {
        result = await this.launchOne(s, def, agent, cfgKey, outputs, inputPaths, {
          isReview: opts.isReview, generatorModel: opts.generatorModel, fixNote,
          forceModel: attempt === 1 ? tried[0] ?? null : null,
          skipModels: attempt >= 2 ? tried : undefined,
          suffix: attempt === 0 ? "" : `-retry${attempt}`,
        });
      } catch (e) {
        // Provider death (all candidates in launchOne, or the forced same-model
        // retry): not a malformed-review retry and not a graded round — move
        // on to the next attempt/model within this same stage round.
        const msg = e instanceof Error ? e.message : String(e);
        if (e instanceof RateLimitError || isProviderError(msg)) {
          lastProviderError = e instanceof Error ? e : new Error(msg);
          if (e instanceof RateLimitError && e.model) tried.push(e.model);
          continue;
        }
        throw e;
      }
      tried.push(result.model);
      const review = this.freshReview(reviewPath, opts.attemptStartMs);
      if (review?.verdict) return { result, review };
      this.noteRecovery(
        s, def,
        attempt === 0
          ? `review json: missing, stale or invalid; retrying ${result.model} once with the schema error`
          : `review json: still missing, stale or invalid; trying the next fallback model`,
        result.model,
      );
    }
    throw lastProviderError ?? new Error(`${def.id} ${agent}: missing or invalid review.json after ${MAX_REVIEW_ATTEMPTS} attempts`);
  }

  /**
   * Deciding whether one failed attempt can be recovered, and queueing the
   * retry. Returns true when the stage will run again.
   */
  private async recoverStage(s: PipelineState, def: StageDef, opts: { noGrade?: boolean; forceTools?: boolean }): Promise<boolean> {
    const st = s.stages[def.id];
    if (st.status !== "failed") return false;
    const msg = st.error ?? "";

    // Gate stage: feed the gate's exact output to the agent stage that owns it.
    // The gate's own fix budget (MAX_GATE_FIX_ROUNDS), not the owner's review
    // rounds: a contract violation the gate names exactly is still fixable when
    // the owner has already used its review rounds.
    if (def.kind === "gate") {
      const owner = this.fixOwnerOf(def);
      if (!owner) return false;
      const ownerSt = s.stages[owner.id];
      const gateFixes = ownerSt?.gateFixes ?? 0;
      if (!ownerSt || gateFixes >= MAX_GATE_FIX_ROUNDS) return false;
      ownerSt.gateFixes = gateFixes + 1;
      this.noteRecovery(s, def, `gate: ${firstLine(msg)} -> ${owner.id} fix round`, ownerSt.model ?? null,
        { def: owner, attempt: ownerSt.round });
      this.pendingFix = this.gateFixNote(msg);
      s.overall = "running";
      resetFrom(s, owner.id); // keep everything before the owner, rebuild from it
      s.stages[owner.id].round += 1;
      await this.execute(s, this.def(owner.id), opts);
      this.pendingFix = null;
      const ownerAfter = s.stages[owner.id];
      if (ownerAfter.status === "pending" && ownerAfter.error?.startsWith("awaiting manual")) {
        // Manual launcher: the fix prompt is prepared for the user's agent. The
        // gate stays pending and runs after the fixed outputs are adopted.
        s.overall = "running";
        return false;
      }
      if (ownerAfter.status !== "passed") {
        // The owner could not fix it: the gate failure stands.
        s.stages[def.id].status = "failed";
        s.stages[def.id].error = msg;
        s.overall = "failed";
        return false;
      }
      resetFrom(s, def.id); // rerun the gate (and downstream stages) on the fixed input
      s.overall = "running";
      return true;
    }

    if (def.kind !== "agent" || this.reviewRounds(st) >= MAX_ROUNDS) return false;
    const model = st.model;

    // No outputs at all: the model is spent for this run. Grade it low, move to
    // the next alternative, and explore no further on this stage.
    if (/missing outputs/.test(msg)) {
      if (model) {
        this.noOutputModels.add(canonical(model));
        this.noExploreStages.add(def.id);
        try {
          await this.deps.grader.grade({
            model, role: this.roleFor(def.config_key), score: 2,
            difficulty: this.difficultyOf(def.id), note: "no outputs",
          });
        } catch { /* grading never breaks a run */ }
      }
      this.noteRecovery(s, def, "no outputs: trying the next candidate model", model);
      this.pendingFix = "The previous attempt produced none of the required output files. This time write every output listed above, complete.";
      st.round += 1; st.status = "pending"; st.error = null; st.verdict = null;
      s.overall = "running";
      return true;
    }

    // The stage's own gate/command failed: one fix round with the exact output.
    if (/^(command failed:|S\d+[\w]* gate:)/i.test(msg.trim())) {
      this.noteRecovery(s, def, `gate: ${firstLine(msg)}`, model);
      this.pendingFix = this.gateFixNote(msg);
      st.round += 1; st.status = "pending"; st.error = null; st.verdict = null;
      s.overall = "running";
      return true;
    }
    return false;
  }

  /**
   * Run one stage attempt with recovery: a failed gate, missing outputs or a
   * malformed review gets bounded fix rounds (logged in the run ledger) instead
   * of killing the reel. The reel only fails once the rounds are spent.
   */
  private async execute(s: PipelineState, def: StageDef, opts: { noGrade?: boolean; forceTools?: boolean }): Promise<void> {
    for (let guard = 0; guard <= MAX_ROUNDS * 2; guard++) {
      await this.executeAttempt(s, def, opts);
      if (s.stages[def.id].status !== "failed") return;
      if (!(await this.recoverStage(s, def, opts))) return;
    }
  }

  /**
   * Resume a stopped reel.
   *
   * `--from <stage>` resets exactly that stage and everything after it, never an
   * upstream stage (passed, failed or dropped): earlier work is kept, and tool
   * stages among it are reused through their fingerprints. Unknown stage ids are
   * a usage error with no state change.
   *
   * Without `--from`, every failed/running stage is reset to pending. This works
   * whenever a stage is failed, including a run whose overall status is still
   * `running`; a no-op (nothing failed) reports that and changes nothing. A
   * dropped reel still requires an explicit `--from <stage>` so the dropped
   * stage is redone deliberately.
   */
  retry(reelId: string, opts: { from?: string } = {}): { reset: string[]; message: string } {
    const s = this.load(reelId);
    if (s.overall === "passed") return { reset: [], message: `reel ${reelId} already passed; nothing to retry` };
    let reset: string[];
    if (opts.from) {
      if (!s.stageOrder.includes(opts.from)) {
        throw new Error(`unknown stage "${opts.from}" (stages: ${s.stageOrder.join(", ")})`);
      }
      const index = s.stageOrder.indexOf(opts.from);
      resetFrom(s, opts.from);
      reset = s.stageOrder.slice(index);
      s.overall = "running";
    } else {
      if (s.overall === "dropped") {
        const dropped = s.stageOrder.filter((id) => s.stages[id].status === "dropped");
        throw new Error(`reel ${reelId} is dropped; to redo it use retry ${reelId} --from ${dropped[0] ?? "<stage>"}`);
      }
      reset = s.stageOrder.filter((id) => ["failed", "running", "waiting"].includes(s.stages[id].status));
      if (!reset.length) {
        return { reset: [], message: `no failed stage to retry on reel ${reelId} (overall ${s.overall}); nothing changed` };
      }
      for (const id of reset) resetStage(s.stages[id]);
      s.overall = "running";
    }
    s.droppedReason = null;
    // A human retry starts the gate budget over too: otherwise a gate that already
    // bounced its owner MAX_GATE_FIX_ROUNDS times could never route back again.
    for (const id of reset) {
      s.stages[id].gateFixes = 0;
      const owner = this.fixOwnerOf(this.def(id));
      if (owner) s.stages[owner.id].gateFixes = 0;
    }
    this.save(s);
    return { reset, message: `retry: reel ${reelId} reset ${reset.join(", ") || "(nothing)"} to pending; resume with run/next` };
  }

  async runNext(s: PipelineState, opts: { until?: string; noGrade?: boolean; forceTools?: boolean } = {}): Promise<PipelineState> {
    if (isTerminal(s)) return s;
    s.overall = "running";
    const stage = nextPendingStage(s);
    if (!stage) { this.settleOverall(s); this.save(s); return s; }
    if (opts.until && s.stageOrder.indexOf(stage.id) > s.stageOrder.indexOf(opts.until)) return s;
    const def = this.def(stage.id);

    if (def.conditional === "needs-asset" && !s.flags.needsAsset) {
      stage.status = "skipped"; stage.verdict = "SKIPPED"; stage.finishedAt = new Date().toISOString();
      this.save(s);
      return this.runNext(s, opts);
    }
    await this.execute(s, def, opts);
    return s;
  }

  async runAll(s: PipelineState, opts: { until?: string; noGrade?: boolean; forceTools?: boolean } = {}): Promise<PipelineState> {
    for (let i = 0; i < 200 && !isTerminal(s); i++) {
      const before = JSON.stringify(s.stages);
      await this.runNext(s, opts);
      if (s.overall === "waiting-quota" || s.overall === "waiting" || s.overall === "failed" || s.overall === "dropped") break;
      if (nextPendingStage(s)?.error?.startsWith("awaiting manual")) break;
      if (opts.until && s.stageOrder.indexOf(opts.until) >= 0 &&
        ["passed", "skipped"].includes(s.stages[opts.until].status)) break;
      if (JSON.stringify(s.stages) === before) break;
    }
    return s;
  }

  private async executeAttempt(s: PipelineState, def: StageDef, opts: { noGrade?: boolean; forceTools?: boolean }): Promise<void> {
    const st = s.stages[def.id];
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    const fixNote = this.pendingFix;
    this.pendingFix = null;
    // Idempotent tool stages: reuse preserved outputs when the filled command
    // and every declared input still hash the same. This runs before the S9
    // quota gate below, so a reused voice stage spends nothing. A corrective
    // (fix-round) execution, a review defect routed back to this stage, and
    // --force-tools always run the command.
    if (def.kind === "tool" && !opts.forceTools && !fixNote && !st.forceRun) {
      const reuse = this.reusableToolStage(s, def);
      if (reuse) { this.markToolReused(s, def, reuse); return; }
    }
    st.forceRun = false;
    st.status = "running"; st.error = null;
    st.startedAt = new Date().toISOString();
    // Freshness baseline for this attempt: outputs are accepted only when they
    // were written at/after this moment (minus a 2s clock-skew tolerance).
    const attemptStartMs = Date.now();
    if (st.round < 1) st.round = 1;
    this.save(s);
    const entry = newEntry(def.id, st.round, null, null, st.startedAt, def.id === "S9" ? (def.tts_requests ?? 1) : 0);
    s.ledger.push(entry);
    try {
      // Quota gate (S9 refuses before spending anything).
      if (def.id === "S9") {
        const q = loadQuota(this.deps.contentRoot, this.config.ttsDailyLimit);
        if (!canSpend(q, def.tts_requests ?? 1)) {
          st.status = "waiting-quota"; st.error = `daily voice budget spent (${q.used}/${q.limit})`;
          s.overall = "waiting-quota"; entry.ttsRequests = 0;
          finishEntry(entry); this.save(s); return;
        }
      }

      if (def.kind === "gate") {
        // Pack-declared contract checks first: they name the exact mismatch, so
        // the fix round is cheap and the shell gates are not asked to guess.
        if (def.contract === "script-defaults") {
          const packDefaults = packScriptDefaults(packDirOf(this.roots, s.pack));
          const check = checkScriptDefaults(join(reelDir, "script.json"), packDefaults, s.pack);
          if (!check.ok) throw new Error(`S6g contract: ${check.message}`);
        }
        await this.runGates(s, def);
        let verdict = "PASS";
        // The prop-artist trigger: parsed from script.json `needs_asset[]` and
        // the scene director's own prop-artist defects, never from a string
        // sniff. A gate that runs before the conditional stage owns this flag.
        const conditionalIdx = this.stages.findIndex((d) => d.conditional === "needs-asset");
        const gateIdx = this.stages.findIndex((d) => d.id === def.id);
        if (conditionalIdx >= 0 && gateIdx >= 0 && gateIdx < conditionalIdx) {
          const needs: NeedsAssetResult = readNeedsAsset(reelDir);
          s.flags.needsAsset = needs.needsAsset;
          s.flags.needsAssetItems = needs.items;
          if (needs.needsAsset) verdict = "NEEDS-ASSET";
        }
        const reviewPath = join(reelDir, "reviews", `${def.id}.json`);
        writeFileSync(reviewPath, JSON.stringify({
          stage: def.id, artifact: join(reelDir, "script.json"), reviewer_model: "mechanical-gates",
          round: st.round, scores: {}, verdict, line_fixes: [], defects: [],
          tokens: { input: null, output: null, total: null }, cost: null,
          created_at: new Date().toISOString().slice(0, 10), summary: `mechanical gates ${verdict.toLowerCase()}`,
        }, null, 2) + "\n");
        st.reviewPath = reviewPath; st.verdict = verdict; st.status = "passed";
        entry.model = "mechanical-gates";
      } else if (def.kind === "tool") {
        const pick = await this.pickFor(def.config_key, `${s.reelId} ${def.id}`);
        const toolCandidates = this.candidates(def.config_key, "", pick, {});
        this.requireVisionCandidates(def, def.config_key, toolCandidates, pick);
        st.model = toolCandidates[0] ?? null;
        if (st.model) {
          const info = providerForModel(pick, st.model);
          st.provider = info.provider ?? null;
          st.variant = info.variant ?? null;
          if (pick) st.routerPick = pick;
        }
        if (!(this.deps.launcher instanceof FakeLauncher) && !this.deps.launcher.isFake) {
          for (const cmd of def.commands ?? []) await this.shell(cmd, this.vars(s));
        } else {
          const info = st.model ? providerForModel(pick, st.model) : {};
          const r = await this.deps.launcher.launch({
            stageId: def.id, agent: def.tool ?? def.id, round: st.round, model: st.model ?? "fake",
            name: `${s.reelId} ${def.id} r${st.round}`, promptText: "", promptPath: "",
            reelDir, cwd: this.deps.repoRoot, outputs: this.absOutputs(s, def),
            provider: info.provider, paseoProvider: info.provider, variant: info.variant,
          });
          entry.tokens = r.tokens;
          entry.costUsd = r.costUsd ?? null;
        }
        if (def.id === "S9") recordSpend(this.deps.contentRoot, this.config.ttsDailyLimit, def.tts_requests ?? 1);
        await this.runGates(s, def);
        this.requireOutputs(s, def);
        const reviewPath = join(reelDir, "reviews", `${def.config_key ?? def.id}.json`);
        writeFileSync(reviewPath, JSON.stringify({
          stage: def.id, artifact: reelDir, reviewer_model: st.model, round: st.round, scores: {},
          verdict: "PASS", line_fixes: [], defects: [], tokens: { input: null, output: null, total: null },
          cost: null, created_at: new Date().toISOString().slice(0, 10), summary: "tool stage completed",
        }, null, 2) + "\n");
        st.reviewPath = reviewPath; st.verdict = "PASS"; st.status = "passed";
        st.artifacts = this.absOutputs(s, def);
        this.recordToolFingerprint(s, def);
      } else if (def.kind === "panel") {
        const generatorModel = s.stages.S4.model;
        const inputs = this.absInputs(s, def);
        const reviews: { agent: string; review: ReviewFile }[] = [];
        // A fix round (gate output / schema error) always works, it never adopts.
        const stageDone = this.manualStageDone(s, def) && !fixNote && !st.needsRework;
        if (this.isManual && !stageDone) {
          await this.prepareManualPanel(s, def, inputs, fixNote); // always throws ManualLaunchError
        }
        // A launched attempt starts clean: reviewer files left over from an
        // earlier round/run are moved aside first, so the verdict can only be
        // read from files the reviewers wrote during this attempt.
        if (!this.isManual) this.stashStaleOutputs(s, def);
        for (const agent of def.agents ?? []) {
          const outs = this.absOutputs(s, def).filter((p) => p.endsWith(`${agent}.json`) ||
            (agent === "review-listener" && p.endsWith("comprehension.md")));
          const reviewPath = join(reelDir, "reviews", `${agent}.json`);
          const before = this.readReview(reviewPath);
          let rev = before;
          if (!stageDone || !before?.verdict) {
            const { result: r, review } = await this.launchReviewerValidated(s, def, agent, agent, outs, inputs,
              {
                isReview: true, generatorModel, attemptStartMs,
                initialFix: fixNote ?? (stageDone ? this.reviewSchemaNote(def, reviewPath) : null),
              },
              reviewPath);
            rev = review;
            entry.model = entry.model ?? r.model; entry.agentId = r.agentId;
            if (entry.tokens.input == null && entry.tokens.output == null) {
              entry.tokens = r.tokens;
              entry.costUsd = r.costUsd ?? null;
            }
          }
          if (!rev?.verdict) throw new Error(`${def.id} ${agent}: missing or invalid review.json`);
          reviews.push({ agent, review: rev });
        }
        const verdict = reviews.some((r) => r.review.verdict === "DROP") ? "DROP"
          : reviews.some((r) => r.review.verdict === "REVISE") ? "REVISE" : "PASS";
        const listener = reviews.find((r) => r.agent === "review-listener")?.review;
        st.verdict = verdict; st.reviewPath = join(reelDir, "reviews", "review-listener.json");
        await this.grade(s, "S4", verdict, listener?.scores, `${s.reelId} S5 ${verdict} (S4 script)`, !!opts.noGrade);
        // Record before the round counters move: `attempt` must be the round that produced the script.
        this.recordPanel(s, def, st, entry, reviews, verdict);
        if (verdict === "PASS") {
          st.status = "passed"; s.feedback = null;
        } else if (verdict === "DROP" || this.reviewRounds(st) >= MAX_ROUNDS) {
          st.status = "dropped"; s.stages.S4.status = "dropped"; s.overall = "dropped";
          const fixes = reviews.flatMap((r) => r.review.line_fixes ?? []);
          const defects = reviews.flatMap((r) => r.review.defects ?? []);
          this.writeDropSummary(s, def.id,
            verdict === "DROP" ? "panel reviewer returned DROP" : `REVISE after ${MAX_ROUNDS} rounds`,
            fixes.length ? fixes : defects.length ? defects : [`panel verdict ${verdict}`],
            s.stages.S4?.model ?? null);
        } else {
          st.status = "revise";
          // A blocking defect that names an EARLIER stage in this reel's graph
          // is routed there, not to the default fix owner: rewriting the script
          // on top of a defective story/source stage would leave the defect in
          // place. The earliest such stage wins; rounds and reset semantics are
          // the same as `retry --from`.
          const defects = reviews.flatMap((r) => r.review.defects ?? []);
          const defaultOwner = this.fixOwnerOf(def)?.id ?? "S4";
          const panelIdx = s.stageOrder.indexOf(def.id);
          const defaultIdx = s.stageOrder.indexOf(defaultOwner);
          let routeTo: string | null = null;
          for (const d of defects) {
            if (d.severity !== "blocking" || !d.owning_stage) continue;
            const i = s.stageOrder.indexOf(d.owning_stage);
            if (i < 0 || i >= panelIdx) continue;
            if (defaultIdx >= 0 && i >= defaultIdx) continue; // default owner or later: unchanged path
            if (routeTo === null || i < s.stageOrder.indexOf(routeTo)) routeTo = d.owning_stage;
          }
          if (routeTo) {
            s.feedback = defects;
            await this.grade(s, routeTo, "REVISE", listener?.scores,
              `${s.reelId} ${def.id} REVISE -> ${routeTo}`, !!opts.noGrade);
            this.recordRouteBack(s, routeTo, { verdict: "REVISE", defects },
              `${def.id} blocking defect routed to ${routeTo}`);
            resetFrom(s, routeTo);
            s.stages[routeTo].needsRework = true;
            for (const id of s.stageOrder.slice(s.stageOrder.indexOf(routeTo))) s.stages[id].round += 1;
          } else {
            s.feedback = reviews.flatMap((r) => r.review.line_fixes ?? []);
            const s4 = s.stages.S4;
            s4.status = "pending"; s4.round += 1; s4.verdict = null;
            // The script must be rewritten, not adopted: the old file still exists.
            s4.needsRework = true;
            st.round += 1;
          }
          st.status = "pending"; st.verdict = null;
        }
      } else { // agent
        const agent = def.agent!;
        const inputs = this.absInputs(s, def);
        const outputs = this.absOutputs(s, def);
        const generatorStage = def.generator_stage ?? (def.id === "S12" ? "S11" : null);
        const isReview = def.id === "S12" || Boolean(def.generator_stage);
        const generatorModel = generatorStage ? (s.stages[generatorStage]?.model ?? null) : null;
        const ownReviewPath = join(reelDir, def.id === "S12" ? "reel-review.json" : `reviews/${agent}.json`);
        // A fix round (gate output / schema error) always works, it never adopts.
        const adopt = this.manualStageDone(s, def) && !fixNote && !st.needsRework;
        const needsWork = !adopt || (isReview && !this.readReview(ownReviewPath)?.verdict);
        if (needsWork) {
          st.needsRework = false;
          // A launched attempt starts clean: outputs left over from an earlier
          // round/run are moved aside first, so a launch that writes nothing
          // takes the no-output recovery path instead of adopting stale work.
          if (!this.isManual) this.stashStaleOutputs(s, def);
          if (isReview) {
            // Reviewer output gets its own retry path (same model once, then
            // fallbacks) instead of failing the reel on one malformed file.
            const { result: r } = await this.launchReviewerValidated(s, def, agent, def.config_key, outputs, inputs,
              {
                isReview, generatorModel, attemptStartMs,
                initialFix: fixNote ?? (adopt ? this.reviewSchemaNote(def, ownReviewPath) : null),
              },
              ownReviewPath);
            entry.model = r.model; entry.agentId = r.agentId; entry.tokens = r.tokens;
            entry.costUsd = r.costUsd ?? null;
          } else {
            const r = await this.launchOne(s, def, agent, def.config_key, outputs, inputs,
              { isReview, generatorModel, fixNote });
            entry.model = r.model; entry.agentId = r.agentId; entry.tokens = r.tokens;
            entry.costUsd = r.costUsd ?? null;
          }
        }
        await this.runGates(s, def);
        // Gates may produce outputs of their own (e.g. S12a's render:cover), so
        // the freshness check runs after them: a launched attempt accepts only
        // files written during it, never leftovers the stash could not move.
        this.requireOutputs(s, def,
          needsWork && !this.isManual ? { freshAfterMs: attemptStartMs } : {});
        st.artifacts = outputs;

        if (def.id === "S12") {
          const rev = this.readReview(join(reelDir, "reel-review.json"));
          if (!rev?.verdict) throw new Error("S12: missing or invalid reel-review.json");
          const verdict = rev.verdict.toUpperCase();
          st.reviewPath = join(reelDir, "reel-review.json");
          if (verdict === "PASS") {
            st.verdict = "PASS"; st.status = "passed";
            await this.grade(s, "S11", "PASS", rev.scores, `${s.reelId} S12 PASS`, !!opts.noGrade);
          } else if (this.reviewRounds(st) >= MAX_ROUNDS) {
            st.verdict = verdict; st.status = "dropped"; s.overall = "dropped";
            const blocking = (rev.defects ?? []).filter((d) => d.severity === "blocking");
            this.writeDropSummary(s, def.id, `S12 ${verdict} after ${MAX_ROUNDS} review rounds`, blocking,
              s.stages.S11?.model ?? st.model ?? null);
          } else {
            const defect = (rev.defects ?? []).find((d) => d.severity === "blocking" && d.owning_stage &&
              s.stageOrder.includes(d.owning_stage) && d.owning_stage !== "S12");
            if (!defect?.owning_stage) throw new Error(`S12 verdict ${verdict} without a routable blocking defect`);
            const owner = defect.owning_stage;
            await this.grade(s, owner, "REVISE", rev.scores, `${s.reelId} S12 defect -> ${owner}`, !!opts.noGrade);
            this.recordRouteBack(s, owner, rev, `S12 blocking defect routed to ${owner}`);
            resetFrom(s, owner);
            // A review sent its own output back: run it again even when its tool
            // fingerprint matches, otherwise the same defective artifact returns.
            s.stages[owner].forceRun = true;
            s.stages[owner].needsRework = true;
            for (const id of s.stageOrder.slice(s.stageOrder.indexOf(owner))) s.stages[id].round += 1;
            s.feedback = rev.defects;
          }
        } else {
          const ownReview = this.readReview(ownReviewPath);
          const rawVerdict = (ownReview?.verdict ?? "PASS").toUpperCase();
          // FAIL is accepted as an alias of REVISE (a gate either passed or did not).
          const v = rawVerdict === "FAIL" ? "REVISE" : rawVerdict;
          st.reviewPath = ownReviewPath;
          st.verdict = v;
          if (v === "DROP") {
            st.status = "dropped"; s.overall = "dropped";
            this.writeDropSummary(s, def.id, `${agent} returned DROP`,
              ownReview?.line_fixes ?? ownReview?.defects ?? []);
          } else if (def.generator_stage && (v === "REVISE" || v === "FAIL")) {
            // A review stage that gates its generator (e.g. the story
            // comprehension check) sends the work back to that stage instead
            // of passing a defective artifact downstream.
            const owner = def.generator_stage;
            if (!s.stageOrder.includes(owner)) throw new Error(`${def.id}: generator_stage "${owner}" is not in the stage graph`);
            if (this.reviewRounds(st) >= MAX_ROUNDS) {
              st.status = "dropped"; s.overall = "dropped";
              this.writeDropSummary(s, def.id, `${def.id} ${v} after ${MAX_ROUNDS} rounds`,
                ownReview?.line_fixes ?? ownReview?.defects ?? [], st.model);
            } else {
              await this.grade(s, owner, "REVISE", ownReview?.scores, `${s.reelId} ${def.id} ${v} -> ${owner}`, !!opts.noGrade);
              this.recordRouteBack(s, owner, ownReview ?? {}, `${def.id} ${v} routed to ${owner}`);
              resetFrom(s, owner);
              for (const id of s.stageOrder.slice(s.stageOrder.indexOf(owner))) s.stages[id].round += 1;
              s.stages[owner].needsRework = true;
              s.feedback = ownReview?.line_fixes ?? ownReview?.defects ?? null;
            }
          } else st.status = "passed";
        }
      }
      entry.model = entry.model ?? st.model;
      entry.agentId = entry.agentId ?? st.agentId;
    } catch (e) {
      if (e instanceof VisionUnavailableError && e.fallback === "manual") {
        // vision_fallback: manual — pause for a human vision review instead of
        // running a text model or failing the reel.
        st.status = "pending";
        st.error = `awaiting manual vision review: ${e.message} (vision_fallback: manual; run this stage with a vision-capable model or by hand, then re-run next/run)`;
        s.overall = "running";
        entry.model = entry.model ?? st.model;
        entry.agentId = entry.agentId ?? st.agentId;
      } else if (e instanceof TempFailError) {
        // EX_TEMPFAIL: hold the stage, keep everything passed, resume later.
        // Not a failure and not a rework round: the work never started or was
        // interrupted by a temporary external condition.
        st.status = "waiting";
        st.error = `held: ${e.message}`;
        s.overall = "waiting";
        entry.model = entry.model ?? st.model;
        entry.agentId = entry.agentId ?? st.agentId;
      } else if (e instanceof ManualLaunchError) {
        // Manual launcher: prompt is prepared; the user's agent does the work.
        // Leave the stage pending (same round) so the next run adopts its outputs.
        st.status = "pending";
        st.error = `awaiting manual agent run: ${e.promptPath}`;
        s.overall = "running";
        entry.model = entry.model ?? st.model;
        entry.agentId = entry.agentId ?? st.agentId;
      } else {
        st.status = "failed";
        st.error = e instanceof Error ? e.message : String(e);
        s.overall = "failed";
      }
    }
    st.finishedAt = new Date().toISOString();
    finishEntry(entry);
    // Run ledger: one attempt record per finished stage (panel + S4 handled above).
    await this.recordStageAttempt(s, def, st, entry);
    this.settleOverall(s);
    this.save(s);
  }

  /**
   * Manual workflow helper: prepare (or adopt the finished outputs of) the next
   * agent/panel stage without running tool or gate stages. Requires the manual
   * launcher; the CLI `prepare` command wires that up regardless of config.
   */
  async prepareNext(s: PipelineState): Promise<{ prepared: boolean; stageId: string | null; message: string }> {
    if (isTerminal(s)) return { prepared: false, stageId: null, message: `reel ${s.reelId} is ${s.overall}` };
    const stage = nextPendingStage(s);
    if (!stage) return { prepared: false, stageId: null, message: `no pending stage for reel ${s.reelId}` };
    const def = this.def(stage.id);
    if (def.kind === "tool" || def.kind === "gate") {
      const cmds = [...(def.commands ?? []), ...(def.gates ?? [])].join(" ; ") || "(no shell commands)";
      return { prepared: false, stageId: def.id, message: `next stage ${def.id} is a ${def.kind} stage; run it with the pipeline run/next command. commands: ${cmds}` };
    }
    await this.runNext(s, {});
    const after = s.stages[stage.id];
    if (after.error?.startsWith("awaiting manual")) {
      return { prepared: true, stageId: stage.id, message: after.error };
    }
    return { prepared: false, stageId: stage.id, message: `stage ${stage.id} ${after.status}` };
  }

  /**
   * Dry-run plan: stage, agent/tool, resolved model(s), the pick reason, gates.
   * No execution and no launching, but model resolution uses the configured
   * resolver exactly like a real run (a router pick is read-only), and review
   * stages are checked against the generator model the plan itself resolves —
   * so a fresh reel can never show a generator as its own reviewer.
   */
  async dryRunPlan(s: PipelineState, opts: { forceTools?: boolean } = {}): Promise<string[]> {
    const mode = this.usesRouter ? "config + external router" : "local selection policy + config";
    const lines: string[] = [`Plan for reel ${s.reelId} (pack ${s.pack}, concept ${s.conceptPath})`, `Launcher: ${this.deps.launcher.kind} (model resolution: ${mode})`];
    const pickCache = new Map<string, RouterPick | null>();
    const pickCached = async (key: string, cfgKey: string | undefined, summary: string): Promise<RouterPick | null> => {
      const cacheKey = `${key}:${cfgKey ?? ""}`;
      if (!pickCache.has(cacheKey)) pickCache.set(cacheKey, await this.pickFor(cfgKey, summary));
      return pickCache.get(cacheKey) ?? null;
    };
    interface Planned { pick: RouterPick | null; candidates: string[]; model: string | null; sel: SelectionResult | null }
    const plannedCache = new Map<string, Planned>();
    const plannedFor = async (def: StageDef): Promise<Planned> => {
      const cached = plannedCache.get(def.id);
      if (cached) return cached;
      const st = s.stages[def.id];
      const pick = await pickCached(def.id, def.config_key, `${s.reelId} ${def.id}`);
      const generatorStage = def.generator_stage ?? (def.id === "S12" ? "S11" : null);
      let generatorModel: string | null = null;
      if (generatorStage) {
        generatorModel = s.stages[generatorStage]?.model ?? null;
        if (!generatorModel) {
          const genDef = this.stages.find((d) => d.id === generatorStage);
          if (genDef) generatorModel = (await plannedFor(genDef)).model;
        }
      }
      const isReview = def.id === "S12" || Boolean(def.generator_stage);
      const candidates = this.candidates(def.config_key, "", pick, { isReview, generatorModel });
      const sel = this.rankCandidates(def.id, def.config_key, candidates, {
        reel: s.reelId, round: st?.round ?? 1, generatorModel, routerPick: pick,
      });
      const planned: Planned = { pick, candidates, sel, model: sel?.model ?? candidates[0] ?? null };
      plannedCache.set(def.id, planned);
      return planned;
    };
    const providerSuffix = (pick: RouterPick | null, model: string | null): string => {
      if (!model) return "";
      const info = providerForModel(pick, model);
      return `${info.provider ? ` provider=${info.provider}` : ""}${info.variant ? ` variant=${info.variant}` : ""}`;
    };
    const modelDisplay = (def: StageDef, cfgKey: string | undefined, planned: Planned): string => {
      if (planned.model) return planned.model;
      return this.needsVision(def, cfgKey) ? "(no vision model available)" : "(none)";
    };
    // The generator model the plan itself would use for the script, so panel
    // reviewers are filtered against the real plan, not an empty state.
    const s4Def = this.stages.find((d) => d.id === "S4");
    const plannedS4 = s4Def ? (await plannedFor(s4Def)).model : null;
    for (const def of this.stages) {
      // Tolerate reel states created before a stage existed (e.g. pre-S12a).
      const st = s.stages[def.id] ?? ({ status: "pending (not in saved state)", round: 1 } as StageState);
      if (def.kind === "panel") {
        for (const agent of def.agents ?? []) {
          const pick = await pickCached(`${def.id}:${agent}`, agent, `${s.reelId} ${def.id} ${agent}`);
          const gen = s.stages.S4?.model ?? plannedS4 ?? this.agents.stages["script-writer"]?.primary ?? null;
          const c = this.candidates(agent, "", pick, { isReview: true, generatorModel: gen });
          const sel = this.rankCandidates(def.id, agent, c, { reel: s.reelId, agent, round: st.round, generatorModel: gen, routerPick: pick });
          const model = sel?.model ?? c[0] ?? null;
          lines.push(`${def.id} ${agent} [review] model=${modelDisplay(def, agent, { pick, candidates: c, sel, model })}${providerSuffix(pick, model)} status=${st.status} round=${st.round}`);
          if (model && gen && sameModel(model, gen)) lines.push(`  WARNING: reviewer model equals generator model (${gen})`);
          if (sel) lines.push(`  pick: ${sel.reason}`);
        }
      } else if (def.kind === "agent") {
        const planned = await plannedFor(def);
        const generatorStage = def.generator_stage ?? (def.id === "S12" ? "S11" : null);
        const genDef = generatorStage ? this.stages.find((d) => d.id === generatorStage) : undefined;
        const gen = generatorStage ? (s.stages[generatorStage]?.model ?? (genDef ? (await plannedFor(genDef)).model : null)) : null;
        const gates = fillAll(def.gates, this.vars(s));
        lines.push(`${def.id} ${def.agent} [agent] model=${modelDisplay(def, def.config_key, planned)}${providerSuffix(planned.pick, planned.model)} status=${st.status} round=${st.round} outputs=${def.outputs.join(",")}${gates.length ? ` gates=${gates.join(" ; ")}` : ""}`);
        if (planned.model && gen && sameModel(planned.model, gen)) lines.push(`  WARNING: reviewer model equals generator model (${gen})`);
        if (planned.sel) lines.push(`  pick: ${planned.sel.reason}`);
      } else if (def.kind === "gate") {
        lines.push(`${def.id} [gate] gates=${fillAll(def.gates, this.vars(s)).join(" ; ")} status=${st.status}`);
      } else {
        const planned = await plannedFor(def);
        const reuse = opts.forceTools ? null : this.reusableToolStage(s, def);
        const reuseLabel = opts.forceTools ? "forced" : reuse ? `yes(${reuse.reason})` : "no";
        lines.push(`${def.id} [tool:${def.tool ?? ""}] model=${modelDisplay(def, def.config_key, planned)}${providerSuffix(planned.pick, planned.model)} status=${st.status} reuse=${reuseLabel} commands=${fillAll(def.commands, this.vars(s)).join(" ; ")}`);
      }
      if (def.conditional) lines.push(`  (conditional: runs only if S6g reports NEEDS-ASSET; currently needsAsset=${s.flags.needsAsset})`);
    }
    for (const d of this.disabledOptionalStages) {
      lines.push(`${d.id} [optional, not enabled] (enable with --enable-stage ${d.id} or engine-config optionalStages)`);
    }
    lines.push(`Overall: ${s.overall}`);
    return lines;
  }
}

export { sameModel };
