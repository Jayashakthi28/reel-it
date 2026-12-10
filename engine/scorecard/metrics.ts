// Metrics per (model, role), computed from the run ledger.
//
// Everything is derived and explainable in one screen:
//   - first-pass pass rate: share of first attempts (attempt 1) whose gate passed,
//     recency weighted, then Bayesian-smoothed toward a prior so one lucky run
//     cannot outrank a proven model;
//   - mean rework rounds: recency-weighted mean of (attempt - 1) over passing runs;
//   - mean reviewer score: recency-weighted mean of the gate's 1-10 score;
//   - cost per passed output: SUM(cost of every attempt, reworks included) / passes;
//   - time per passed output: same shape with wall seconds;
//   - failure/quota rate: share of attempts that ended in quota, rate-limit,
//     refusal or timeout, which is what makes a model expensive in practice.
import { canonical } from "../pipeline/models.ts";
import { scoredRecords } from "./ledger.ts";
import type { Difficulty, RunRecord } from "./types.ts";

export interface StatsOptions {
  now?: Date;
  halfLifeDays?: number;
  priorFirstPass?: number;
  priorWeight?: number;
  minSamples?: number;
  /** Pre-computed priors (0..1) keyed `${canonical(model)}|${role}` or `*` for any role. */
  external?: Map<string, number>;
}

export interface ModelStats {
  model: string;
  provider: string;
  role: string;
  /** Raw attempts in the recency window. */
  attempts: number;
  /** Attempts that were the first try at their stage (attempt === 1). */
  first_attempts: number;
  /** Attempts that passed their gate (the denominator of cost per pass). */
  passes: number;
  /** Weighted sum of evidence (used for the trust threshold and smoothing). */
  effective_samples: number;
  first_pass_rate: number;
  smoothed_first_pass: number;
  mean_rework_rounds: number | null;
  mean_reviewer_score: number | null;
  cost_per_pass_usd: number | null;
  time_per_pass_sec: number | null;
  failure_rate: number;
  quota_rate: number;
  /** Rework events routed back to this model by a later review (informational). */
  routed_rejections: number;
  last_seen: string | null;
  trusted: boolean;
  /** Stage ids this model was used on, most recent first. */
  stages: string[];
}

const FAILURE_KINDS = new Set(["quota", "rate-limit", "refusal", "timeout"]);

export function defaults(opts: StatsOptions = {}): Required<Omit<StatsOptions, "external">> & { external: Map<string, number> } {
  return {
    now: opts.now ?? new Date(),
    halfLifeDays: opts.halfLifeDays ?? 30,
    priorFirstPass: opts.priorFirstPass ?? 0.6,
    priorWeight: opts.priorWeight ?? 4,
    minSamples: opts.minSamples ?? 3,
    external: opts.external ?? new Map(),
  };
}

/** Recency weight: 0.5 ** (age_days / half_life_days), floored so old runs still count a little. */
export function recencyWeight(ts: string, now: Date, halfLifeDays: number): number {
  const ageMs = Math.max(0, now.getTime() - Date.parse(ts));
  const ageDays = ageMs / 86_400_000;
  const life = Math.max(1, halfLifeDays);
  return Math.max(0.01, Math.pow(0.5, ageDays / life));
}

export function statsKey(model: string, role: string): string {
  return `${canonical(model)}|${role}`;
}

function priorFor(model: string, role: string, external: Map<string, number>, fallback: number): number {
  const exact = external.get(statsKey(model, role));
  if (typeof exact === "number" && Number.isFinite(exact)) return exact;
  const anyRole = external.get(`${canonical(model)}|*`);
  if (typeof anyRole === "number" && Number.isFinite(anyRole)) return anyRole;
  return fallback;
}

function weightedMean(pairs: { value: number; weight: number }[]): number | null {
  if (!pairs.length) return null;
  let sum = 0;
  let w = 0;
  for (const p of pairs) { sum += p.value * p.weight; w += p.weight; }
  return w > 0 ? sum / w : null;
}

export interface StatsGroup { model: string; role: string; records: RunRecord[] }

/** Group records by (model, role). Skips skipped stages and records with no model. */
export function groupByModelRole(records: RunRecord[]): StatsGroup[] {
  const groups = new Map<string, StatsGroup>();
  for (const r of scoredRecords(records)) {
    if (!r.model) continue;
    const key = statsKey(r.model, r.role ?? "general");
    let g = groups.get(key);
    if (!g) { g = { model: r.model, role: r.role ?? "general", records: [] }; groups.set(key, g); }
    g.records.push(r);
  }
  return [...groups.values()];
}

