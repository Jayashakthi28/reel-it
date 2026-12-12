// Scorecard report: docs-style markdown plus a machine-readable JSON summary.
//
// The markdown is meant to be committed and read by a human: metrics per role,
// the pick for every stage, and the reason for it. The JSON is for tooling.
import { resolveCandidates, visionModelsFor, type AgentsConfig, type AgentStageConfig } from "../pipeline/models.ts";
import type { PriceTable } from "./prices.ts";
import { computeStats, totals, type ModelStats, type StatsOptions, type Totals } from "./metrics.ts";
import { modelTier, pct, selectModel, usd, type CandidateScore, type SelectionResult } from "./policy.ts";
import { difficultyFor, type PolicyConfig } from "./selection-config.ts";
import type { ExternalGrade } from "./router-import.ts";
import type { RunRecord } from "./types.ts";

export interface ScorecardInput {
  records: RunRecord[];
  policy: PolicyConfig;
  prices: PriceTable | null;
  agents: AgentsConfig;
  statsOptions: StatsOptions;
  external?: ExternalGrade[];
  routerCli?: string;
  now?: Date;
}

export interface StagePick {
  stage: string;
  /** Agents-config key (one row per task, since panel members differ). */
  task: string;
  role: string;
  difficulty: string;
  generator: string | null;
  candidates: number;
  pick: string | null;
  reason: string;
  order: string[];
  selection: SelectionResult;
  scores: CandidateScore[];
}

export interface ScorecardJson {
  generated_at: string;
  selection_mode: "external-router" | "local-policy";
  router_cli: string | null;
  policy: {
    source: string | null;
    cost_tier: PolicyConfig["cost_tier"]["mode"];
    weights: PolicyConfig["weights"];
    prior: PolicyConfig["prior"];
    recency: PolicyConfig["recency"];
    trust: PolicyConfig["trust"];
    exploration: PolicyConfig["exploration"];
    pins: PolicyConfig["pins"];
    difficulty: PolicyConfig["difficulty"];
    fallback: string[];
    scoreboard: PolicyConfig["scoreboard"];
  };
  prices: { source: string | null; known_models: number } | null;
  totals: Totals;
  models: ModelStats[];
  stages: Omit<StagePick, "selection" | "scores">[];
  external_grades: ExternalGrade[];
}

export interface ScorecardOutput { markdown: string; json: ScorecardJson }

function stageOrderValue(stage: string | undefined): number {
  if (!stage) return 999;
  const m = stage.match(/(\d+)/);
  return m ? Number(m[1]) : 998;
}

function sortedStageEntries(agents: AgentsConfig): [string, AgentStageConfig][] {
  return Object.entries(agents.stages).sort(([ka, a], [kb, b]) => {
    const d = stageOrderValue(a.stage) - stageOrderValue(b.stage);
    return d !== 0 ? d : ka.localeCompare(kb);
  });
}

function isReviewRole(role: string): boolean {
  return role === "review";
}

function generatorFor(agents: AgentsConfig): string | null {
  const cfg = agents.stages["script-writer"];
  return cfg?.primary ?? cfg?.model ?? null;
}

/** The pick the engine would make for each configured stage, with its reason. */
export function stagePicks(input: ScorecardInput): StagePick[] {
  const generator = generatorFor(input.agents);
  const picks: StagePick[] = [];
  for (const [key, cfg] of sortedStageEntries(input.agents)) {
    const stage = cfg.stage ?? key;
    const role = cfg.router_role ?? cfg.role ?? "general";
    const isReview = isReviewRole(role);
    const candidates = resolveCandidates(cfg, input.agents, {
      pick: null, isReview, generatorModel: isReview ? generator : null,
    });
    const selection = selectModel({
      candidates, role, stage, difficulty: difficultyFor(stage, input.policy),
      records: input.records, config: input.policy, prices: input.prices,
      statsOptions: input.statsOptions, generatorModel: isReview ? generator : null,
      needsVision: Boolean(cfg.needs_vision), visionModels: visionModelsFor(cfg, input.agents),
    });
    picks.push({
      stage, task: key, role, difficulty: difficultyFor(stage, input.policy),
      generator: isReview ? generator : null,
      candidates: candidates.length,
      pick: selection.model,
      reason: selection.reason,
      order: selection.order,
      selection,
      scores: selection.candidates,
    });
  }
  return picks;
}

