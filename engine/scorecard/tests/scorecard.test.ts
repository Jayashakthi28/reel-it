// Scorecard tests: ledger, metrics, policy, cost tiers, exploration, router
// delegation and the pipeline integration. Fake launchers and temp dirs only —
// no network, no external agent binary, no cost.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FakeLauncher, RateLimitError, type LaunchRequest, type LaunchResult,
} from "../../pipeline/launcher.ts";
import { loadAgentsConfig, resolveCandidates, RouterResolver, type Grader } from "../../pipeline/models.ts";
import { resolveRoots } from "../../pipeline/paths.ts";
import { PipelineRunner } from "../../pipeline/runner.ts";
import { appendRecord, buildRecord, classifyError, providerOf, readRecords, runsPath } from "../ledger.ts";
import { computeStats, findStats, totals } from "../metrics.ts";
import { selectModel, hashUnit } from "../policy.ts";
import { costOf, loadPriceTable, parsePriceTable } from "../prices.ts";
import { buildScorecard, stagePicks } from "../report.ts";
import { externalPriors, parseExternalGrades } from "../router-import.ts";
import { defaultPolicyConfig, normalizePolicyConfig } from "../selection-config.ts";
import type { RunRecord } from "../types.ts";

const pipelineDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "pipeline");

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function tempDir(prefix = "reel-it-scorecard-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const NOW = new Date("2026-12-11T12:00:00.000Z");

/** A complete record; override only what a test cares about. */
function rec(over: Partial<RunRecord> = {}): RunRecord {
  const base: RunRecord = {
    id: "r1", ts: NOW.toISOString(), reel: "reel-1", pack: "pack", stage: "S4", role: "write",
    difficulty: "standard", model: "model-a", provider: "local", launcher: "fake", attempt: 1,
    verdict: "pass", review_verdict: "PASS", reviewer_score: 8, rework_rounds: 0,
    tokens_in: null, tokens_out: null, cost_usd: null, wall_sec: 10,
    error_kind: null, error: null, note: null, final: true,
  };
  return { ...base, ...over };
}

const POLICY = { ...defaultPolicyConfig(), source: null };

// ---------------------------------------------------------------------------
// Ledger + prices
// ---------------------------------------------------------------------------

test("run ledger round-trips JSONL and skips a damaged line", () => {
  const dir = tempDir();
  const a = buildRecord({
    reel: "r", pack: "p", stage: "S4", role: "write", difficulty: "standard",
    model: "provider/model-a", launcher: "fake", attempt: 1, verdict: "pass",
    tokens: { input: 1000, output: 500 }, wallSec: 12, now: NOW,
  });
  appendRecord(dir, a);
  writeFileSync(runsPath(dir), readFileSync(runsPath(dir), "utf8") + "{not json}\n");
  appendRecord(dir, buildRecord({
    reel: "r", pack: "p", stage: "S5", role: "review", difficulty: "high",
    model: "model-b", launcher: "fake", attempt: 1, verdict: "error",
    errorKind: "rate-limit", error: "429 too many requests", now: NOW,
  }));
  const records = readRecords(dir);
  assert.equal(records.length, 2);
  assert.equal(records[0].provider, "provider");
  assert.equal(records[0].attempt, 1);
  assert.equal(records[1].error_kind, "rate-limit");
  assert.equal(runsPath(dir), join(dir, "ledger", "runs.jsonl"));
});

test("error classification recognises quota, rate limit, refusal and timeout", () => {
  assert.equal(classifyError("free usage limit reached"), "rate-limit");
  assert.equal(classifyError("daily model quota exhausted"), "quota");
  assert.equal(classifyError("request refused by safety policy"), "refusal");
  assert.equal(classifyError("timed out after 30s"), "timeout");
  assert.equal(classifyError(null), null);
  assert.equal(providerOf("provider/model-a"), "provider");
  assert.equal(providerOf("model-a"), "local");
});

test("price table: free is 0, unlisted is unknown, tokens turn into dollars", () => {
  const table = parsePriceTable({
    currency: "USD",
    models: {
      "provider/free-model": "free",
      "provider/model-a": { input: 1.0, output: 4.0 },
      "local/model": { input: 0, output: 0 },
    },
  }, "test");
  assert.equal(table.models.size, 3);
  assert.equal(costOf(table, "provider/free-model", 1_000_000, 1_000_000), 0);
  // 1M input at $1/M + 500k output at $4/M = broadcast 1 + 2 = 3
  assert.equal(costOf(table, "model-a-2.1", 1_000_000, 500_000), 3);
  assert.equal(costOf(table, "provider/model-a", null, null), null, "unknown tokens stay unknown");
  assert.equal(costOf(table, "unlisted-model", 1000, 1000), null, "unlisted model is unknown, not free");
  assert.equal(costOf(null, "provider/model-a", 10, 10), null, "no table means no cost");
});

test("price table loads from the project config directory", () => {
  const root = tempDir();
  write(join(root, "config", "model-prices.yaml"), "models:\n  \"provider/model-a\": {input: 2, output: 8}\n");
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root });
  const table = loadPriceTable(roots);
  assert.ok(table);
  assert.equal(costOf(table, "provider/model-a", 1_000_000, 0), 2);
});

