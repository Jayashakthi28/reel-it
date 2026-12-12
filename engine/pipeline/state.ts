// pipeline.json state: creation, load/save, and the small helpers the runner needs.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RouterPick } from "./models.ts";

export type StageStatus =
  | "pending" | "running" | "passed" | "failed" | "revise" | "dropped" | "skipped" | "waiting-quota"
  /** Held by a tool that asked to be retried later (exit code 75, e.g. a provider quota window). Resumable. */
  | "waiting";

export interface StageState {
  id: string;
  status: StageStatus;
  round: number;
  /** Fix rounds a mechanical gate stage drove on this stage (counted apart from review rounds). */
  gateFixes?: number;
  model: string | null;
  agentId: string | null;
  reviewerModels: Record<string, string>;
  /** Launcher provider string for `model` (router paseoProvider), when reported. */
  provider?: string | null;
  /** Router-reported variant/thinking option for `model`, when reported. */
  variant?: string | null;
  /** Per-reviewer provider strings (panel stages), keyed by agent name. */
  reviewerProviders?: Record<string, string>;
  /** The raw router pick behind `model`, kept for audit so launchers need not re-derive it. */
  routerPick?: RouterPick | null;
  startedAt: string | null;
  finishedAt: string | null;
  artifacts: string[];
  reviewPath: string | null;
  verdict: string | null;
  error: string | null;
  /** Tool stage reused from a matching fingerprint (or the legacy mtime rule): the command was not run. */
  reused?: boolean;
  /** Fingerprint recorded the last time this tool stage passed (matches its sidecar). */
  fingerprint?: string | null;
  /** Run once even if the tool fingerprint matches (a review routed a defect back here). */
  forceRun?: boolean;
  /**
   * A review sent this stage's work back: the old outputs exist but must not be
   * adopted as done (manual launcher), so the stage runs again.
   */
  needsRework?: boolean;
}

/** One automated recovery action taken after a failed attempt (see runner recovery). */
export interface RecoveryRecord {
  /** Stage round that failed. */
  attempt: number;
  /** Short reason key + human text ("gate: ...", "no outputs", "review json"). */
  reason: string;
  /** Model that produced the failed attempt, when known. */
  model: string | null;
  at: string;
}

export interface LedgerEntry {
  stage: string;
  round: number;
  model: string | null;
  agentId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  wallClockSec: number;
  ttsRequests: number;
  renderSec: number | null;
  tokens: { input: number | null; output: number | null; total: number | null };
  /** Cost in USD the launcher reported for this attempt, when it reported one. */
  costUsd?: number | null;
  /** Recovery actions taken because this attempt failed (attempt, reason, model). */
  recoveries?: RecoveryRecord[];
  /** Tool stage reused without execution (fingerprint or legacy mtime match). */
  reused?: boolean;
  /** Fingerprint that justified the reuse. */
  fingerprint?: string;
}

/** The selected plan idea a daily reel was created from. */
export interface IdeaContext {
  /** Plan item id this reel came from. */
  plan_item_id: string;
  title: string;
  brief: string;
  why_now: string;
  sources: Array<{ name?: string; url?: string; tier?: string }>;
  category?: string;
  score?: number;
  /**
   * Early research stages that receive this context in their prompt. They may
   * expand, sharpen or reframe the idea; later stages receive the same text in
   * the concept file.
   */
  refine_stages: string[];
}

export interface PipelineState {
  reelId: string;
  pack: string;
  conceptPath: string;
  contentRoot: string;
  createdAt: string;
  updatedAt: string;
  overall: "running" | "passed" | "dropped" | "failed" | "waiting-quota" | "waiting";
  stageOrder: string[];
  stages: Record<string, StageState>;
  flags: { needsAsset: boolean; /** Assets the scene plan could not show (S7 prompt + ledger). */ needsAssetItems?: string[] };
  feedback: unknown | null; // line-level fixes from the last REVISE, fed to the next S4 prompt
  ledger: LedgerEntry[];
  /** Short summary written when the reel is dropped (also in dropped-reason.md). */
  droppedReason?: string | null;
  /** Selected plan idea and its sources (set by the daily command). */
  idea?: IdeaContext | null;
}

export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;

export function reelDirOf(contentRoot: string, reelId: string): string {
  return join(contentRoot, "reels", reelId);
}
export function pipelinePathOf(contentRoot: string, reelId: string): string {
  return join(reelDirOf(contentRoot, reelId), "pipeline.json");
}

export function initState(opts: {
  pack: string; reelId: string; conceptPath: string; contentRoot: string; stageOrder: string[];
  idea?: IdeaContext | null;
}): PipelineState {
  const now = new Date().toISOString();
  const stages: Record<string, StageState> = {};
  for (const id of opts.stageOrder) {
    stages[id] = {
      id, status: "pending", round: 1, gateFixes: 0, model: null, agentId: null, reviewerModels: {},
      provider: null, variant: null, reviewerProviders: {}, routerPick: null,
      startedAt: null, finishedAt: null, artifacts: [], reviewPath: null, verdict: null, error: null,
      reused: false, fingerprint: null, forceRun: false,
    };
  }
  return {
    reelId: opts.reelId, pack: opts.pack, conceptPath: opts.conceptPath, contentRoot: opts.contentRoot,
    createdAt: now, updatedAt: now, overall: "running", stageOrder: [...opts.stageOrder],
    stages, flags: { needsAsset: false, needsAssetItems: [] }, feedback: null, ledger: [], droppedReason: null,
    idea: opts.idea ?? null,
  };
}

export function saveState(contentRoot: string, s: PipelineState): void {
  s.updatedAt = new Date().toISOString();
  const dir = reelDirOf(contentRoot, s.reelId);
  mkdirSync(join(dir, "reviews"), { recursive: true });
  mkdirSync(join(dir, "prompts"), { recursive: true });
  writeFileSync(pipelinePathOf(contentRoot, s.reelId), JSON.stringify(s, null, 2) + "\n");
}

export function loadState(contentRoot: string, reelId: string): PipelineState {
  const p = pipelinePathOf(contentRoot, reelId);
  if (!existsSync(p)) throw new Error(`no pipeline.json for reel "${reelId}" under ${contentRoot} (run 'new' first)`);
  return JSON.parse(readFileSync(p, "utf8")) as PipelineState;
}

/** First stage that still needs work. A stage left `running` (crash) counts as needs-work. */
export function nextPendingStage(s: PipelineState): StageState | null {
  for (const id of s.stageOrder) {
    const st = s.stages[id];
    if (["pending", "running", "failed", "waiting-quota", "waiting"].includes(st.status)) return st;
  }
  return null;
}

/** Clear one stage back to pending (same fields the retry/reset paths have always cleared). */
export function resetStage(st: StageState): void {
  st.status = "pending"; st.verdict = null; st.error = null;
  st.startedAt = null; st.finishedAt = null;
  st.reused = false;
  st.forceRun = false;
  st.needsRework = false;
}

/** Reset `fromId` and every later stage to pending (keeping round numbers; caller bumps the owner). */
export function resetFrom(s: PipelineState, fromId: string): void {
  const i = s.stageOrder.indexOf(fromId);
  if (i < 0) throw new Error(`unknown stage ${fromId}`);
  for (const id of s.stageOrder.slice(i)) {
    resetStage(s.stages[id]);
  }
  s.overall = "running";
}

export function isTerminal(s: PipelineState): boolean {
  return s.overall === "passed" || s.overall === "dropped";
}