/** Metrics for one (model, role) group. */
export function statsForGroup(group: StatsGroup, opts: StatsOptions = {}): ModelStats {
  const o = defaults(opts);
  const recs = group.records.filter((r) => r.verdict !== "skipped");
  const attempts = recs.filter((r) => !r.note?.startsWith("routed rejection"));
  const rejections = recs.filter((r) => r.note?.startsWith("routed rejection"));
  let firstPassW = 0;
  let firstPassTotalW = 0;
  let firstAttempts = 0;
  for (const r of attempts) {
    if (r.attempt !== 1) continue;
    firstAttempts++;
    const w = recencyWeight(r.ts, o.now, o.halfLifeDays);
    firstPassTotalW += w;
    if (r.verdict === "pass") firstPassW += w;
  }
  const prior = priorFor(group.model, group.role, o.external, o.priorFirstPass);
  const smoothed = (firstPassW + o.priorWeight * prior) / (firstPassTotalW + o.priorWeight);
  const passes = attempts.filter((r) => r.verdict === "pass").length;

  // Money and time are additive: a rework round is a real second bill.
  let cost = 0;
  let costKnown = 0;
  let wall = 0;
  for (const r of attempts) {
    if (r.cost_usd != null && Number.isFinite(r.cost_usd)) { cost += r.cost_usd; costKnown++; }
    wall += Number.isFinite(r.wall_sec) ? r.wall_sec : 0;
  }

  const rework = weightedMean(attempts
    .filter((r) => r.verdict === "pass")
    .map((r) => ({ value: Math.max(0, r.rework_rounds), weight: recencyWeight(r.ts, o.now, o.halfLifeDays) })));
  const scores = weightedMean(attempts
    .filter((r) => typeof r.reviewer_score === "number" && Number.isFinite(r.reviewer_score))
    .map((r) => ({ value: r.reviewer_score as number, weight: recencyWeight(r.ts, o.now, o.halfLifeDays) })));

  const failures = attempts.filter((r) => r.error_kind && FAILURE_KINDS.has(r.error_kind)).length;
  const quota = attempts.filter((r) => r.error_kind === "quota" || r.error_kind === "rate-limit").length;
  const stageOrder: string[] = [];
  for (const r of [...attempts].sort((a, b) => Date.parse(b.ts) - Date.parse(a.ts))) {
    if (!stageOrder.includes(r.stage)) stageOrder.push(r.stage);
  }
  const last = attempts.map((r) => r.ts).sort().at(-1) ?? null;

  return {
    model: group.model,
    provider: group.model.includes("/") ? group.model.slice(0, group.model.indexOf("/")) : "local",
    role: group.role,
    attempts: attempts.length,
    first_attempts: firstAttempts,
    passes,
    effective_samples: firstPassTotalW,
    first_pass_rate: firstAttempts ? attempts.filter((r) => r.attempt === 1 && r.verdict === "pass").length / firstAttempts : 0,
    smoothed_first_pass: Math.max(0, Math.min(1, smoothed)),
    mean_rework_rounds: rework,
    mean_reviewer_score: scores,
    cost_per_pass_usd: passes > 0 && costKnown > 0 ? cost / passes : null,
    time_per_pass_sec: passes > 0 ? wall / passes : null,
    failure_rate: attempts.length ? failures / attempts.length : 0,
    quota_rate: attempts.length ? quota / attempts.length : 0,
    routed_rejections: rejections.length,
    last_seen: last,
    trusted: firstPassTotalW >= o.minSamples,
    stages: stageOrder,
  };
}

/** Metrics for every (model, role) pair, best expected quality first. */
export function computeStats(records: RunRecord[], opts: StatsOptions = {}): ModelStats[] {
  return groupByModelRole(records)
    .map((g) => statsForGroup(g, opts))
    .sort((a, b) => b.smoothed_first_pass - a.smoothed_first_pass || a.model.localeCompare(b.model));
}

export function findStats(stats: ModelStats[], model: string, role: string): ModelStats | null {
  const key = statsKey(model, role);
  return stats.find((s) => statsKey(s.model, s.role) === key) ?? null;
}

export interface Totals {
  records: number;
  reels: number;
  passes: number;
  failures: number;
  cost_usd: number;
  cost_known_runs: number;
  cost_unknown_runs: number;
  wall_sec: number;
  from: string | null;
  to: string | null;
  difficulty: Record<Difficulty, number>;
}

export function totals(records: RunRecord[]): Totals {
  const scored = scoredRecords(records);
  const t: Totals = {
    records: scored.length, reels: 0, passes: 0, failures: 0,
    cost_usd: 0, cost_known_runs: 0, cost_unknown_runs: 0, wall_sec: 0,
    from: null, to: null,
    difficulty: { low: 0, standard: 0, high: 0, critical: 0 },
  };
  const reels = new Set<string>();
  for (const r of scored) {
    reels.add(r.reel);
    if (r.verdict === "pass") t.passes++;
    if (r.error_kind) t.failures++;
    if (r.cost_usd != null && Number.isFinite(r.cost_usd)) { t.cost_usd += r.cost_usd; t.cost_known_runs++; }
    else t.cost_unknown_runs++;
    t.wall_sec += Number.isFinite(r.wall_sec) ? r.wall_sec : 0;
    if (r.difficulty in t.difficulty) t.difficulty[r.difficulty]++;
    if (!t.from || r.ts < t.from) t.from = r.ts;
    if (!t.to || r.ts > t.to) t.to = r.ts;
  }
  t.reels = reels.size;
  return t;
}