// ---------------------------------------------------------------------------
// Metrics
// ---------------------------------------------------------------------------

test("cost per pass counts rework attempts; time per pass too", () => {
  const records = [
    rec({ id: "1", attempt: 1, verdict: "revise", cost_usd: 0.03, wall_sec: 10 }),
    rec({ id: "2", attempt: 2, verdict: "pass", cost_usd: 0.05, wall_sec: 20, rework_rounds: 1 }),
  ];
  const stats = computeStats(records, { now: NOW, halfLifeDays: 30, minSamples: 3 });
  const s = findStats(stats, "model-a", "write");
  assert.ok(s);
  assert.equal(s.passes, 1);
  assert.equal(s.cost_per_pass_usd, 0.08, "rework attempts are part of the price of a usable output");
  assert.equal(s.time_per_pass_sec, 30);
  assert.equal(s.first_attempts, 1);
  assert.equal(s.first_pass_rate, 0);
  assert.equal(s.mean_rework_rounds, 1);
});

test("recent runs weigh more than old ones", () => {
  const old = rec({ id: "old", ts: "2026-01-01T00:00:00.000Z", attempt: 1, verdict: "fail" });
  const fresh = rec({ id: "new", ts: "2026-12-10T00:00:00.000Z", attempt: 1, verdict: "pass" });
  const stats = computeStats([old, fresh], { now: NOW, halfLifeDays: 30, minSamples: 3 });
  const s = findStats(stats, "model-a", "write");
  assert.ok(s);
  assert.ok(s.smoothed_first_pass > 0.5, `recency-weighted rate leans recent, got ${s.smoothed_first_pass}`);
  assert.equal(totals([old, fresh]).records, 2);
});

// ---------------------------------------------------------------------------
// Selection policy
// ---------------------------------------------------------------------------

const good = (model: string): RunRecord[] => [1, 2, 3].map((i) => rec({
  id: `${model}-${i}`, model, attempt: 1, verdict: "pass", ts: NOW.toISOString(),
}));
const bad = (model: string): RunRecord[] => [1, 2, 3].map((i) => rec({
  id: `${model}-${i}`, model, attempt: 1, verdict: "fail", ts: NOW.toISOString(),
}));

/** Stats options pinned to NOW so recency weights are deterministic. */
const STATS = { now: NOW, halfLifeDays: 30, minSamples: 3 };

test("pick moves to the model with recorded passes and away from recorded fails", () => {
  const noData = selectModel({
    candidates: ["model-a", "model-b"], role: "write", stage: "S4", config: POLICY, records: [], statsOptions: STATS,
  });
  assert.equal(noData.model, "model-a", "no data keeps config order");
  assert.match(noData.reason, /no trusted data/);

  const records = [...bad("model-a"), ...good("model-b")];
  const learned = selectModel({
    candidates: ["model-a", "model-b"], role: "write", stage: "S4", config: POLICY, records, statsOptions: STATS
  });
  assert.equal(learned.model, "model-b");
  assert.match(learned.reason, /best expected value/);
  assert.equal(learned.order[0], "model-b");
  assert.ok(learned.order.includes("model-a"), "the loser stays in the fallback chain");
});

