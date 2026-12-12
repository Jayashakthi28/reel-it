// Stage x model scoreboard: which model does better on each pipeline stage.
//
// The selection policy answers "who should run this stage next?" from the same
// ledger, but it groups by (model, role). The owner's question is finer:
// compare models *inside one stage* on quality, time and cost, and recommend a
// model with alternatives. This module is pure over the run ledger, so tests
// run on fixture JSONL and production rebuilds from `content/ledger/runs.jsonl`.
//
// A model is only recommended once it has `min_n` attempts on that stage; below
// that it is shown with `too_few: true` and never wins. Quality (pass rate x
// gate score) carries the ranking; time and cost are tie-breaking penalties
// whose weights live in `config/model-selection.yaml`.
import { canonical, type AgentsConfig } from "../pipeline/models.ts";
import { scoredRecords } from "./ledger.ts";
import { costOf, type PriceTable } from "./prices.ts";
import type { RunRecord } from "./types.ts";

export interface ScoreboardWeights {
  quality: number;
  time: number;
  cost: number;
}

export interface ScoreboardOptions {
  since?: string | null;
  stage?: string | null;
  minN?: number;
  weights?: ScoreboardWeights;
  now?: Date;
}

export const DEFAULT_SCOREBOARD_MIN_N = 3;
export const DEFAULT_SCOREBOARD_WEIGHTS: ScoreboardWeights = { quality: 1, time: 0.2, cost: 0.1 };

/** Normalised error buckets the owner asked for; raw kinds stay in the ledger. */
export type ErrorBucket = "quota" | "no-output" | "invalid";

export interface StageModelStats {
  stage: string;
  model: string;
  provider: string;
  /** Attempts in the filtered window (skipped stages excluded). */
  attempts: number;
  first_attempts: number;
  passes: number;
  first_pass_rate: number | null;
  pass_rate: number;
  mean_reviewer_score: number | null;
  mean_rework_rounds: number | null;
  /** Share of attempts ending in each bucket (0..1). Missing buckets are 0. */
  error_rate_by_kind: Record<ErrorBucket, number>;
  /** Raw counts, so a 1-of-1 is not confused with a rate. */
  error_counts_by_kind: Record<ErrorBucket, number>;
  median_wall_sec: number | null;
  p90_wall_sec: number | null;
  avg_tokens_in: number | null;
  avg_tokens_out: number | null;
  avg_cost_usd: number | null;
  cost_per_pass_usd: number | null;
  /** Attempts with a known cost (the denominator behind avg/cost-per-pass). */
  cost_known_attempts: number;
  quality: number;
  composite: number;
  /** False when attempts < min_n: shown, never recommended. */
  trusted: boolean;
  rank: number;
  last_seen: string | null;
}

export interface StageScoreboard {
  stage: string;
  attempts: number;
  models: number;
  recommended: string | null;
  alternatives: string[];
  reason: string;
  too_few: boolean;
  rows: StageModelStats[];
}

export interface ScoreboardOptionsResolved {
  since: string | null;
  stage: string | null;
  min_n: number;
  weights: ScoreboardWeights;
}

export interface Scoreboard {
  generated_at: string;
  filters: { since: string | null; stage: string | null };
  min_n: number;
  weights: ScoreboardWeights;
  totals: {
    records: number;
    stages: number;
    models: number;
    from: string | null;
    to: string | null;
    cost_known_attempts: number;
    cost_unknown_attempts: number;
  };
  stages: StageScoreboard[];
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function p90(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.9) - 1))];
}

function mean(values: number[]): number | null {
  return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
}

function errorBucket(record: RunRecord): ErrorBucket | null {
  const text = `${record.note ?? ""} ${record.error ?? ""}`;
  if (record.error_kind === "quota" || record.error_kind === "rate-limit") return "quota";
  if (/missing outputs?|no outputs?|no output produced/i.test(text)) return "no-output";
  if (record.error_kind) return "invalid";
  if (record.verdict === "error" || record.verdict === "fail") return "invalid";
  return null;
}

/** Stage order: S2b before S3, unknown ids last, then alphabetical. */
export function stageOrderValue(stage: string): number {
  const m = stage.match(/^S(\d+)([a-z]?)/i);
  if (!m) return 9999;
  const minor = m[2] ? m[2].toLowerCase().charCodeAt(0) - 96 : 0;
  return Number(m[1]) * 10 + minor;
}

