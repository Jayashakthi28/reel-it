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
  /** Models proven for this stage (tryout promotion appends here; see tryout.ts). */
  proven_models?: string[];
  /** Per-stage vision capability list; overrides defaults.vision_models. */
  vision_models?: string[];
  /** Per-stage fallback when no vision model is available: "fail" | "manual". */
  vision_fallback?: string;
}
export interface AgentsConfig {
  defaults: {
    reviewer_must_differ_from_generator?: boolean;
    paid_fallback_for_any_stage?: string;
    /** Optional quality-floor block; proven_models here hoist onto matching stages. */
    quality_floor?: { proven_models?: Record<string, string[]>; [key: string]: unknown };
    proven_models?: Record<string, string[]>;
    /** Models known to be vision-capable (enforced for needs_vision stages). */
    vision_models?: string[];
    /** Default fallback when no vision model is available: "fail" | "manual". */
    vision_fallback?: string;
  };
  stages: Record<string, AgentStageConfig>;
}

/** One router alternative, with the launcher fields the router reported. */
export interface RouterAlternative {
  model: string;
  paseoProvider?: string;
  variant?: string;
  capabilities?: string[];
  vision?: boolean;
  score?: number;
}

/**
 * A router pick. `paseoProvider`/`variant` are the authoritative launcher
 * strings when the router reports them; optional fields are only set when
 * the router actually sent them.
 */
export interface RouterPick {
  model: string;
  difficulty: string;
  alternatives: string[];
  paseoProvider?: string;
  variant?: string;
  score?: number;
  capabilities?: string[];
  vision?: boolean;
  alternativesDetail?: RouterAlternative[];
}

/** Thrown when a needs_vision stage has no vision-capable model available. */
export class VisionUnavailableError extends Error {
  stageId: string;
  fallback: string;
  constructor(stageId: string, detail: string, fallback = "fail") {
    super(`no vision model available for ${stageId}: ${detail}`);
    this.name = "VisionUnavailableError";
    this.stageId = stageId;
    this.fallback = fallback;
  }
}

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
  // Hoist defaults.(quality_floor.)proven_models[<stage>] onto the matching
  // stage config so resolveCandidates can use them without knowing the shape.
  const provenByStage: Record<string, string[]> = {
    ...(raw?.defaults?.proven_models ?? {}),
    ...(raw?.defaults?.quality_floor?.proven_models ?? {}),
  };
  for (const [stageId, models] of Object.entries(provenByStage)) {
    if (!Array.isArray(models) || !models.length) continue;
    const match = Object.entries(stages).find(([key, cfg]) => key === stageId || cfg.stage === stageId)?.[1];
    if (match) match.proven_models = [...new Set([...(match.proven_models ?? []), ...models.map(String)])];
  }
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

/** Vision-capable models configured for a stage (opts > stage list > defaults list). */
export function visionModelsFor(
  cfg: AgentStageConfig | undefined,
  all: AgentsConfig,
  override?: string[],
): string[] {
  const list = override ?? cfg?.vision_models ?? all.defaults.vision_models ?? [];
  return list.filter((m) => typeof m === "string" && m.trim() && !m.startsWith("<"));
}

function capabilitiesSayVision(capabilities?: string[] | null, vision?: boolean): boolean | null {
  if (typeof vision === "boolean") return vision;
  if (!capabilities?.length) return null;
  const caps = capabilities.map((c) => String(c).toLowerCase());
  if (caps.some((c) => ["vision", "image", "multimodal", "image_input", "input:image"].includes(c))) return true;
  if (caps.some((c) => c.includes("image"))) return true;
  return false;
}

/** True when the pick reports vision capability, false when it reports none, null when unknown. */
export function pickVisionCapable(pick: RouterPick | null | undefined): boolean | null {
  if (!pick) return null;
  return capabilitiesSayVision(pick.capabilities, pick.vision);
}

/**
 * Is `model` vision-capable under the configured capability list / router
 * capability data? With neither configured, capability is unknown and this
 * returns true (backwards compatible): configure defaults.vision_models (or
 * pass opts.visionModels) to enforce it strictly.
 */
export function isVisionCapable(
  model: string,
  cfg: AgentStageConfig | undefined,
  all: AgentsConfig,
  pick: RouterPick | null,
  override?: string[],
): boolean {
  const list = visionModelsFor(cfg, all, override);
  const alt = pick?.alternativesDetail?.find((a) => sameModel(a.model, model));
  const reported = sameModel(model, pick?.model ?? "")
    ? pickVisionCapable(pick)
    : alt ? capabilitiesSayVision(alt.capabilities, alt.vision) : null;
  if (reported === true) return true;
  if (list.length) return list.some((v) => sameModel(v, model));
  if (reported === false) return false;
  return true;
}

