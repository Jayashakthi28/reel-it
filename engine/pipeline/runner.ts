// The runner: resumable per-reel state machine over stages.yaml.
// Transitions: S5 REVISE -> back to S4 (max 3 rounds, then DROPPED);
// S12 blocking defects -> reset from the owning stage onward; S6g may flag
// NEEDS-ASSET, which un-skips S7; S9 is refused while the daily quota is spent.
//
// Launcher adapters (launcher.ts / runtime.ts) decide how agent stages run:
// manual prepares a prompt and stops for the user's own agent to do the work;
// the following run picks the finished outputs up and moves on.
import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { normalizeEngineConfig, type EngineConfig } from "./config.ts";
import { finishEntry, newEntry } from "./ledger.ts";
import {
  FakeLauncher, ManualLauncher, ManualLaunchError, RateLimitError,
  type Launcher, type LaunchRequest, type LaunchResult,
} from "./launcher.ts";
import {
  loadAgentsConfig, resolveCandidates, routerHealthDown, sameModel, verdictToScore,
  type AgentsConfig, type Grader, type ModelResolver, type RouterPick,
} from "./models.ts";
import { packDirOf, resolveRoots, type EngineRoots } from "./paths.ts";
import { writePrompt } from "./prompt.ts";
import { canSpend, loadQuota, recordSpend } from "./quota.ts";
import {
  isTerminal, loadState, nextPendingStage, resetFrom, saveState, SLUG_RE,
  initState, reelDirOf, type LedgerEntry, type PipelineState, type StageState,
} from "./state.ts";
import { fillAll, loadStages, type StageDef } from "./stages.ts";
import { appendRecord, buildRecord, classifyError, readRecords } from "../scorecard/ledger.ts";
import { selectModel, type SelectionResult } from "../scorecard/policy.ts";
import { loadPriceTable, type PriceTable } from "../scorecard/prices.ts";
import { difficultyFor, loadPolicyConfig, type PolicyConfig } from "../scorecard/selection-config.ts";
import type { Difficulty, ErrorKind, RunRecord, RunVerdict } from "../scorecard/types.ts";

const execFileP = promisify(execFile);
const MAX_ROUNDS = 3;

/** Engine configuration as seen by the runner (all fields optional on input). */
export interface PipelineConfig {
  routerCli?: string; paseoBin?: string; ttsDailyLimit?: number;
  launcher?: EngineConfig["launcher"] | string;
  command?: string[] | string;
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
  agents: AgentsConfig;
  private difficultyByStage = new Map<string, string>();
  private scorecardRecords: RunRecord[] | null = null;
  private policyCache: PolicyConfig | null = null;
  private priceCache: PriceTable | null | undefined = undefined;

  constructor(deps: RunnerDeps) {
    this.roots = deps.roots ?? resolveRoots({
      pluginRoot: deps.pluginRoot ?? deps.repoRoot,
      projectRoot: deps.projectRoot ?? deps.repoRoot,
      contentRoot: deps.contentRoot,
      skillsDir: deps.skillsDir,
      packsDir: deps.packsDir,
      pipelineDir: deps.pipelineDir,
      agentsConfigPath: deps.agentsConfigPath,
    });
    this.config = normalizeEngineConfig(deps.config ?? {});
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
    this.stages = loadStages(this.roots.pipelineDir);
    this.agents = loadAgentsConfig(this.roots);
  }

  newReel(pack: string, reelId: string, conceptPath: string): PipelineState {
    if (!SLUG_RE.test(pack)) throw new Error(`invalid pack id "${pack}"`);
    if (!SLUG_RE.test(reelId)) throw new Error(`invalid reel id "${reelId}" (use lowercase letters, digits, hyphens)`);
    const s = initState({
      pack, reelId, conceptPath, contentRoot: this.deps.contentRoot,
      stageOrder: this.stages.map((d) => d.id),
    });
    saveState(this.deps.contentRoot, s);
    return s;
  }