function compareStages(a: string, b: string): number {
  const d = stageOrderValue(a) - stageOrderValue(b);
  return d !== 0 ? d : a.localeCompare(b);
}

function stageModelStats(
  stage: string,
  model: string,
  records: RunRecord[],
  prices: PriceTable | null,
  minN: number,
): StageModelStats {
  const attempts = records.length;
  const passes = records.filter((r) => r.verdict === "pass").length;
  const first = records.filter((r) => r.attempt === 1);
  const firstPasses = first.filter((r) => r.verdict === "pass").length;
  const scores = records.map((r) => r.reviewer_score).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const score = mean(scores);
  const wall = records.map((r) => r.wall_sec).filter((v) => Number.isFinite(v) && v >= 0);
  const tokensIn = records.map((r) => r.tokens_in).filter((v): v is number => typeof v === "number" && Number.isFinite(v));
  const tokensOut = records.map((r) => r.tokens_out).filter((v): v is number => typeof v === "number" && Number.isFinite(v));

  const errorCounts: Record<ErrorBucket, number> = { quota: 0, "no-output": 0, invalid: 0 };
  for (const r of records) {
    const kind = errorBucket(r);
    if (kind) errorCounts[kind] += 1;
  }
  const errorRate: Record<ErrorBucket, number> = {
    quota: attempts ? errorCounts.quota / attempts : 0,
    "no-output": attempts ? errorCounts["no-output"] / attempts : 0,
    invalid: attempts ? errorCounts.invalid / attempts : 0,
  };

  // Cost: a launcher-reported cost is already on the row. When it is absent
  // but tokens are known, price the attempt now (free models are 0).
  let knownCost = 0;
  let costRuns = 0;
  for (const r of records) {
    const cost = r.cost_usd ?? costOf(prices, r.model, r.tokens_in, r.tokens_out);
    if (cost !== null && Number.isFinite(cost)) {
      knownCost += cost;
      costRuns += 1;
    }
  }
  const avgCost = costRuns ? knownCost / costRuns : null;
  const costPerPass = passes && costRuns ? knownCost / passes : null;
  const scoreNorm = (score ?? 5) / 10;
  const quality = (passes / Math.max(1, attempts)) * scoreNorm;

  return {
    stage,
    model,
    provider: records[0]?.provider ?? (model.includes("/") ? model.slice(0, model.indexOf("/")) : "local"),
    attempts,
    first_attempts: first.length,
    passes,
    first_pass_rate: first.length ? firstPasses / first.length : null,
    pass_rate: passes / Math.max(1, attempts),
    mean_reviewer_score: score,
    mean_rework_rounds: mean(records.map((r) => r.rework_rounds)),
    error_rate_by_kind: errorRate,
    error_counts_by_kind: errorCounts,
    median_wall_sec: median(wall),
    p90_wall_sec: p90(wall),
    avg_tokens_in: mean(tokensIn),
    avg_tokens_out: mean(tokensOut),
    avg_cost_usd: avgCost,
    cost_per_pass_usd: costPerPass,
    cost_known_attempts: costRuns,
    quality,
    composite: 0,
    trusted: attempts >= minN,
    rank: 0,
    last_seen: records.map((r) => r.ts).sort().pop() ?? null,
  };
}

/**
 * Composite utility inside one stage. Quality is absolute (0..1); time and
 * cost are relative to the best observed model in the same stage. An unknown
 * cost gets a neutral half score so it is neither rewarded nor punished, and a
 * genuinely free model (cost 0) gets the full cost score.
 */
