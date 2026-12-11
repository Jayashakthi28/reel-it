// Selection policy: which model should run this stage, and why.
//
// Deterministic, seeded and explainable:
//   1. pin (config stage pin, then role pin) wins outright;
//   2. every candidate gets one utility number:
//        w_quality * smoothed first-pass rate
//      - w_cost * (cost per pass / candidate median)
//      - w_time * (time per pass / candidate median)
//      - w_failure * failure rate
//   3. the best TRUSTED candidate (enough recency-weighted samples) wins;
//   4. if no candidate is trusted, config order wins and the reason says so;
//   5. on low/standard-risk stages a seeded roll may explore an under-sampled
//      candidate; high and critical stages never explore;
//   6. the full ranked list is returned as the fallback chain — the runner walks it
//      when a model reports a quota or rate-limit error.
import { canonical, sameModel } from "../pipeline/models.ts";
import { findStats, statsForGroup, groupByModelRole, type ModelStats, type StatsOptions } from "./metrics.ts";
import { defaultPolicyConfig, explorationAllowed, difficultyFor, type PolicyConfig } from "./selection-config.ts";
import type { PriceTable } from "./prices.ts";
import type { Difficulty, RunRecord } from "./types.ts";

/** Spend tier of a model: free, unknown (no price data), or paid. */
export type CostTier = "free" | "unknown" | "paid";

const TIER_RANK: Record<CostTier, number> = { free: 0, unknown: 1, paid: 2 };

export function modelTier(model: string, cfg: PolicyConfig, prices?: PriceTable | null): CostTier {
  if (inList(model, cfg.cost_tier.free_models)) return "free";
  if (inList(model, cfg.cost_tier.paid_models)) return "paid";
  const entry = prices?.models.get(canonical(model));
  if (entry) return entry.free ? "free" : "paid";
  return "unknown";
}

export interface CandidateScore {
  model: string;
  /** True when the (model, role) pair has at least `trust.min_samples` evidence. */
  trusted: boolean;
  /** Spend tier from the price table and policy lists. */
  tier: CostTier;
  /** Bayesian-smoothed first-pass rate used for quality. */
  quality: number;
  /** Cost per passed output in USD (observed, or the configured default). */
  cost_per_pass_usd: number;
  time_per_pass_sec: number;
  failure_rate: number;
  /** Combined utility: higher is better. */
  utility: number;
  /** Set when the candidate cannot be used (budget cap, allow/avoid, generator). */
  excluded: string | null;
  stats: ModelStats | null;
}

export interface SelectInput {
  candidates: string[];
  role: string;
  stage: string;
  reel?: string;
  agent?: string;
  round?: number;
  difficulty?: Difficulty;
  /** Model that generated the artifact under review; never a valid reviewer. */
  generatorModel?: string | null;
  /** When true, only vision-capable models (visionModels) are usable. */
  needsVision?: boolean;
  /** Vision-capable model list (canonical comparison); empty = unknown, no filtering. */
  visionModels?: string[];
  records?: RunRecord[];
  stats?: ModelStats[];
  config?: PolicyConfig;
  statsOptions?: StatsOptions;
  /** Price table used to classify free vs paid models for the cost-tier policy. */
  prices?: PriceTable | null;
  /** Optional explicit pin (CLI --pin). Wins over config pins. */
  pin?: string | null;
}

export interface SelectionResult {
  model: string | null;
  role: string;
  stage: string;
  difficulty: Difficulty;
  reason: string;
  /** Explored an under-sampled model on purpose. */
  exploration: boolean;
  exploration_roll: number | null;
  candidates: CandidateScore[];
  /** Final fallback chain: pick first, then everything usable. */
  order: string[];
  pinned: boolean;
}

/** FNV-1a over a seed+key, mapped to [0, 1). Pure and stable across processes. */
export function hashUnit(seed: string, key: string): number {
  let h = 0x811c9dc5;
  const s = `${seed}:${key}`;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % 1_000_000) / 1_000_000;
}

function median(values: number[]): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function dedupe(models: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of models) {
    const m = (raw ?? "").trim();
    if (!m) continue;
    const can = canonical(m);
    if (seen.has(can)) continue;
    seen.add(can);
    out.push(m);
  }
  return out;
}

function inList(model: string, list: string[]): boolean {
  return list.some((entry) => sameModel(entry, model));
}

/** Apply allow/avoid, the generator rule, and the vision rule; returns the model list plus exclusions. */
function filterCandidates(input: SelectInput, cfg: PolicyConfig): { model: string; excluded: string | null }[] {
  const roleRules = cfg.roles[input.role] ?? { allow: [], avoid: [] };
  const visionList = input.needsVision ? (input.visionModels ?? []) : [];
  const out: { model: string; excluded: string | null }[] = [];
  for (const model of dedupe([...input.candidates, ...cfg.fallback])) {
    let excluded: string | null = null;
    if (input.generatorModel && sameModel(input.generatorModel, model)) excluded = "generator (reviewer must differ)";
    else if (inList(model, roleRules.avoid)) excluded = "role avoid list";
    else if (roleRules.allow.length && !inList(model, roleRules.allow)) excluded = "not in role allow list";
    else if (visionList.length && !inList(model, visionList)) excluded = "not vision-capable (needs_vision stage)";
    out.push({ model, excluded });
  }
  return out;
}

