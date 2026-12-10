// Model choice: stage config first (config/agents.yaml-style file in the user
// project), then an optional external router CLI when one is configured.
//
// Hard rule: a reviewer never equals its generator. Models in `avoid` are skipped
// and rate-limited models are marked down when an external router is in use.
// With no router configured, resolution is config-only and needs no external tool.
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import yaml from "js-yaml";
import { coerceRoots, resolveAgentsConfigPath, type EngineRoots } from "./paths.ts";

const execFileP = promisify(execFile);

export interface AgentStageConfig {
  stage?: string;
  /** Normalised role name handed to the external router (from router_role or role). */
  router_role?: string;
  /** Alias accepted on input, normalised into router_role by loadAgentsConfig. */
  role?: string;
  /** Normalised primary model (from primary or model). */
  primary?: string;
  /** Alias accepted on input, normalised into primary by loadAgentsConfig. */
  model?: string;
  reviewer?: string[]; alt_primary?: string; avoid?: string[]; needs_vision?: boolean;
}
export interface AgentsConfig {
  defaults: { reviewer_must_differ_from_generator?: boolean; paid_fallback_for_any_stage?: string };
  stages: Record<string, AgentStageConfig>;
}
export interface RouterPick { model: string; difficulty: string; alternatives: string[] }

function normalizeStage(raw: AgentStageConfig): AgentStageConfig {
  return {
    ...raw,
    primary: raw.primary ?? raw.model,
    router_role: raw.router_role ?? raw.role,
  };
}

/**
 * Load the stage-to-model config. Accepts an EngineRoots object, a project/plugin
 * root directory, or a direct path to a YAML file. Lookup order is documented in
 * paths.ts (project config/agents.yaml first, bundled engine example last).
 */
export function loadAgentsConfig(input: string | EngineRoots | { projectRoot?: string; pluginRoot?: string; agentsConfigPath?: string; repoRoot?: string }): AgentsConfig {
  let path: string;
  if (typeof input === "string" && /\.(ya?ml)$/i.test(input)) {
    path = input;
  } else {
    const roots = coerceRoots(input as EngineRoots);
    path = resolveAgentsConfigPath(roots);
  }
  if (!existsSync(path)) return { defaults: {}, stages: {} };
  const raw = yaml.load(readFileSync(path, "utf8")) as AgentsConfig | null;
  const stages: Record<string, AgentStageConfig> = {};
  for (const [k, v] of Object.entries(raw?.stages ?? {})) stages[k] = normalizeStage(v ?? {});
  return { defaults: raw?.defaults ?? {}, stages };
}

/** Canonical short name: provider/model-1.2-free -> model. Compares across providers/versions. */
export function canonical(modelOrAlias: string): string {
  let s = modelOrAlias.trim();
  const slash = s.lastIndexOf("/");
  if (slash >= 0) s = s.slice(slash + 1);
  s = s.replace(/-free$/, "").replace(/-\d+(\.\d+)+$/, "");
  return s;
}
export function sameModel(a?: string | null, b?: string | null): boolean {
  return !!a && !!b && canonical(a) === canonical(b);
}

function expandAlias(alias: string, pick: RouterPick | null): string {
  if (alias.includes("/") || !pick) return alias;
  const all = [pick.model, ...pick.alternatives];
  return all.find((m) => sameModel(m, alias)) ?? alias;
}

export interface ResolveOpts { generatorModel?: string | null; isReview?: boolean; pick?: RouterPick | null }

/**
 * Ordered candidate model ids for a stage.
 * Order: external router pick -> router alternatives -> config primary -> alt_primary
 * -> config reviewer list -> paid fallback (config). Filtered by `avoid`,
 * placeholder entries, and (for reviews) equality with the generator model.
 * With no router pick the order starts at config primary, as before.
 */