test("pin overrides better recorded scores", () => {
  const records = [...bad("model-a"), ...good("model-b")];
  const pinned = selectModel({
    candidates: ["model-a", "model-b"], role: "write", stage: "S4", records, config: POLICY, statsOptions: STATS,
    pin: "model-a",
  });
  assert.equal(pinned.model, "model-a");
  assert.equal(pinned.pinned, true);
  assert.match(pinned.reason, /pinned/);

  const configPin = normalizePolicyConfig({ pins: { stages: { S4: "model-a" } } });
  const pinned2 = selectModel({ candidates: ["model-a", "model-b"], role: "write", stage: "S4", records, config: configPin, statsOptions: STATS });
  assert.equal(pinned2.model, "model-a");
  assert.equal(pinned2.pinned, true);
});

test("critical stages pick the best model above the quality floor", () => {
  // model-a is reliable, model-b fails every recorded attempt. Config order
  // puts model-b first, so only the quality floor can promote model-a.
  const records = [...good("model-a"), ...bad("model-b")];
  const critical = selectModel({
    candidates: ["model-b", "model-a"], role: "write", stage: "S4", records,
    config: POLICY, statsOptions: STATS,
  });
  assert.equal(critical.model, "model-a");
  assert.equal(critical.difficulty, "critical");
  assert.match(critical.reason, /quality floor/);

  // The floor never promotes a worse spend tier: a free-first project stays free.
  const table = parsePriceTable({ models: { "provider/free": "free", "provider/paid": { input: 10, output: 40 } } }, "test");
  const tiered = selectModel({
    candidates: ["provider/free", "provider/paid"], role: "write", stage: "S4",
    records: [...bad("provider/free"), ...good("provider/paid")],
    config: POLICY, prices: table, statsOptions: STATS,
  });
  assert.equal(tiered.model, "provider/free", "the floor does not spend money to clear itself");

  // With no evidence at all, every candidate carries the prior: nothing is filtered.
  const fresh = selectModel({
    candidates: ["model-a", "model-b"], role: "write", stage: "S4", records: [],
    config: POLICY, statsOptions: STATS,
  });
  assert.equal(fresh.model, "model-a", "no data keeps config order");

  // A standard-risk stage is not filtered by the floor.
  const standard = selectModel({
    candidates: ["model-b", "model-a"], role: "write", stage: "S12c", records,
    config: POLICY, statsOptions: STATS,
  });
  assert.equal(standard.model, "model-a", "the scorecard still picks the better model");
  assert.equal(standard.difficulty, "standard");
});

test("a reviewer can never be its own generator", () => {
  const result = selectModel({
    candidates: ["model-a", "model-b"], role: "review", stage: "S5",
    generatorModel: "provider/model-a-2.0", config: POLICY, records: [], statsOptions: STATS,
  });
  assert.notEqual(result.model, "model-a");
  assert.equal(result.model, "model-b");
  const excluded = result.candidates.find((c) => c.model === "model-a");
  assert.match(excluded?.excluded ?? "", /generator/);
});

test("exploration is seeded, only on low/standard risk, and never on critical stages", () => {
  // model-b is trusted, model-c has one run; exploration rate 1 makes the roll a certainty.
  const cfg = normalizePolicyConfig({ exploration: { enabled: true, rate: 1, seed: "fixed" } });
  const records = [...good("model-b"), rec({ id: "c1", model: "model-c", attempt: 1, verdict: "pass" })];

  const low = selectModel({ candidates: ["model-b", "model-c"], role: "write", stage: "S12c", reel: "r1", round: 1, records, config: cfg, statsOptions: STATS });
  assert.equal(low.model, "model-c", "under-sampled model gets the low-risk attempt");
  assert.equal(low.exploration, true);

  const again = selectModel({ candidates: ["model-b", "model-c"], role: "write", stage: "S12c", reel: "r1", round: 1, records, config: cfg, statsOptions: STATS });
  assert.equal(again.model, low.model, "same seed and key give the same choice");
  assert.equal(again.exploration_roll, low.exploration_roll);

  const critical = selectModel({ candidates: ["model-b", "model-c"], role: "write", stage: "S12", reel: "r1", round: 1, records, config: cfg, statsOptions: STATS });
  assert.equal(critical.model, "model-b", "critical stages never explore");
  assert.equal(critical.exploration, false);

  // The writing stages are critical by default: no exploration on the script.
  for (const stage of ["S4a", "S4", "S6"]) {
    const d = selectModel({ candidates: ["model-b", "model-c"], role: "write", stage, reel: "r1", round: 1, records, config: cfg, statsOptions: STATS });
    assert.equal(d.difficulty, "critical", `${stage} is a critical stage`);
    assert.equal(d.exploration, false, `${stage} never explores`);
  }

  const disabled = selectModel({
    candidates: ["model-b", "model-c"], role: "write", stage: "S12c", reel: "r1", round: 1, records,
    config: normalizePolicyConfig({ exploration: { enabled: false } }), statsOptions: STATS,
  });
  assert.equal(disabled.model, "model-b");
  assert.equal(typeof hashUnit("s", "k"), "number");
});