function roleTable(stats: ModelStats[], input: ScorecardInput): string {
  const lines = [
    "| Model | Tier | Runs | First-pass | Mean rework | Review score | Cost / pass | Time / pass | Failures | Trusted | Last seen |",
    "|---|---|---|---|---|---|---|---|---|---|---|",
  ];
  const minSamples = input.statsOptions.minSamples ?? input.policy.trust.min_samples;
  for (const s of stats) {
    lines.push([
      `\`${s.model}\``,
      modelTier(s.model, input.policy, input.prices),
      `${s.attempts}${s.first_attempts ? ` (${s.first_attempts} first)` : ""}`,
      `${pct(s.first_pass_rate)} raw / ${pct(s.smoothed_first_pass)} smoothed`,
      s.mean_rework_rounds == null ? "n/a" : s.mean_rework_rounds.toFixed(2),
      s.mean_reviewer_score == null ? "n/a" : s.mean_reviewer_score.toFixed(1),
      s.cost_per_pass_usd == null ? "unknown" : usd(s.cost_per_pass_usd),
      s.time_per_pass_sec == null ? "n/a" : `${Math.round(s.time_per_pass_sec)}s`,
      pct(s.failure_rate),
      s.trusted ? "yes" : `no (${s.effective_samples.toFixed(1)}/${minSamples})`,
      s.last_seen ? s.last_seen.slice(0, 10) : "n/a",
    ].join(" | ").replace(/^/, "| ").replace(/$/, " |"));
  }
  return lines.join("\n");
}

function stageTable(picks: StagePick[]): string {
  const lines = [
    "| Stage | Task | Role | Difficulty | Candidates | Pick | Why |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const p of picks) {
    const pick = p.pick ? `\`${p.pick}\`` : "— (no model configured)";
    lines.push(`| ${p.stage} | ${p.task} | ${p.role} | ${p.difficulty} | ${p.candidates} | ${pick} | ${escapeCell(p.reason)} |`);
  }
  return lines.join("\n");
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|");
}

function externalTable(grades: ExternalGrade[]): string {
  const lines = ["| Model | Role | Score (0-10) | Samples | Source |", "|---|---|---|---|---|"];
  for (const g of grades) {
    lines.push(`| \`${g.model}\` | ${g.role} | ${g.score.toFixed(1)} | ${g.samples ?? "n/a"} | ${g.source} |`);
  }
  return lines.join("\n");
}