/** Launcher provider/variant for a model from a router pick (empty when none reported). */
export function providerForModel(pick: RouterPick | null | undefined, model: string): { provider?: string; variant?: string } {
  if (!pick) return {};
  if (sameModel(pick.model, model)) {
    const out: { provider?: string; variant?: string } = {};
    if (pick.paseoProvider) out.provider = pick.paseoProvider;
    if (pick.variant) out.variant = pick.variant;
    return out;
  }
  const alt = pick.alternativesDetail?.find((a) => sameModel(a.model, model));
  if (!alt) return {};
  const out: { provider?: string; variant?: string } = {};
  if (alt.paseoProvider) out.provider = alt.paseoProvider;
  if (alt.variant) out.variant = alt.variant;
  return out;
}

export interface ResolveOpts {
  generatorModel?: string | null;
  isReview?: boolean;
  pick?: RouterPick | null;
  /** Vision capability list override (defaults to the agents-config lists). */
  visionModels?: string[];
}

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
  // Tryout-promoted models (proven_models) outrank the paid tail but never a router pick.
  for (const m of cfg?.proven_models ?? []) raw.push(expandAlias(m, pick));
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
    // needs_vision stages only ever keep vision-capable candidates (see
    // isVisionCapable): a text-only model must never review a render.
    if (cfg?.needs_vision && !isVisionCapable(c, cfg, all, pick, opts.visionModels)) continue;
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

interface RouterPickRaw {
  model?: string;
  difficulty?: string;
  paseoProvider?: string;
  provider?: string;
  variant?: string;
  thinkingOptionId?: string;
  score?: number;
  capabilities?: string[] | { input?: string[]; output?: string[] };
  vision?: boolean;
  alternatives?: (string | RouterPickRaw)[];
}

function parseCapabilities(raw: RouterPickRaw["capabilities"]): string[] | undefined {
  if (Array.isArray(raw)) return raw.map(String);
  if (raw && typeof raw === "object" && Array.isArray(raw.input)) return raw.input.map(String);
  return undefined;
}

/**
 * Optional external router CLI adapter (path from engine config / REEL_IT_ROUTER_CLI).
 * `pick` passes --explore so the router may try under-sampled models on its own
 * low-risk tasks, and --require-vision when the stage config sets needs_vision;
 * its `alternatives` become the fallback chain. The router's paseoProvider /
 * variant / score / capability fields are preserved on the pick so launchers
 * use them verbatim instead of re-deriving provider strings.
 */
export class RouterResolver implements ModelResolver {
  readonly kind = "router";
  routerCli: string;
  explore: boolean;
  constructor(routerCli: string, opts: { explore?: boolean } = {}) {
    this.routerCli = routerCli;
    this.explore = opts.explore ?? true;
  }
  async pick(summary: string, cfg?: AgentStageConfig): Promise<RouterPick | null> {
    if (!this.routerCli) return null;
    try {
      const role = cfg?.router_role ?? cfg?.role ?? "general";
      const args = [this.routerCli, "pick", summary, "--role", role, "--json"];
      if (this.explore) args.push("--explore");
      if (cfg?.needs_vision) args.push("--require-vision");
      const { stdout } = await execFileP("node", args, { timeout: 30_000 });
      const j = JSON.parse(stdout) as RouterPickRaw;
      if (!j.model) return null;
      const alternativesDetail: RouterAlternative[] = (j.alternatives ?? [])
        .filter((a): a is RouterPickRaw => !!a && typeof a === "object")
        .map((a) => {
          const alt: RouterAlternative = { model: String(a.model ?? "") };
          const provider = a.paseoProvider ?? a.provider;
          if (provider) alt.paseoProvider = provider;
          const variant = a.variant ?? a.thinkingOptionId;
          if (variant) alt.variant = variant;
          const caps = parseCapabilities(a.capabilities);
          if (caps) alt.capabilities = caps;
          if (typeof a.vision === "boolean") alt.vision = a.vision;
          if (typeof a.score === "number") alt.score = a.score;
          return alt;
        })
        .filter((a) => a.model);
      const alternatives = (j.alternatives ?? [])
        .map((a) => (typeof a === "string" ? a : a.model))
        .filter((m): m is string => !!m);
      const pick: RouterPick = {
        model: j.model,
        difficulty: j.difficulty ?? "standard",
        alternatives,
      };
      const provider = j.paseoProvider ?? j.provider;
      if (provider) pick.paseoProvider = provider;
      const variant = j.variant ?? j.thinkingOptionId;
      if (variant) pick.variant = variant;
      if (typeof j.score === "number") pick.score = j.score;
      const caps = parseCapabilities(j.capabilities);
      if (caps) pick.capabilities = caps;
      if (typeof j.vision === "boolean") pick.vision = j.vision;
      if (alternativesDetail.length) pick.alternativesDetail = alternativesDetail;
      return pick;
    } catch { return null; }
  }
}

export async function routerHealthDown(routerCli: string, model: string, note: string, minutes = 60): Promise<void> {
  if (!routerCli) return;
  const mins = Math.max(1, Math.floor(minutes) || 60);
  try {
    await execFileP("node", [routerCli, "health", "down", model, "--minutes", String(mins), "--note", note], { timeout: 30_000 });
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