test("cost tier: free_only skips paid models; the default keeps paid at the fallback tail", () => {
  const table = parsePriceTable({ models: { "provider/free": "free", "provider/paid": { input: 10, output: 40 } } }, "test");
  const records = [...good("provider/free"), ...good("provider/paid")];

  const freeOnly = normalizePolicyConfig({ cost_tier: { mode: "free_only" } });
  const onlyFree = selectModel({
    candidates: ["provider/paid", "provider/free"], role: "write", stage: "S4",
    records, config: freeOnly, prices: table, statsOptions: STATS,
  });
  assert.equal(onlyFree.model, "provider/free");

  const freeFirst = normalizePolicyConfig({ cost_tier: { mode: "free_first_paid_fallback" } });
  const fallback = selectModel({
    candidates: ["provider/paid", "provider/free"], role: "write", stage: "S4",
    records: [...good("provider/paid"), ...bad("provider/free")], config: freeFirst, prices: table, statsOptions: STATS,
  });
  assert.equal(fallback.model, "provider/free", "a free model outranks a paid model whatever the scores say");
  assert.equal(fallback.order.at(-1), "provider/paid", "paid models sit at the tail of the fallback chain");

  const any = normalizePolicyConfig({ cost_tier: { mode: "any" } });
  const anyPick = selectModel({
    candidates: ["provider/paid", "provider/free"], role: "write", stage: "S4",
    records: [...good("provider/paid"), ...bad("provider/free")], config: any, prices: table, statsOptions: STATS,
  });
  assert.equal(anyPick.model, "provider/paid", "with mode any, quality alone decides");
});

// ---------------------------------------------------------------------------
// Router import
// ---------------------------------------------------------------------------

test("external router grades parse tolerantly and become priors", () => {
  const grades = parseExternalGrades({
    models: [
      { model: "provider/model-a", role: "write", score: 8, samples: 4 },
      { model_id: "provider/model-b", score: 3.5 },          // 1-5 rubric is scaled x2
      { role: "write", score: 9 },                            // no model: ignored
    ],
  }, "cli");
  assert.equal(grades.length, 2);
  assert.equal(grades[0].score, 8);
  assert.equal(grades[1].score, 7);
  assert.equal(grades[1].role, "*");
  const priors = externalPriors(grades);
  assert.equal(priors.get("model-a|write"), 0.8);
  assert.equal(priors.get("model-b|*"), 0.7);
});

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

test("scorecard markdown and JSON describe every role and stage pick", () => {
  const root = tempDir();
  write(join(root, "config", "agents.yaml"), `
stages:
  script-writer: { stage: S4, role: write, primary: model-a, reviewer: [model-b] }
  review-listener: { stage: S5, role: review, primary: model-b }
  reel-reviewer: { stage: S12, role: review, primary: model-b }
`);
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root });
  const agents = loadAgentsConfig(roots);
  const prices = loadPriceTable(roots);
  assert.equal(prices, null, "no price table: tiers are unknown and quality decides");
  const out = buildScorecard({
    records: [...good("model-a"), ...bad("model-b")],
    policy: normalizePolicyConfig({}),
    prices,
    agents,
    statsOptions: { now: NOW, minSamples: 3 },
    now: NOW,
  });
  assert.match(out.markdown, /^# Model scorecard/);
  assert.match(out.markdown, /## Current pick per stage/);
  assert.match(out.markdown, /`model-a`/);
  assert.equal(out.json.stages.length, 3);
  const s4 = out.json.stages.find((s) => s.stage === "S4");
  assert.equal(s4?.pick, "model-a");
  const s12 = out.json.stages.find((s) => s.stage === "S12");
  assert.ok(s12 && s12.pick !== "model-a", "review stage must not pick the writer model");
  assert.equal(out.json.selection_mode, "local-policy");
  assert.equal(out.json.totals.records, 6);

  const picks = stagePicks({
    records: [...good("model-a")], policy: normalizePolicyConfig({}), prices, agents,
    statsOptions: { now: NOW },
  });
  assert.equal(picks.find((p) => p.stage === "S5")?.role, "review");
});