function scoreStage(rows: StageModelStats[], weights: ScoreboardWeights): void {
  const times = rows.map((r) => r.median_wall_sec).filter((v): v is number => v !== null && v > 0);
  const costs = rows.map((r) => r.cost_per_pass_usd).filter((v): v is number => v !== null && v > 0);
  const bestTime = times.length ? Math.min(...times) : null;
  const bestCost = costs.length ? Math.min(...costs) : null;
  const weightSum = weights.quality + weights.time + weights.cost || 1;

  for (const row of rows) {
    const timeScore = row.median_wall_sec === null || bestTime === null ? 0.5
      : row.median_wall_sec <= 0 ? 1
        : Math.min(1, bestTime / row.median_wall_sec);
    const costScore = row.cost_per_pass_usd === null ? 0.5
      : row.cost_per_pass_usd === 0 ? 1
        : bestCost === null ? 0.5 : Math.min(1, bestCost / row.cost_per_pass_usd);
    row.composite = (weights.quality * row.quality + weights.time * timeScore + weights.cost * costScore) / weightSum;
  }

  rows.sort((a, b) => {
    if (b.composite !== a.composite) return b.composite - a.composite;
    if (b.quality !== a.quality) return b.quality - a.quality;
    const at = a.median_wall_sec ?? Number.POSITIVE_INFINITY;
    const bt = b.median_wall_sec ?? Number.POSITIVE_INFINITY;
    if (at !== bt) return at - bt;
    const ac = a.cost_per_pass_usd ?? Number.POSITIVE_INFINITY;
    const bc = b.cost_per_pass_usd ?? Number.POSITIVE_INFINITY;
    if (ac !== bc) return ac - bc;
    return a.model.localeCompare(b.model);
  });
  rows.forEach((row, i) => { row.rank = i + 1; });
}

function pct(value: number | null): string {
  return value === null ? "n/a" : `${Math.round(value * 100)}%`;
}

function modelsKey(model: string): string {
  return canonical(model);
}

function reasonFor(row: StageModelStats): string {
  const parts = [
    `n=${row.attempts}`,
    `pass ${pct(row.pass_rate)}`,
    row.first_pass_rate === null ? null : `first-pass ${pct(row.first_pass_rate)}`,
    row.mean_reviewer_score === null ? null : `score ${row.mean_reviewer_score.toFixed(1)}`,
    row.median_wall_sec === null ? null : `median ${Math.round(row.median_wall_sec)}s`,
    row.cost_per_pass_usd === null
      ? (row.cost_known_attempts ? null : "cost unknown")
      : `$${row.cost_per_pass_usd.toFixed(4)}/pass`,
  ].filter((x): x is string => Boolean(x));
  return parts.join(", ");
}

/** Build the whole scoreboard from raw records. */
export function buildStageScoreboard(
  records: RunRecord[],
  opts: ScoreboardOptions = {},
  prices: PriceTable | null = null,
): Scoreboard {
  const minN = Math.max(1, Math.floor(opts.minN ?? DEFAULT_SCOREBOARD_MIN_N));
  const weights = opts.weights ?? DEFAULT_SCOREBOARD_WEIGHTS;
  const sinceMs = opts.since ? Date.parse(opts.since) : null;
  if (opts.since && Number.isNaN(sinceMs)) throw new Error(`invalid --since date: ${opts.since}`);

  let rows = scoredRecords(records).filter((r) => r.model && r.model !== "unknown");
  if (sinceMs !== null) rows = rows.filter((r) => Date.parse(r.ts) >= sinceMs!);
  if (opts.stage) rows = rows.filter((r) => r.stage === opts.stage);

  const groups = new Map<string, Map<string, RunRecord[]>>();
  for (const r of rows) {
    if (!groups.has(r.stage)) groups.set(r.stage, new Map());
    const byModel = groups.get(r.stage)!;
    const key = modelsKey(r.model);
    if (!byModel.has(key)) byModel.set(key, []);
    byModel.get(key)!.push(r);
  }

  const stages: StageScoreboard[] = [];
  for (const stage of [...groups.keys()].sort(compareStages)) {
    const stageRows: StageModelStats[] = [];
    for (const recs of groups.get(stage)!.values()) {
      stageRows.push(stageModelStats(stage, recs[0].model, recs, prices, minN));
    }
    scoreStage(stageRows, weights);
    const trusted = stageRows.filter((r) => r.trusted);
    const recommended = trusted[0] ?? null;
    const alternatives = trusted.slice(1, 3).map((r) => r.model);
    const tooFew = trusted.length === 0;
    const reason = recommended
      ? reasonFor(recommended)
      : stageRows.length
        ? `too few attempts: best model has ${Math.max(...stageRows.map((r) => r.attempts))} of ${minN} needed`
        : "no attempts recorded";
    stages.push({
      stage,
      attempts: stageRows.reduce((n, r) => n + r.attempts, 0),
      models: stageRows.length,
      recommended: recommended?.model ?? null,
      alternatives,
      reason,
      too_few: tooFew,
      rows: stageRows,
    });
  }

  const times = rows.map((r) => r.ts).sort();
  const totalCostKnown = stages.reduce((n, s) => n + s.rows.reduce((m, r) => m + r.cost_known_attempts, 0), 0);
  return {
    generated_at: (opts.now ?? new Date()).toISOString(),
    filters: { since: opts.since ?? null, stage: opts.stage ?? null },
    min_n: minN,
    weights,
    totals: {
      records: rows.length,
      stages: stages.length,
      models: new Set(rows.map((r) => modelsKey(r.model))).size,
      from: times[0] ?? null,
      to: times[times.length - 1] ?? null,
      cost_known_attempts: totalCostKnown,
      cost_unknown_attempts: rows.length - totalCostKnown,
    },
    stages,
  };
}