  load(reelId: string): PipelineState { return loadState(this.deps.contentRoot, reelId); }
  private save(s: PipelineState): void { saveState(this.deps.contentRoot, s); }
  private def(id: string): StageDef { const d = this.stages.find((x) => x.id === id); if (!d) throw new Error(`unknown stage ${id}`); return d; }
  private vars(s: PipelineState): Record<string, string> {
    const { pluginRoot, projectRoot, contentRoot, skillsDir } = this.roots;
    return {
      reel: s.reelId, pack: s.pack, reelDir: reelDirOf(this.deps.contentRoot, s.reelId),
      contentRoot: this.deps.contentRoot, repoRoot: projectRoot, concept: s.conceptPath,
      projectRoot, pluginRoot, skillsDir,
      packDir: packDirOf(this.roots, s.pack),
      toolsDir: join(pluginRoot, "tools"),
      ttsDir: join(pluginRoot, "tools", "tts"),
      videoDir: join(pluginRoot, "templates", "remotion-project"),
      engineDir: join(pluginRoot, "engine"),
    };
  }
  private absOutputs(s: PipelineState, def: StageDef): string[] {
    return fillAll(def.outputs, this.vars(s)).map((o) => join(reelDirOf(this.deps.contentRoot, s.reelId), o));
  }
  private readReview(path: string): ReviewFile | null {
    try { return JSON.parse(readFileSync(path, "utf8")) as ReviewFile; } catch { return null; }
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
    return selectModel({
      candidates, role: this.roleFor(cfgKey), stage,
      reel: opts.reel, agent: opts.agent, round: opts.round ?? 1, difficulty: opts.difficulty,
      generatorModel: opts.generatorModel ?? null,
      records: this.records(), config: this.policy(), prices: this.prices(),
    });
  }

