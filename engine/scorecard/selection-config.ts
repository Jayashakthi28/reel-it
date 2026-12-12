// Selection policy config: weights, priors, trust threshold, exploration, pins.
//
// Resolution order (first existing file wins):
//   REEL_IT_MODEL_SELECTION > <project>/config/model-selection.yaml
//   > <project>/config/model-selection.example.yaml
//   > <plugin>/config/model-selection.yaml
//   > <plugin>/config/model-selection.example.yaml
// Missing file or missing keys fall back to the defaults below, so the engine runs
// with no configuration at all. Model ids never live here — only policy knobs.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import yaml from "js-yaml";
import { coerceRoots, type EngineRoots } from "../pipeline/paths.ts";
import type { Difficulty } from "./types.ts";

export interface PolicyConfig {
  weights: { quality: number; cost: number; time: number; failure: number };
  prior: { first_pass_rate: number; weight: number };
  recency: { half_life_days: number };
  trust: { min_samples: number };
  budget: {
    max_cost_per_pass_usd: number | null;
    default_cost_per_pass_usd: number;
    default_seconds_per_pass: number;
  };
  /** Spend policy: which price tiers may run, and in which order. */
  cost_tier: {
    mode: CostTierMode;
    /** Models known to be free even when no price file lists them. */
    free_models: string[];
    /** Models known to be paid even when no price file lists them. */
    paid_models: string[];
  };
  difficulty: { default: Difficulty; stages: Record<string, Difficulty> };
  /**
   * Quality floor for critical stages: among candidates whose smoothed
   * first-pass rate is at or above this value, the best one runs. When no
   * candidate clears it the floor is ignored (and the reason says so), so a
   * fresh project with no evidence still runs.
   */
  quality_floor: { first_pass_rate: number };
  exploration: { enabled: boolean; rate: number; seed: string; stages: string[] };
  pins: { stages: Record<string, string>; roles: Record<string, string> };
  roles: Record<string, { allow: string[]; avoid: string[] }>;
  fallback: string[];
  /**
   * Stage x model scoreboard: how many attempts a model needs before a stage
   * recommendation is trusted, and the composite weights. Quality is the
   * anchor; time and cost are smaller penalties, in that order.
   */
  scoreboard: { min_n: number; weights: { quality: number; time: number; cost: number } };
  /** File the config came from, or null for defaults. */
  source: string | null;
}

/**
 * free_only                 — only models provably free (price entry free/0, or a
 *                             free_models entry) may run.
 * free_first_paid_fallback  — default: free models first, unlisted models next, paid
 *                             models only at the tail of the fallback chain.
 * any                       — no tier ordering; scores decide alone.
 */
export type CostTierMode = "free_only" | "free_first_paid_fallback" | "any";

const TIER_MODES: CostTierMode[] = ["free_only", "free_first_paid_fallback", "any"];


const DIFFICULTIES: Difficulty[] = ["low", "standard", "high", "critical"];

export function defaultPolicyConfig(): PolicyConfig {
  return {
    weights: { quality: 1, cost: 0.25, time: 0.1, failure: 0.5 },
    prior: { first_pass_rate: 0.6, weight: 4 },
    recency: { half_life_days: 30 },
    trust: { min_samples: 3 },
    budget: {
      max_cost_per_pass_usd: null,
      default_cost_per_pass_usd: 0.02,
      default_seconds_per_pass: 120,
    },
    cost_tier: { mode: "free_first_paid_fallback", free_models: [], paid_models: [] },
    difficulty: {
      default: "standard",
      // The writing stages are critical: no experiments on the artifacts the
      // whole reel rests on (story, script, scene plan). Copy/cover/caption may
      // still be explored.
      stages: { S3r: "high", S4a: "critical", S4: "critical", S5: "high", S6: "critical", S9: "high", S12: "critical" },
    },
    quality_floor: { first_pass_rate: 0.5 },
    exploration: { enabled: true, rate: 0.15, seed: "reel-it", stages: [] },
    pins: { stages: {}, roles: {} },
    roles: {},
    fallback: [],
    scoreboard: { min_n: 3, weights: { quality: 1, time: 0.2, cost: 0.1 } },
    source: null,
  };
}

function num(v: unknown, fallback: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : fallback;
}

function strList(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => String(x)).filter((x) => x && !x.startsWith("<"));
}

function strMap(v: unknown): Record<string, string> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const s = typeof val === "string" ? val.trim() : "";
    if (s && !s.startsWith("<")) out[k] = s;
  }
  return out;
}

function difficultyMap(v: unknown): Record<string, Difficulty> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, Difficulty> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const d = String(val) as Difficulty;
    if (DIFFICULTIES.includes(d)) out[k] = d;
  }
  return out;
}