/** Stable index for the portal: one row per stage x model, plus recommendations. */
export function stageRows(board: Scoreboard): StageModelStats[] {
  return board.stages.flatMap((s) => s.rows);
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function usd(value: number | null): string {
  return value === null ? "n/a" : value === 0 ? "free" : `$${value.toFixed(4)}`;
}

function tokenPair(a: number | null, b: number | null): string {
  if (a === null && b === null) return "n/a";
  return `${a === null ? "?" : Math.round(a)} / ${b === null ? "?" : Math.round(b)}`;
}

export function renderScoreboardMarkdown(board: Scoreboard): string {
  const lines: string[] = [
    "# Model scoreboard by stage",
    "",
    "Generated by `node --experimental-strip-types engine/pipeline/cli.ts scoreboard`. Every number comes",
    "from the run ledger (`content/ledger/runs.jsonl`); no model was asked how good it is.",
    "",
    `- Generated: ${board.generated_at.slice(0, 19).replace("T", " ")} UTC`,
    `- Window: ${board.filters.since ? `since ${board.filters.since}` : "all time"}${board.filters.stage ? `, stage ${board.filters.stage}` : ""}`,
    `- Trust: a model needs ${board.min_n} attempts on a stage before it can be recommended`,
    `- Weights: quality ${board.weights.quality}, time ${board.weights.time}, cost ${board.weights.cost} (quality is the anchor; time then cost break ties)`,
    `- Records: ${board.totals.records} across ${board.totals.stages} stage(s) and ${board.totals.models} model(s)`,
    `- Cost data: ${board.totals.cost_known_attempts} attempt(s) priced, ${board.totals.cost_unknown_attempts} unknown`,
    "",
    "Cost per passed output counts every attempt, rework included, divided by the attempts that passed.",
    "An unknown cost is shown as `n/a`, never as zero; a genuinely free model is `free`.",
    "",
  ];

  if (!board.stages.length) {
    lines.push("No attempts matched. Run a reel through the pipeline, then run this command again.", "");
    return lines.join("\n");
  }

  lines.push("## Recommendations", "");
  lines.push("| Stage | Recommended | Alternatives | Why |");
  lines.push("|---|---|---|---|");
  for (const s of board.stages) {
    const rec = s.recommended ? `\`${s.recommended}\`` : (s.too_few ? "_too few_" : "_none_");
    const alts = s.alternatives.length ? s.alternatives.map((m) => `\`${m}\``).join(", ") : "—";
    lines.push(`| ${s.stage} | ${rec} | ${alts} | ${escapeCell(s.reason)} |`);
  }
  lines.push("");

  for (const s of board.stages) {
    lines.push(`## ${s.stage}`, "");
    lines.push(`| Model | Rank | n | Pass | 1st pass | Score | Rework | Errors (quota/no-output/invalid) | Median | p90 | Tokens avg (in/out) | Cost/attempt | Cost/pass | Composite | Trust |`);
    lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const r of s.rows) {
      const errors = `${r.error_counts_by_kind.quota}/${r.error_counts_by_kind["no-output"]}/${r.error_counts_by_kind.invalid}`;
      lines.push([
        `\`${r.model}\``,
        String(r.rank),
        String(r.attempts),
        pct(r.pass_rate),
        pct(r.first_pass_rate),
        r.mean_reviewer_score === null ? "n/a" : r.mean_reviewer_score.toFixed(1),
        r.mean_rework_rounds === null ? "n/a" : r.mean_rework_rounds.toFixed(2),
        errors,
        r.median_wall_sec === null ? "n/a" : `${Math.round(r.median_wall_sec)}s`,
        r.p90_wall_sec === null ? "n/a" : `${Math.round(r.p90_wall_sec)}s`,
        tokenPair(r.avg_tokens_in, r.avg_tokens_out),
        usd(r.avg_cost_usd),
        usd(r.cost_per_pass_usd),
        r.composite.toFixed(3),
        r.trusted ? "yes" : `too few (${r.attempts}/${board.min_n})`,
      ].map((cell) => escapeCell(cell)).join(" | ").replace(/^/, "| ").replace(/$/, " |"));
    }
    lines.push("");
    if (s.recommended) {
      const row = s.rows.find((r) => r.model === s.recommended);
      lines.push(`Recommended because: ${row ? reasonFor(row) : s.reason}.`, "");
    } else {
      lines.push(`No recommendation: ${s.reason}.`, "");
    }
  }

  lines.push(
    "## How to change what happens",
    "",
    "- Stage candidates: `config/agents.yaml` (`primary`, `alt_primary`, `reviewer`, `avoid`).",
    "- Weights, trust threshold and spend tier: `config/model-selection.yaml` (see `scoreboard:`).",
    "- Prices: `config/model-prices.yaml` (USD per 1M tokens; `free` is allowed; unlisted = unknown).",
    "- Apply a suggestion: `pipeline scoreboard --suggest-prefs` writes a diff-shaped file; review it and copy",
    "  the entries you accept into your project's model-preferences file by hand. Nothing is applied automatically.",
    "",
  );
  return lines.join("\n") + "\n";
}