export function resolveCandidates(cfg: AgentStageConfig | undefined, all: AgentsConfig, opts: ResolveOpts = {}): string[] {
  const pick = opts.pick ?? null;
  const primary = cfg?.primary ?? cfg?.model;
  const raw: string[] = [];
  // A router's pick and its alternatives are the authoritative fallback chain.
  if (pick?.model) raw.push(pick.model);
  if (pick) raw.push(...pick.alternatives);
  if (primary) raw.push(expandAlias(primary, pick));
  if (cfg?.alt_primary) raw.push(expandAlias(cfg.alt_primary, pick));
  for (const r of cfg?.reviewer ?? []) raw.push(expandAlias(r, pick));
  const paid = all.defaults.paid_fallback_for_any_stage;
  if (paid) raw.push(paid);

  const avoid = new Set((cfg?.avoid ?? []).map(canonical));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of raw) {
    if (!c || c.startsWith("<")) continue;
    const can = canonical(c);
    if (avoid.has(can) || seen.has(can)) continue;
    if (opts.isReview && opts.generatorModel && sameModel(c, opts.generatorModel)) continue;
    seen.add(can);
    out.push(c);
  }
  return out;
}

export interface ModelResolver { readonly kind?: string; pick(summary: string, cfg?: AgentStageConfig): Promise<RouterPick | null> }

/** No shell-out: config only. The default when no external router is configured. */
export class ConfigOnlyResolver implements ModelResolver {
  readonly kind = "config";
  async pick(): Promise<RouterPick | null> { return null; }
}

/**
 * Optional external router CLI adapter (path from engine config / REEL_IT_ROUTER_CLI).
 * `pick` passes --explore so the router may try under-sampled models on its own
 * low-risk tasks; its `alternatives` become the fallback chain.
 */
export class RouterResolver implements ModelResolver {
  readonly kind = "router";
  routerCli: string;
  constructor(routerCli: string) { this.routerCli = routerCli; }
  async pick(summary: string, cfg?: AgentStageConfig): Promise<RouterPick | null> {
    if (!this.routerCli) return null;
    try {
      const role = cfg?.router_role ?? cfg?.role ?? "general";
      const args = [this.routerCli, "pick", summary, "--role", role, "--explore", "--json"];
      const { stdout } = await execFileP("node", args, { timeout: 30_000 });
      const j = JSON.parse(stdout) as { model: string; difficulty?: string; alternatives?: (string | { model: string })[] };
      const alternatives = (j.alternatives ?? []).map((a) => (typeof a === "string" ? a : a.model)).filter(Boolean);
      return { model: j.model, difficulty: j.difficulty ?? "standard", alternatives };
    } catch { return null; }
  }
}

export async function routerHealthDown(routerCli: string, model: string, note: string): Promise<void> {
  if (!routerCli) return;
  try {
    await execFileP("node", [routerCli, "health", "down", model, "--minutes", "60", "--note", note], { timeout: 30_000 });
  } catch { /* best effort */ }
}

/**
 * Verdict + optional rubric scores -> grade 1-10 (documented rule):
 * no scores: PASS 8, REVISE 4, DROP 2, anything else 5.
 * with scores: mean (scaled x2 when the rubric is 1-5), then capped by verdict:
 * PASS 6..10, REVISE 2..5, DROP 1..3.
 */
export function verdictToScore(verdict: string, scores?: Record<string, unknown> | null): number {
  const nums = Object.values(scores ?? {}).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const base = verdict === "PASS" ? 8 : verdict === "REVISE" ? 4 : verdict === "DROP" ? 2 : 5;
  if (!nums.length) return base;
  let mean = nums.reduce((a, b) => a + b, 0) / nums.length;
  if (Math.max(...nums) <= 5) mean *= 2;
  const s = Math.round(mean);
  if (verdict === "PASS") return Math.min(10, Math.max(6, s));
  if (verdict === "REVISE") return Math.min(5, Math.max(2, s));
  if (verdict === "DROP") return Math.min(3, Math.max(1, s));
  return Math.min(10, Math.max(1, s));
}

export interface Grader { grade(g: { model: string; role: string; score: number; difficulty: string; note: string }): Promise<void> }
export class NullGrader implements Grader { async grade(): Promise<void> {} }
export class RouterGrader implements Grader {
  routerCli: string;
  constructor(routerCli: string) { this.routerCli = routerCli; }
  async grade(g: { model: string; role: string; score: number; difficulty: string; note: string }): Promise<void> {
    if (!this.routerCli) return;
    try {
      await execFileP("node", [this.routerCli, "feedback", g.model, "--role", g.role,
        "--score", String(g.score), "--difficulty", g.difficulty, "--note", g.note], { timeout: 30_000 });
    } catch { /* grading must never break a run */ }
  }
}