  /** Append one attempt record (JSONL). Never throws: a scorecard must not break a run. */
  private appendScorecard(input: {
    reel: string; pack: string; stage: string; role: string; model: string; attempt: number;
    verdict: RunVerdict; reviewVerdict?: string | null; reviewerScore?: number | null;
    tokens?: LaunchResult["tokens"] | null; wallSec?: number;
    errorKind?: ErrorKind | null; error?: string | null; note?: string | null; launcher?: string;
  }): void {
    if (this.config.scorecard === false) return;
    try {
      const record = buildRecord({
        ...input,
        difficulty: this.difficultyOf(input.stage),
        launcher: input.launcher ?? this.deps.launcher.kind,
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
    if (def.kind === "gate" || def.kind === "panel") return;
    if (def.id === "S4") return; // recorded by the S5 panel, whose verdict is the real gate
    // S12 runs as a review stage: its model lives in reviewerModels, not stage.model.
    const model = st.model ?? Object.values(st.reviewerModels)[0] ?? null;
    if (!model || model === "mechanical-gates") return;
    if (!["passed", "dropped", "failed", "waiting-quota"].includes(st.status)) return;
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
      wallSec: entry.wallClockSec,
      errorKind: this.errorKindOf(st),
      error: st.status === "failed" || st.status === "waiting-quota" ? st.error : null,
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

  private async shell(cmd: string, vars: Record<string, string>): Promise<void> {
    const filled = cmd.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? "");
    try {
      await execFileP("sh", ["-c", filled], { cwd: this.deps.repoRoot, timeout: 30 * 60_000, maxBuffer: 16 * 1024 * 1024 });
    } catch (e) {
      const x = e as { stdout?: string; stderr?: string; message?: string };
      throw new Error(`command failed: ${filled}\n${(x.stderr ?? x.stdout ?? x.message ?? String(e)).slice(0, 800)}`);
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
    outputs: string[], inputPaths: string[], opts: { isReview?: boolean; generatorModel?: string | null }): Promise<LaunchResult> {
    const st = s.stages[def.id];
    const pick = await this.pickFor(cfgKey, `${s.reelId} ${def.id} ${agent}`);
    const candidates = this.candidates(cfgKey, "", pick, opts);
    if (!candidates.length) throw new Error(`${def.id} ${agent}: no usable model candidate (avoid list / reviewer==generator filter removed all)`);
    // The selection policy reorders config candidates unless a router already owns the pick.
    const ranked = this.rankCandidates(def.id, cfgKey, candidates, {
      reel: s.reelId, agent, round: st.round, generatorModel: opts.generatorModel, routerPick: pick,
    });
    const chain = ranked && ranked.order.length ? ranked.order : candidates;
    let lastErr: Error | null = null;
    for (const model of chain) {
      const req: LaunchRequest = {
        stageId: def.id, agent, round: st.round, model,
        name: `${s.reelId} ${def.id} r${st.round}`,
        promptText: "", promptPath: "", reelDir: reelDirOf(this.deps.contentRoot, s.reelId),
        cwd: this.deps.repoRoot, outputs,
      };
      const promptPath = writePrompt({
        roots: this.roots, skillsDir: this.roots.skillsDir, packDir: packDirOf(this.roots, s.pack),
        pack: s.pack, reelId: s.reelId, stageId: def.id, agent,
        round: st.round, model, inputs: inputPaths, outputs,
        feedback: st.round > 1 ? s.feedback : null,
      }, req.reelDir);
      req.promptPath = promptPath;
      req.promptText = readFileSync(promptPath, "utf8");
      try {
        const r = await this.deps.launcher.launch(req);
        if (opts.isReview) st.reviewerModels[agent] = r.model; else st.model = r.model;
        st.agentId = r.agentId;
        return r;
      } catch (e) {
        if (e instanceof ManualLaunchError) {
          // Record the assigned model so status shows what the prompt asked for.
          if (opts.isReview) st.reviewerModels[agent] = model; else st.model = model;
          st.agentId = `manual-${def.id}-r${st.round}`;
          throw e;
        }
        if (e instanceof RateLimitError) {
          lastErr = e;
          this.appendScorecard({
            reel: s.reelId, pack: s.pack, stage: def.id, role: this.roleFor(cfgKey),
            model, attempt: st.round, verdict: "error",
            errorKind: classifyError(e.message) ?? "rate-limit", error: e.message,
            wallSec: 0, note: `${agent} fell back to the next candidate`,
          });
          if (this.config.routerCli && existsSync(this.config.routerCli)) await routerHealthDown(this.config.routerCli, model, e.message.slice(0, 200));
          continue;
        }
        throw e;
      }
    }
    throw lastErr ?? new Error(`${def.id} ${agent}: all model candidates exhausted`);
  }

  private get isManual(): boolean { return this.deps.launcher.kind === "manual"; }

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
  private async prepareManualPanel(s: PipelineState, def: StageDef, inputs: string[]): Promise<never> {
    const st = s.stages[def.id];
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    const generatorModel = s.stages.S4.model;
    let firstPath = "";
    let firstReq: LaunchRequest | null = null;
    for (const agent of def.agents ?? []) {
      const outs = this.absOutputs(s, def).filter((p) => p.endsWith(`${agent}.json`) ||
        (agent === "review-listener" && p.endsWith("comprehension.md")));
      if (outs.every((p) => existsSync(p)) && outs.length) continue;
      const pick = await this.pickFor(agent, `${s.reelId} ${def.id} ${agent}`);
      const candidates = this.candidates(agent, "", pick, { isReview: true, generatorModel });
      if (!candidates.length) throw new Error(`${def.id} ${agent}: no usable model candidate (avoid list / reviewer==generator filter removed all)`);
      const model = candidates[0];
      const promptPath = writePrompt({
        roots: this.roots, skillsDir: this.roots.skillsDir, packDir: packDirOf(this.roots, s.pack),
        pack: s.pack, reelId: s.reelId, stageId: def.id, agent,
        round: st.round, model, inputs, outputs: outs,
        feedback: st.round > 1 ? s.feedback : null,
      }, reelDir);
      const req: LaunchRequest = {
        stageId: def.id, agent, round: st.round, model,
        name: `${s.reelId} ${def.id} r${st.round}`,
        promptText: readFileSync(promptPath, "utf8"), promptPath,
        reelDir, cwd: this.deps.repoRoot, outputs: outs,
      };
      st.reviewerModels[agent] = model;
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

  private requireOutputs(s: PipelineState, def: StageDef): void {
    const missing = this.absOutputs(s, def).filter((p) => !existsSync(p));
    if (missing.length) throw new Error(`${def.id}: missing outputs: ${missing.join(", ")}`);
  }

  async runNext(s: PipelineState, opts: { until?: string; noGrade?: boolean } = {}): Promise<PipelineState> {
    if (isTerminal(s)) return s;
    s.overall = "running";
    const stage = nextPendingStage(s);
    if (!stage) { s.overall = s.stageOrder.every((id) => ["passed", "skipped"].includes(s.stages[id].status)) ? "passed" : s.overall; this.save(s); return s; }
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

  async runAll(s: PipelineState, opts: { until?: string; noGrade?: boolean } = {}): Promise<PipelineState> {
    for (let i = 0; i < 200 && !isTerminal(s); i++) {
      const before = JSON.stringify(s.stages);
      await this.runNext(s, opts);
      if (s.overall === "waiting-quota" || s.overall === "failed" || s.overall === "dropped") break;
      if (nextPendingStage(s)?.error?.startsWith("awaiting manual")) break;
      if (opts.until && s.stageOrder.indexOf(opts.until) >= 0 &&
        ["passed", "skipped"].includes(s.stages[opts.until].status)) break;
      if (JSON.stringify(s.stages) === before) break;
    }
    return s;
  }

  private async execute(s: PipelineState, def: StageDef, opts: { noGrade?: boolean }): Promise<void> {
    const st = s.stages[def.id];
    const reelDir = reelDirOf(this.deps.contentRoot, s.reelId);
    st.status = "running"; st.error = null;
    st.startedAt = new Date().toISOString();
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
        await this.runGates(s, def);
        let verdict = "PASS";
        if (def.id === "S6g") {
          const scriptJson = join(reelDir, "script.json");
          const needs = existsSync(scriptJson) && readFileSync(scriptJson, "utf8").includes("NEEDS-ASSET");
          s.flags.needsAsset = needs;
          if (needs) verdict = "NEEDS-ASSET";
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
        st.model = this.candidates(def.config_key, "", pick, {})[0] ?? null;
        if (!(this.deps.launcher instanceof FakeLauncher) && !this.deps.launcher.isFake) {
          for (const cmd of def.commands ?? []) await this.shell(cmd, this.vars(s));
        } else {
          const r = await this.deps.launcher.launch({
            stageId: def.id, agent: def.tool ?? def.id, round: st.round, model: st.model ?? "fake",
            name: `${s.reelId} ${def.id} r${st.round}`, promptText: "", promptPath: "",
            reelDir, cwd: this.deps.repoRoot, outputs: this.absOutputs(s, def),
          });
          entry.tokens = r.tokens;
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
      } else if (def.kind === "panel") {
        const generatorModel = s.stages.S4.model;
        const vars = this.vars(s);
        const inputs = fillAll(def.inputs, vars).map((i) => join(reelDir, i));
        const reviews: { agent: string; review: ReviewFile }[] = [];
        if (this.isManual && !this.manualStageDone(s, def)) {
          await this.prepareManualPanel(s, def, inputs); // always throws ManualLaunchError
        }
        for (const agent of def.agents ?? []) {
          const outs = this.absOutputs(s, def).filter((p) => p.endsWith(`${agent}.json`) ||
            (agent === "review-listener" && p.endsWith("comprehension.md")));
          if (!this.manualStageDone(s, def)) {
            const r = await this.launchOne(s, def, agent, agent, outs, inputs,
              { isReview: true, generatorModel });
            entry.model = entry.model ?? r.model; entry.agentId = r.agentId;
            entry.tokens = entry.tokens.input == null && entry.tokens.output == null ? r.tokens : entry.tokens;
          }
          const rev = this.readReview(join(reelDir, "reviews", `${agent}.json`));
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
        } else if (verdict === "DROP" || st.round >= MAX_ROUNDS) {
          st.status = "dropped"; s.stages.S4.status = "dropped"; s.overall = "dropped";
        } else {
          st.status = "revise";
          s.feedback = reviews.flatMap((r) => r.review.line_fixes ?? []);
          const s4 = s.stages.S4;
          s4.status = "pending"; s4.round += 1; s4.verdict = null;
          st.status = "pending"; st.round += 1; st.verdict = null;
        }
      } else { // agent
        const agent = def.agent!;
        const vars = this.vars(s);
        const inputs = [...fillAll(def.inputs, vars).map((i) => i.startsWith("/") ? i : join(reelDir, i))];
        const isReview = def.id === "S12";
        const generatorModel = def.id === "S12" ? s.stages.S11.model : null;
        if (!this.manualStageDone(s, def)) {
          const r = await this.launchOne(s, def, agent, def.config_key, this.absOutputs(s, def), inputs,
            { isReview, generatorModel });
          entry.model = r.model; entry.agentId = r.agentId; entry.tokens = r.tokens;
        }
        await this.runGates(s, def);
        this.requireOutputs(s, def);
        st.artifacts = this.absOutputs(s, def);

        if (def.id === "S12") {
          const rev = this.readReview(join(reelDir, "reel-review.json"));
          if (!rev?.verdict) throw new Error("S12: missing or invalid reel-review.json");
          const verdict = rev.verdict.toUpperCase();
          st.reviewPath = join(reelDir, "reel-review.json");
          if (verdict === "PASS") {
            st.verdict = "PASS"; st.status = "passed";
            await this.grade(s, "S11", "PASS", rev.scores, `${s.reelId} S12 PASS`, !!opts.noGrade);
          } else {
            const defect = (rev.defects ?? []).find((d) => d.severity === "blocking" && d.owning_stage &&
              s.stageOrder.includes(d.owning_stage) && d.owning_stage !== "S12");
            if (!defect?.owning_stage) throw new Error(`S12 verdict ${verdict} without a routable blocking defect`);
            const owner = defect.owning_stage;
            await this.grade(s, owner, "REVISE", rev.scores, `${s.reelId} S12 defect -> ${owner}`, !!opts.noGrade);
            this.recordRouteBack(s, owner, rev, `S12 blocking defect routed to ${owner}`);
            resetFrom(s, owner);
            for (const id of s.stageOrder.slice(s.stageOrder.indexOf(owner))) s.stages[id].round += 1;
            s.feedback = rev.defects;
          }
        } else {
          const ownReview = this.readReview(join(reelDir, "reviews", `${agent}.json`));
          st.reviewPath = join(reelDir, "reviews", `${agent}.json`);
          st.verdict = ownReview?.verdict ?? "PASS";
          if (st.verdict.toUpperCase() === "DROP") { st.status = "dropped"; s.overall = "dropped"; }
          else st.status = "passed";
        }
      }
      entry.model = entry.model ?? st.model;
      entry.agentId = entry.agentId ?? st.agentId;
    } catch (e) {
      if (e instanceof ManualLaunchError) {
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
    if (s.overall === "running" && s.stageOrder.every((id) => ["passed", "skipped"].includes(s.stages[id].status))) {
      s.overall = "passed";
    }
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

  /** Dry-run plan: stage, agent/tool, resolved model(s), the pick reason, gates. No execution. */
  async dryRunPlan(s: PipelineState): Promise<string[]> {
    const mode = this.usesRouter ? "config + external router" : "local selection policy + config";
    const lines: string[] = [`Plan for reel ${s.reelId} (pack ${s.pack}, concept ${s.conceptPath})`, `Launcher: ${this.deps.launcher.kind} (model resolution: ${mode})`];
    for (const def of this.stages) {
      const st = s.stages[def.id];
      if (def.kind === "panel") {
        for (const agent of def.agents ?? []) {
          const pick = await this.pickFor(agent, `${s.reelId} ${def.id} ${agent}`);
          const gen = s.stages.S4.model ?? this.agents.stages["script-writer"]?.primary ?? null;
          const c = this.candidates(agent, "", pick, { isReview: true, generatorModel: gen });
          const sel = this.rankCandidates(def.id, agent, c, { reel: s.reelId, agent, round: st.round, generatorModel: gen, routerPick: pick });
          lines.push(`${def.id} ${agent} [review] model=${sel?.model ?? c[0] ?? "(none)"} status=${st.status} round=${st.round}`);
          if (sel) lines.push(`  pick: ${sel.reason}`);
        }
      } else if (def.kind === "agent") {
        const pick = await this.pickFor(def.config_key, `${s.reelId} ${def.id}`);
        const gen = def.id === "S12" ? s.stages.S11.model : null;
        const c = this.candidates(def.config_key, "", pick, { isReview: def.id === "S12", generatorModel: gen });
        const sel = this.rankCandidates(def.id, def.config_key, c, { reel: s.reelId, round: st.round, generatorModel: gen, routerPick: pick });
        lines.push(`${def.id} ${def.agent} [agent] model=${sel?.model ?? c[0] ?? "(none)"} status=${st.status} round=${st.round} outputs=${def.outputs.join(",")}`);
        if (sel) lines.push(`  pick: ${sel.reason}`);
      } else if (def.kind === "gate") {
        lines.push(`${def.id} [gate] gates=${fillAll(def.gates, this.vars(s)).join(" ; ")} status=${st.status}`);
      } else {
        const pick = await this.pickFor(def.config_key, `${s.reelId} ${def.id}`);
        const c = this.candidates(def.config_key, "", pick, {});
        lines.push(`${def.id} [tool:${def.tool ?? ""}] model=${c[0] ?? "(none)"} status=${st.status} commands=${fillAll(def.commands, this.vars(s)).join(" ; ")}`);
      }
      if (def.conditional) lines.push(`  (conditional: runs only if S6g reports NEEDS-ASSET; currently needsAsset=${s.flags.needsAsset})`);
    }
    lines.push(`Overall: ${s.overall}`);
    return lines;
  }
}

export { sameModel };