/**
 * Rank candidates for one stage and role. Pure: same records + config + inputs
 * give the same answer, which is what makes a run reproducible and auditable.
 */
export function selectModel(input: SelectInput): SelectionResult {
  const cfg = input.config ?? defaultPolicyConfig();
  const difficulty = input.difficulty ?? difficultyFor(input.stage, cfg);
  const statsOpts: StatsOptions = {
    halfLifeDays: cfg.recency?.half_life_days,
    priorFirstPass: cfg.prior?.first_pass_rate,
    priorWeight: cfg.prior?.weight,
    minSamples: cfg.trust?.min_samples,
    ...input.statsOptions,
  };
  const stats = input.stats ?? (input.records
    ? groupByModelRole(input.records).map((g) => statsForGroup(g, statsOpts))
    : []);

  if (input.candidates.length === 0) {
    return {
      model: null, role: input.role, stage: input.stage, difficulty,
      reason: "no model configured for this stage (placeholder or missing entry in config/agents.yaml)",
      exploration: false, exploration_roll: null, candidates: [], order: [], pinned: false,
    };
  }

  const filtered = filterCandidates(input, cfg);
  const mode = cfg.cost_tier.mode;
  let usableModels = filtered.filter((c) => !c.excluded).map((c) => c.model);
  let tierNote = "";

  // free_only: only models that are provably free may run. If that removes every
  // candidate, keep the config list and say so loudly rather than deadlocking a reel.
  if (mode === "free_only") {
    const free = usableModels.filter((m) => modelTier(m, cfg, input.prices) === "free");
    if (free.length) usableModels = free;
    else tierNote = "free_only: no provably free candidate (add a price entry or free_models); using config candidates. ";
  }

  const makeScore = (model: string): CandidateScore => {
    const st = findStats(stats, model, input.role);
    return {
      model,
      trusted: st?.trusted ?? false,
      tier: modelTier(model, cfg, input.prices),
      quality: st?.smoothed_first_pass ?? cfg.prior.first_pass_rate,
      cost_per_pass_usd: st?.cost_per_pass_usd ?? cfg.budget.default_cost_per_pass_usd,
      time_per_pass_sec: st?.time_per_pass_sec ?? cfg.budget.default_seconds_per_pass,
      failure_rate: st?.failure_rate ?? 0,
      utility: 0,
      excluded: null,
      stats: st,
    };
  };

  const scores = usableModels.map(makeScore);
  if (!scores.length) {
    return {
      model: null, role: input.role, stage: input.stage, difficulty,
      reason: "no usable candidate (avoid lists / generator rule removed all)", exploration: false,
      exploration_roll: null, candidates: [], order: [], pinned: false,
    };
  }

  const costRef = Math.max(1e-6, median(scores.map((s) => s.cost_per_pass_usd)));
  const timeRef = Math.max(1, median(scores.map((s) => s.time_per_pass_sec)));
  const w = cfg.weights;
  for (const s of scores) {
    s.utility = w.quality * s.quality
      - w.cost * (s.cost_per_pass_usd / costRef)
      - w.time * (s.time_per_pass_sec / timeRef)
      - w.failure * s.failure_rate;
  }

  // Budget cap: a model that has provably cost more per passed output than the
  // configured ceiling is skipped, unless that leaves nothing to run.
  const cap = cfg.budget.max_cost_per_pass_usd;
  if (cap != null) {
    const under = scores.filter((s) => s.stats?.cost_per_pass_usd == null || s.stats.cost_per_pass_usd <= cap);
    if (under.length) {
      for (const s of scores) {
        if (!under.includes(s)) s.excluded = `cost per pass above cap ($${cap.toFixed(2)})`;
      }
    }
  }
  const live = scores.filter((s) => !s.excluded);
  const base: SelectionResult = {
    model: null, role: input.role, stage: input.stage, difficulty,
    reason: tierNote, exploration: false, exploration_roll: null,
    candidates: [
      ...scores,
      ...filtered.filter((c) => c.excluded).map((c): CandidateScore => ({
        model: c.model, trusted: false, tier: modelTier(c.model, cfg, input.prices), quality: 0,
        cost_per_pass_usd: 0, time_per_pass_sec: 0, failure_rate: 0, utility: -Infinity,
        excluded: c.excluded, stats: findStats(stats, c.model, input.role),
      })),
    ],
    order: [], pinned: false,
  };

  if (!live.length) {
    return { ...base, reason: base.reason + "every candidate is over the cost cap; keeping config order" };
  }

  // 1. Pins override every score, tier policy and exploration.
  const pin = input.pin?.trim() || cfg.pins.stages[input.stage] || cfg.pins.roles[input.role] || "";
  if (pin) {
    const hit = live.find((s) => sameModel(s.model, pin));
    if (hit) {
      return {
        ...base, model: hit.model, pinned: true,
        reason: base.reason + `pinned to ${hit.model} (manual pin overrides scoring and tier policy; samples=${hit.stats?.attempts ?? 0})`,
        order: [hit.model, ...rankRest(live, hit.model).map((s) => s.model)],
      };
    }
    base.reason += `pin "${pin}" is not a usable candidate; scoring instead. `;
  }

  // Tier-major ordering: free before unknown before paid. Under "any" utility alone decides.
  const ordered = mode === "any" ? [...live].sort(byUtility) : [...live].sort(byTierThenUtility);
  // Quality floor on critical stages: the best model that has demonstrably
  // cleared the floor, not the cheapest plausible one. It never promotes a
  // worse spend tier (a free-first project stays free-first); with no candidate
  // above the floor nothing is filtered, so an evidence-free project still runs.
  const floor = cfg.quality_floor?.first_pass_rate ?? 0;
  let pool = ordered;
  if (difficulty === "critical" && floor > 0) {
    const topTier = TIER_RANK[ordered[0].tier];
    const eligible = ordered.filter((s) => s.quality >= floor && TIER_RANK[s.tier] <= topTier);
    if (eligible.length) {
      pool = eligible;
      if (eligible.length < ordered.length) {
        base.reason += `quality floor ${pct(floor)} on a critical stage removed ${ordered.length - eligible.length} candidate(s). `;
      }
    } else {
      base.reason += `no candidate clears the ${pct(floor)} quality floor; scoring all of them. `;
    }
  }
  const trusted = pool.filter((s) => s.trusted);
  const untrusted = pool.filter((s) => !s.trusted);
  const best = trusted[0] ?? null;

  // 2. Seeded exploration, low/standard risk only, and only when a trusted pick exists.
  //    Paid models are never explored unless the policy mode is "any".
  const explorable = untrusted.filter((s) => mode === "any" || s.tier !== "paid");
  if (trusted.length > 0 && explorable.length && explorationAllowed(input.stage, cfg)) {
    const key = `${input.reel ?? "-"}:${input.stage}:${input.agent ?? "-"}:r${input.round ?? 1}`;
    const roll = hashUnit(cfg.exploration.seed, key);
    base.exploration_roll = roll;
    if (roll < cfg.exploration.rate) {
      const pickIndex = Math.floor(hashUnit(`${cfg.exploration.seed}:pick`, key) * explorable.length);
      const choice = explorable[Math.min(pickIndex, explorable.length - 1)];
      return {
        ...base, model: choice.model, exploration: true,
        reason: `${base.reason}explored under-sampled ${choice.model} (${choice.tier}; roll ${roll.toFixed(3)} < rate ${cfg.exploration.rate}; `
          + `${choice.stats?.attempts ?? 0} attempt(s), difficulty ${difficulty})`,
        order: [choice.model, ...live.filter((s) => s.model !== choice.model).sort(byTierThenUtility).map((s) => s.model)],
      };
    }
  }

  // 3. Best trusted candidate; otherwise keep the config's own order.
  if (best) {
    const st = best.stats;
    return {
      ...base, model: best.model,
      reason: `${base.reason}best expected value: ${best.tier} tier, first-pass ${pct(best.quality)} (prior-smoothed), `
        + `cost ${usd(best.cost_per_pass_usd)}/pass, ${Math.round(best.time_per_pass_sec)}s/pass, `
        + `failures ${pct(best.failure_rate)} over ${st?.attempts ?? 0} run(s)`,
      order: [best.model, ...rankRest(live, best.model).map((s) => s.model)],
    };
  }

  const first = input.candidates.find((m) => live.some((s) => sameModel(s.model, m))) ?? ordered[0].model;
  return {
    ...base, model: first,
    reason: base.reason + `no trusted data yet (need ${cfg.trust.min_samples} weighted first attempts); keeping config order`,
    order: [first, ...live.filter((s) => s.model !== first).sort(byTierThenUtility).map((s) => s.model)],
  };
}

function byUtility(a: CandidateScore, b: CandidateScore): number {
  return b.utility - a.utility || a.model.localeCompare(b.model);
}

function byTierThenUtility(a: CandidateScore, b: CandidateScore): number {
  return TIER_RANK[a.tier] - TIER_RANK[b.tier] || byUtility(a, b);
}

function rankRest(scores: CandidateScore[], chosen: string): CandidateScore[] {
  return scores.filter((s) => s.model !== chosen).sort(byTierThenUtility);
}

export function pct(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "n/a";
  return `${Math.round(v * 100)}%`;
}

export function usd(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return "unknown";
  if (v === 0) return "free";
  if (v < 0.01) return `$${v.toFixed(4)}`;
  return `$${v.toFixed(2)}`;
}