export interface SuggestedPreference {
  prefer: string;
  why: string;
  fallback: string;
  vision?: boolean;
}

export interface SuggestedPrefs {
  generated_at: string;
  updated: string;
  source: string;
  note: string;
  defaults: { fallback: string; skip_when_unhealthy: boolean };
  preferences: Record<string, SuggestedPreference>;
}

/** Stage id -> agents-config task key (the agent id a project's prefs file uses). */
export function taskKeyByStage(agents: AgentsConfig | null | undefined): Map<string, string> {
  const out = new Map<string, string>();
  for (const [task, cfg] of Object.entries(agents?.stages ?? {})) {
    if (cfg.stage) out.set(cfg.stage, task);
  }
  return out;
}

/**
 * Shape recommendations like a project model-preferences file. Keys are agent
 * ids when `config/agents.yaml` maps a stage to one, otherwise the stage id.
 * This is a suggestion file, not a config: the caller reviews and applies it.
 */
export function buildSuggestedPrefs(
  board: Scoreboard,
  agents: AgentsConfig | null | undefined,
  now: Date = new Date(),
): SuggestedPrefs {
  const taskKey = taskKeyByStage(agents);
  const preferences: Record<string, SuggestedPreference> = {};
  for (const s of board.stages) {
    if (!s.recommended) continue;
    const key = taskKey.get(s.stage) ?? s.stage;
    const cfg = agents?.stages?.[key];
    const pref: SuggestedPreference = {
      prefer: s.recommended,
      why: `${s.stage} evidence: ${s.reason}.`,
      fallback: s.alternatives.length
        ? s.alternatives.map((m) => `\`${m}\``).join(", ")
        : "engine selection policy (next-best scored model)",
    };
    if (cfg?.needs_vision) pref.vision = true;
    preferences[key] = pref;
  }
  return {
    generated_at: now.toISOString(),
    updated: now.toISOString().slice(0, 10),
    source: "engine/pipeline/cli.ts scoreboard --suggest-prefs",
    note:
      "SUGGESTION ONLY — nothing here is applied automatically. Review each entry, then copy the ones " +
      "you accept into your project's model-preferences file. Keys are agent ids from config/agents.yaml " +
      "when a stage maps to one, otherwise stage ids.",
    defaults: { fallback: "engine selection policy", skip_when_unhealthy: true },
    preferences,
  };
}

/** Parse a --since value: a date (YYYY-MM-DD) or a duration like 30d / 12h. */
export function parseSince(value: string, now: Date = new Date()): string {
  const trimmed = value.trim();
  const rel = trimmed.match(/^(\d+)\s*([dhw])$/i);
  if (rel) {
    const amount = Number(rel[1]);
    const ms = rel[2].toLowerCase() === "h" ? 3_600_000 : rel[2].toLowerCase() === "d" ? 86_400_000 : 604_800_000;
    return new Date(now.getTime() - amount * ms).toISOString();
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) throw new Error(`invalid --since "${value}" (use YYYY-MM-DD or 30d)`);
  return new Date(parsed).toISOString();
}