export function buildScorecard(input: ScorecardInput): ScorecardOutput {
  const now = input.now ?? new Date();
  const stats = computeStats(input.records, input.statsOptions);
  const t = totals(input.records);
  const picks = stagePicks(input);
  const external = input.external ?? [];
  const mode = input.routerCli ? "external-router" : "local-policy";
  const modeLine = input.routerCli
    ? `**external router** (\`${relativeish(input.routerCli)}\`) — the router owns the pick; this table still records every run`
    : "**local policy** — the engine ranks candidates from this ledger";
  const policySource = input.policy.source ? relativeish(input.policy.source) : "built-in defaults";
  const pricesSource = input.prices?.source ? relativeish(input.prices.source) : null;

  const byRole = new Map<string, ModelStats[]>();
  for (const s of stats) {
    if (!byRole.has(s.role)) byRole.set(s.role, []);
    byRole.get(s.role)!.push(s);
  }

  const md: string[] = [
    "# Model scorecard",
    "",
    "Generated by `node --experimental-strip-types engine/scorecard/cli.ts scorecard`. Re-run it after",
    "any production batch: the numbers come from `content/ledger/runs.jsonl`, never from opinion.",
    "",
    `- Generated: ${now.toISOString().slice(0, 19).replace("T", " ")} UTC`,
    `- Selection mode: ${modeLine}`,
    `- Policy: ${policySource} — cost tier **${input.policy.cost_tier.mode}**, trust after ${input.policy.trust.min_samples} weighted first attempts, ${input.policy.recency.half_life_days}-day recency half-life`,
    `- Weights: quality ${input.policy.weights.quality}, cost ${input.policy.weights.cost}, time ${input.policy.weights.time}, failure ${input.policy.weights.failure}`,
    `- Prices: ${pricesSource ? `\`${pricesSource}\` (${input.prices?.models.size ?? 0} models)` : "no price table — costs are unknown, not zero"}`,
    "",
    "## Run totals",
    "",
    "| Metric | Value |",
    "|---|---|",
    `| Recorded attempts | ${t.records} |`,
    `| Reels | ${t.reels} |`,
    `| Passed attempts | ${t.passes} |`,
    `| Failed attempts (quota, rate limit, refusal, timeout, gate) | ${t.failures} |`,
    `| Known cost | ${usd(t.cost_usd)} over ${t.cost_known_runs} run(s) |`,
    `| Unknown-cost runs | ${t.cost_unknown_runs} |`,
    `| Wall time | ${(t.wall_sec / 60).toFixed(1)} min |`,
    `| Window | ${t.from ? t.from.slice(0, 10) : "n/a"} to ${t.to ? t.to.slice(0, 10) : "n/a"} |`,
    "",
  ];

  if (!t.records) {
    md.push(
      "No runs recorded yet. Run a reel with the pipeline (any launcher) and this table fills in.",
      "Until a model has enough evidence the engine keeps the configured order and says so in the",
      "`Why` column below — that is expected, not a bug.",
      "",
    );
  }

  md.push("## Scores by role", "");
  if (!byRole.size) {
    md.push("_No model has enough evidence to score yet._", "");
  } else {
    for (const role of [...byRole.keys()].sort()) {
      md.push(`### ${role}`, "", roleTable(byRole.get(role)!, input), "");
    }
  }
  md.push(
    "Reading the columns: **first-pass** counts only attempt 1 and is recency weighted, so a model that",
    "needs rework drags it down; **smoothed** is that rate pulled toward the prior until evidence",
    "accumulates; **cost / pass** and **time / pass** divide the total for every attempt (reworks",
    "included) by the number of passed outputs, which is the honest price of a usable result.",
    "",
    "## Current pick per stage",
    "",
    stageTable(picks),
    "",
  );

  const explored = picks.filter((p) => p.selection.exploration);
  if (explored.length) {
    md.push("Exploration choices in this plan (low/standard-risk stages only):", "");
    for (const p of explored) md.push(`- ${p.stage} (${p.role}): ${p.selection.reason}`);
    md.push("");
  }
  const pinned = picks.filter((p) => p.selection.pinned);
  if (pinned.length) {
    md.push("Pinned stages (a pin overrides scoring and the spend tier):", "");
    for (const p of pinned) md.push(`- ${p.stage}: \`${p.pick}\``);
    md.push("");
  }

  if (external.length) {
    md.push(
      "## External router grades (informational)",
      "",
      "Imported because a router CLI is configured. Used only as a prior for models with little",
      "local evidence; local runs always outweigh them.",
      "",
      externalTable(external),
      "",
    );
  }

  md.push(
    "## How to change what happens",
    "",
    "- Stage candidates: `config/agents.yaml` (`primary`, `alt_primary`, `reviewer`, `avoid`).",
    "- Weights, trust threshold, spend tier, exploration and pins: `config/model-selection.yaml`.",
    "- Money: `config/model-prices.yaml` (USD per 1M tokens; `free` is allowed; unlisted = unknown).",
    "- One-off override: put a model in `pins.stages` or pass `--pin` to the `pick` command.",
    "- Full explanation: [`docs/model-selection.md`](../docs/model-selection.md).",
    "",
  );

  const json: ScorecardJson = {
    generated_at: now.toISOString(),
    selection_mode: mode,
    router_cli: input.routerCli ? relativeish(input.routerCli) : null,
    policy: {
      // Relativized like the markdown sources above: a committed or
      // scanned scorecard.json must never carry an absolute home path.
      source: input.policy.source ? relativeish(input.policy.source) : null,
      cost_tier: input.policy.cost_tier.mode,
      weights: input.policy.weights,
      prior: input.policy.prior,
      recency: input.policy.recency,
      trust: input.policy.trust,
      exploration: input.policy.exploration,
      pins: input.policy.pins,
      difficulty: input.policy.difficulty,
      fallback: input.policy.fallback,
      scoreboard: input.policy.scoreboard,
    },
    prices: input.prices
      ? { source: input.prices.source ? relativeish(input.prices.source) : null, known_models: input.prices.models.size }
      : null,
    totals: t,
    models: stats,
    stages: picks.map(({ selection: _selection, scores: _scores, ...rest }) => rest),
    external_grades: external,
  };

  return { markdown: md.join("\n") + "\n", json };
}

/** Render an absolute path relative to the working directory, without leaking a home path. */
export function relativeish(path: string): string {
  const cwd = process.cwd();
  if (path === cwd) return ".";
  if (path.startsWith(cwd + "/")) return path.slice(cwd.length + 1);
  return path.split("/").pop() ?? path;
}