// ---------------------------------------------------------------------------
// Pipeline integration (fake launcher, no network)
// ---------------------------------------------------------------------------

const AGENTS_YAML = `
defaults: { reviewer_must_differ_from_generator: true }
stages:
  story-writer: { stage: S4a, role: write, primary: story-model, reviewer: [model-b] }
  comprehension-check: { stage: S4b, role: review, primary: model-b, reviewer: [model-c] }
  script-writer: { stage: S4, role: write, primary: model-a, reviewer: [model-b] }
  review-listener: { stage: S5, role: review, primary: model-b, reviewer: [model-c] }
  review-fact-compliance: { stage: S5, role: review, primary: model-c }
  review-engagement: { stage: S5, role: review, primary: model-c }
  review-continuity: { stage: S5, role: review, primary: model-b, reviewer: [model-c] }
  scene-director: { stage: S6, role: implement, primary: model-a }
  prop-artist: { stage: S7, role: implement, primary: model-a }
  voice-director: { stage: S8, role: implement, primary: model-a }
  voice-producer: { stage: S9, role: tool, primary: tool-model }
  sound-designer: { stage: S10, role: implement, primary: tool-model }
  renderer: { stage: S11, role: tool, primary: tool-model }
  reel-reviewer: { stage: S12, role: review, primary: model-b, reviewer: [model-c] }
  cover-designer: { stage: S12a, role: write, primary: model-b, reviewer: [model-c] }
  caption-writer: { stage: S12c, role: write, primary: model-a, reviewer: [model-b] }
`;

/** Fake launcher that reports a quota error for one model once, then behaves normally. */
class QuotaLauncher extends FakeLauncher {
  attempts: string[] = [];
  quotaModel: string;
  private failures = 0;
  constructor(quotaModel: string) { super(); this.quotaModel = quotaModel; }
  async launch(req: LaunchRequest): Promise<LaunchResult> {
    this.attempts.push(req.model);
    if (req.model === this.quotaModel && this.failures === 0) {
      this.failures++;
      throw new RateLimitError(req.model, "free usage limit reached for this model");
    }
    return super.launch(req);
  }
}

function makeRunner(opts: { launcher?: FakeLauncher; grader?: Grader } = {}) {
  const root = tempDir("reel-it-scorecard-run-");
  write(join(root, "config", "agents.yaml"), AGENTS_YAML);
  write(join(root, "packs", "testpack", "pack.yaml"), "name: testpack\n");
  const concept = join(root, "concept.md");
  writeFileSync(concept, "# concept\n");
  const contentRoot = join(root, "content");
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot, pipelineDir });
  const runner = new PipelineRunner({
    roots,
    config: { launcher: "fake", routerCli: "", ttsDailyLimit: 10, scorecard: true },
    launcher: opts.launcher ?? new FakeLauncher(),
    resolver: { kind: "config", pick: async () => null },
    grader: opts.grader ?? { grade: async () => {} },
  });
  const state = runner.newReel("testpack", "test-reel", concept);
  return { runner, state, contentRoot, root };
}

test("a run writes attempts to the ledger: S4 once, reviewers per panel member, no duplicates", async () => {
  const { runner, state, contentRoot } = makeRunner();
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  const records = readRecords(contentRoot);
  const s4 = records.filter((r) => r.stage === "S4");
  assert.equal(s4.length, 1, "S4 is recorded when its review panel resolves, not twice");
  assert.equal(s4[0].role, "write");
  assert.equal(s4[0].verdict, "pass");
  assert.equal(s4[0].review_verdict, "PASS");
  assert.ok(s4[0].reviewer_score != null);
  const reviewers = records.filter((r) => r.stage === "S5");
  assert.equal(reviewers.length, 4, "one record per panel member");
  assert.equal(new Set(reviewers.map((r) => r.role)).size, 1);
  assert.equal(reviewers[0].role, "review");
  const s12 = records.find((r) => r.stage === "S12");
  assert.ok(s12);
  assert.equal(s12.role, "review");
  const byStage = new Map(records.map((r) => [r.stage, r.difficulty]));
  assert.equal(byStage.get("S4a"), "critical");
  assert.equal(byStage.get("S4"), "critical");
  assert.equal(byStage.get("S5"), "high");
  assert.equal(byStage.get("S6"), "critical");
  assert.equal(byStage.get("S12"), "critical");
  assert.equal(byStage.get("S9"), "high");
});