/** Merge a raw YAML policy over the defaults. Exported for tests. */
export function normalizePolicyConfig(raw: unknown, source: string | null = null): PolicyConfig {
  const cfg = defaultPolicyConfig();
  cfg.source = source;
  const r = (raw ?? {}) as Record<string, unknown>;
  const section = <T extends Record<string, unknown>>(name: string): Partial<T> => {
    const v = r[name];
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Partial<T>) : {};
  };

  const w = section<PolicyConfig["weights"]>("weights");
  cfg.weights = {
    quality: num(w.quality, cfg.weights.quality),
    cost: num(w.cost, cfg.weights.cost),
    time: num(w.time, cfg.weights.time),
    failure: num(w.failure, cfg.weights.failure),
  };

  const p = section<PolicyConfig["prior"]>("prior");
  cfg.prior = {
    first_pass_rate: Math.max(0, Math.min(1, num(p.first_pass_rate, cfg.prior.first_pass_rate))),
    weight: Math.max(0, num(p.weight, cfg.prior.weight)),
  };

  const rec = section<PolicyConfig["recency"]>("recency");
  cfg.recency = { half_life_days: Math.max(1, num(rec.half_life_days, cfg.recency.half_life_days)) };

  const t = section<PolicyConfig["trust"]>("trust");
  cfg.trust = { min_samples: Math.max(0, num(t.min_samples, cfg.trust.min_samples)) };

  const b = section<PolicyConfig["budget"]>("budget");
  const maxCost = b.max_cost_per_pass_usd;
  cfg.budget = {
    max_cost_per_pass_usd: typeof maxCost === "number" && Number.isFinite(maxCost) ? maxCost
      : maxCost === null ? null : cfg.budget.max_cost_per_pass_usd,
    default_cost_per_pass_usd: Math.max(0, num(b.default_cost_per_pass_usd, cfg.budget.default_cost_per_pass_usd)),
    default_seconds_per_pass: Math.max(1, num(b.default_seconds_per_pass, cfg.budget.default_seconds_per_pass)),
  };

  const ct = section<PolicyConfig["cost_tier"]>("cost_tier");
  const mode = String(ct.mode ?? cfg.cost_tier.mode) as CostTierMode;
  cfg.cost_tier = {
    mode: TIER_MODES.includes(mode) ? mode : "free_first_paid_fallback",
    free_models: strList(ct.free_models),
    paid_models: strList(ct.paid_models),
  };

  const d = section<PolicyConfig["difficulty"]>("difficulty");
  const def = String(d.default ?? cfg.difficulty.default) as Difficulty;
  cfg.difficulty = {
    default: DIFFICULTIES.includes(def) ? def : "standard",
    stages: { ...cfg.difficulty.stages, ...difficultyMap(d.stages) },
  };

  const e = section<PolicyConfig["exploration"]>("exploration");
  cfg.exploration = {
    enabled: e.enabled === undefined ? cfg.exploration.enabled : Boolean(e.enabled),
    rate: Math.max(0, Math.min(1, num(e.rate, cfg.exploration.rate))),
    seed: typeof e.seed === "string" && e.seed ? e.seed : cfg.exploration.seed,
    stages: strList(e.stages),
  };

  const qf = section<PolicyConfig["quality_floor"]>("quality_floor");
  cfg.quality_floor = {
    first_pass_rate: Math.max(0, Math.min(1, num(qf.first_pass_rate, cfg.quality_floor.first_pass_rate))),
  };

  const pins = section<PolicyConfig["pins"]>("pins");
  cfg.pins = { stages: strMap(pins.stages), roles: strMap(pins.roles) };

  const roles = r.roles;
  if (roles && typeof roles === "object" && !Array.isArray(roles)) {
    for (const [role, value] of Object.entries(roles as Record<string, unknown>)) {
      const v = (value ?? {}) as { allow?: unknown; avoid?: unknown };
      cfg.roles[role] = { allow: strList(v.allow), avoid: strList(v.avoid) };
    }
  }

  cfg.fallback = strList(r.fallback);

  const sb = section<PolicyConfig["scoreboard"]>("scoreboard");
  const sbw = (sb.weights ?? {}) as Partial<PolicyConfig["scoreboard"]["weights"]>;
  cfg.scoreboard = {
    min_n: Math.max(1, Math.floor(num(sb.min_n, cfg.scoreboard.min_n))),
    weights: {
      quality: Math.max(0, num(sbw.quality, cfg.scoreboard.weights.quality)),
      time: Math.max(0, num(sbw.time, cfg.scoreboard.weights.time)),
      cost: Math.max(0, num(sbw.cost, cfg.scoreboard.weights.cost)),
    },
  };
  return cfg;
}

/** Candidate policy files, in lookup order. */
export function policyFileCandidates(roots: EngineRoots, explicit?: string): string[] {
  const out: string[] = [];
  if (explicit) out.push(resolve(explicit.startsWith("~/") ? join(process.env.HOME ?? "", explicit.slice(2)) : explicit));
  if (process.env.REEL_IT_MODEL_SELECTION) out.push(resolve(process.env.REEL_IT_MODEL_SELECTION));
  out.push(join(roots.projectRoot, "config", "model-selection.yaml"));
  out.push(join(roots.projectRoot, "config", "model-selection.example.yaml"));
  out.push(join(roots.pluginRoot, "config", "model-selection.yaml"));
  out.push(join(roots.pluginRoot, "config", "model-selection.example.yaml"));
  return out;
}

/** Load the policy config; never throws (a bad file means defaults, not a dead run). */
export function loadPolicyConfig(
  input?: string | EngineRoots | { projectRoot?: string; pluginRoot?: string },
  explicit?: string,
): PolicyConfig {
  const roots = coerceRoots((input ?? {}) as never);
  const file = policyFileCandidates(roots, explicit).find((p) => existsSync(p));
  if (!file) return defaultPolicyConfig();
  try {
    return normalizePolicyConfig(yaml.load(readFileSync(file, "utf8")), file);
  } catch {
    return defaultPolicyConfig();
  }
}

export function difficultyFor(stage: string, cfg: PolicyConfig): Difficulty {
  return cfg.difficulty.stages[stage] ?? cfg.difficulty.default;
}

/** Exploration is allowed only on low/standard-risk work, and never on a pinned stage. */
export function explorationAllowed(stage: string, cfg: PolicyConfig): boolean {
  const d = difficultyFor(stage, cfg);
  if (d === "high" || d === "critical") return false;
  if (cfg.exploration.stages.length && !cfg.exploration.stages.includes(stage)) return false;
  return cfg.exploration.enabled && cfg.exploration.rate > 0;
}