test("a quota error falls back to the next candidate and is recorded", async () => {  const launcher = new QuotaLauncher("model-a");
  const { runner, state, contentRoot } = makeRunner({ launcher });
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  assert.equal(state.stages.S4.model, "model-b", "the fallback model did the work");
  assert.ok(launcher.attempts.includes("model-a"), "the rate-limited model was attempted first on S4");
  const records = readRecords(contentRoot);
  const quota = records.find((r) => r.stage === "S4" && r.verdict === "error");
  assert.ok(quota, "the quota failure is recorded");
  assert.equal(quota.model, "model-a");
  assert.equal(quota.error_kind, "rate-limit");
  const passed = records.find((r) => r.stage === "S4" && r.verdict === "pass");
  assert.equal(passed?.model, "model-b");
});

test("the local policy is skipped when a router owns the pick; router picks are requested with --explore", async () => {
  const { runner } = makeRunner();
  // A router resolver claims the kind, so the runner must keep config order.
  const routerRunner = new PipelineRunner({
    roots: runner.roots,
    config: { launcher: "fake", routerCli: "/nonexistent/router.js", ttsDailyLimit: 10, scorecard: true },
    launcher: new FakeLauncher(),
    resolver: { kind: "router", pick: async () => ({ model: "model-z", difficulty: "standard", alternatives: ["model-y"] }) },
    grader: { grade: async () => {} },
  });
  const agents = loadAgentsConfig(routerRunner.roots);
  const candidates = resolveCandidates(agents.stages["script-writer"], agents, {
    pick: { model: "model-z", difficulty: "standard", alternatives: ["model-y"] },
  });
  assert.deepEqual(candidates.slice(0, 2), ["model-z", "model-y"], "router pick and alternatives lead the chain");
  assert.ok(candidates.includes("model-a"), "config models stay as a tail fallback");
  const ordered = await routerRunner.dryRunPlan(routerRunner.newReel("testpack", "router-reel", join(routerRunner.roots.projectRoot, "concept.md")));
  assert.ok(ordered.some((line) => line.includes("external router")), "plan says the router owns resolution");

  // The adapter passes --explore and tolerates string or object alternatives.
  const dir = tempDir("reel-it-router-");
  const cli = join(dir, "router.mjs");
  write(cli, [
    "const args = process.argv.slice(2);",
    'if (args[0] === "pick") {',
    '  if (!args.includes("--explore")) { console.error("missing --explore"); process.exit(2); }',
    '  process.stdout.write(JSON.stringify({ model: "model-z", difficulty: "quick", alternatives: ["model-y", { model: "model-x" }] }));',
    '} else if (args[0] === "stats") {',
    '  process.stdout.write(JSON.stringify({ models: [{ model: "model-z", role: "write", score: 9 }] }));',
    "}",
  ].join("\n"));
  const pick = await new RouterResolver(cli).pick("S4 script-writer", { router_role: "write" });
  assert.equal(pick?.model, "model-z");
  assert.equal(pick?.difficulty, "quick");
  assert.deepEqual(pick?.alternatives, ["model-y", "model-x"]);
  assert.equal(pick?.alternativesDetail?.[0]?.model, "model-x");
});

test("every stage grade is sent to the configured grader exactly once", async () => {
  const grades: { model: string; role: string; score: number; difficulty: string; note: string }[] = [];
  const grader: Grader = { grade: async (g) => { grades.push(g); } };
  const { runner, state } = makeRunner({ grader });
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  const notes = grades.map((g) => g.note);
  assert.ok(notes.some((n) => n.includes("S4")), "script grade from the panel");
  assert.ok(notes.some((n) => n.includes("S6")), "scene-plan grade");
  assert.ok(notes.some((n) => n.includes("S12")), "final review grade");
  assert.ok(notes.some((n) => n.includes("S12 PASS")), "render grade carries the S12 verdict");
  assert.equal(grades.filter((g) => g.note.includes("S6 ")).length, 1, "no duplicate grading");
  assert.ok(grades.every((g) => g.score >= 1 && g.score <= 10));
  assert.ok(grades.every((g) => ["low", "standard", "high", "critical"].includes(g.difficulty)));
});
