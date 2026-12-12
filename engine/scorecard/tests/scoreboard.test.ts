// Stage x model scoreboard tests: fixture ledgers only, no network, no model.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { appendRecord, buildRecord, readRecords, runsPath } from "../ledger.ts";
import { costOf, parsePriceTable } from "../prices.ts";
import {
  buildStageScoreboard, buildSuggestedPrefs, parseSince, renderScoreboardMarkdown, stageRows,
} from "../scoreboard.ts";
import { normalizePolicyConfig } from "../selection-config.ts";
import type { RunRecord } from "../types.ts";
import { parseCliUsage, parseUsageText } from "../../pipeline/usage.ts";

const NOW = new Date("2026-12-12T12:00:00.000Z");

function rec(over: Partial<RunRecord> = {}): RunRecord {
  const base: RunRecord = {
    id: "r1", ts: NOW.toISOString(), reel: "reel-1", pack: "pack", stage: "S4", role: "write",
    difficulty: "standard", model: "model-a", provider: "local", launcher: "fake", attempt: 1,
    verdict: "pass", review_verdict: "PASS", reviewer_score: 8, rework_rounds: 0,
    tokens_in: 1000, tokens_out: 500, cost_usd: 0.01, wall_sec: 60,
    error_kind: null, error: null, note: null, final: true,
  };
  return { ...base, ...over };
}

// ---------------------------------------------------------------------------
// Usage capture
// ---------------------------------------------------------------------------

test("usage: LastUsage text line parses tokens and cost, tolerating separators", () => {
  const usage = parseUsageText([
    "Agent abc",
    "LastUsage: InputTokens: 1,234, OutputTokens=567, CostUsd: 0.0042",
  ].join("\n"));
  assert.equal(usage.tokens.input, 1234);
  assert.equal(usage.tokens.output, 567);
  assert.equal(usage.tokens.total, 1801);
  assert.equal(usage.costUsd, 0.0042);
});

test("usage: JSONL session events sum per-step tokens and cost", () => {
  const stdout = [
    JSON.stringify({ type: "session_start", id: "s1" }),
    JSON.stringify({ type: "step_finish", part: { reason: "stop", cost: 0.002, tokens: { input: 100, output: 20, total: 120 } } }),
    JSON.stringify({ type: "step_finish", part: { reason: "stop", cost: 0.003, tokens: { input: 200, output: 40, total: 240 } } }),
  ].join("\n");
  const usage = parseCliUsage(stdout);
  assert.equal(usage.tokens.input, 300);
  assert.equal(usage.tokens.output, 60);
  assert.equal(usage.tokens.total, 360);
  assert.equal(usage.costUsd, 0.005);
});

test("usage: a single JSON document with nested usage fields is understood", () => {
  const usage = parseCliUsage(JSON.stringify({ result: { usage: { input_tokens: 11, output_tokens: 7 }, cost_usd: 0.0001 } }));
  assert.deepEqual(usage.tokens, { input: 11, output: 7, total: null });
  assert.equal(usage.costUsd, 0.0001);
});

test("prices: an id that declares itself free costs 0 even when unlisted", () => {
  assert.equal(costOf(null, "provider/example-free", 1_000_000, 1_000_000), 0);
  assert.equal(costOf(parsePriceTable({ models: {} }), "provider/other:free", 10, 10), 0);
  assert.equal(costOf(null, "provider/paid-looking", 10, 10), null, "unlisted paid-looking model stays unknown");
});

test("ledger: a launcher-reported cost wins over the price estimate", () => {
  const table = parsePriceTable({ models: { "model-a": { input: 1, output: 4 } } }, "test");
  const record = buildRecord({
    reel: "r", pack: "p", stage: "S4", role: "write", difficulty: "standard",
    model: "model-a", launcher: "fake", attempt: 1, verdict: "pass",
    tokens: { input: 1_000_000, output: 0 }, reportedCostUsd: 0.12,
    wallSec: 1, prices: table, now: NOW,
  });
  assert.equal(record.cost_usd, 0.12);
});

// ---------------------------------------------------------------------------
// Stage x model aggregation
// ---------------------------------------------------------------------------

const PRICES = parsePriceTable({
  models: {
    "model-a": { input: 1, output: 4 },
    "model-b": "free",
  },
}, "test");

test("scoreboard: ranks quality first, then time, then cost within a stage", () => {
  const records: RunRecord[] = [];
  // model-a: 4/4 pass, score 9, 120s, paid.
  for (let i = 0; i < 4; i++) {
    records.push(rec({ model: "model-a", ts: `2026-12-1${i}T10:00:00.000Z`, reviewer_score: 9, wall_sec: 120, cost_usd: 0.02 }));
  }
  // model-b: 2/4 pass, score 6, 30s, free: fast and cheap does not beat quality.
  for (let i = 0; i < 4; i++) {
    records.push(rec({
      model: "model-b", ts: `2026-12-1${i}T11:00:00.000Z`, reviewer_score: 6, wall_sec: 30,
      cost_usd: 0, verdict: i < 2 ? "pass" : "revise", attempt: i < 2 ? 1 : 2,
    }));
  }
  const board = buildStageScoreboard(records, { minN: 3, now: NOW }, PRICES);
  const stage = board.stages.find((s) => s.stage === "S4")!;
  assert.equal(stage.recommended, "model-a");
  assert.deepEqual(stage.alternatives, ["model-b"]);
  const a = stage.rows.find((r) => r.model === "model-a")!;
  const b = stage.rows.find((r) => r.model === "model-b")!;
  assert.ok(a.composite > b.composite, "quality outweighs speed and price");
  assert.equal(a.pass_rate, 1);
  assert.equal(b.pass_rate, 0.5);
  assert.equal(a.cost_per_pass_usd, 0.02);
  assert.equal(b.cost_per_pass_usd, 0, "a free model is free per pass, not unknown");
});

test("scoreboard: too few attempts is shown, never recommended", () => {
  const records = [
    rec({ model: "model-a", verdict: "pass" }),
    rec({ model: "model-a", verdict: "revise", attempt: 2 }),
  ];
  const board = buildStageScoreboard(records, { minN: 3, now: NOW }, PRICES);
  const stage = board.stages[0];
  assert.equal(stage.recommended, null);
  assert.equal(stage.too_few, true);
  assert.match(stage.reason, /too few attempts/);
  assert.equal(stage.rows[0].trusted, false);
});

test("scoreboard: first-attempt pass rate, rework, errors and percentiles", () => {
  const records = [
    rec({ model: "model-a", attempt: 1, verdict: "pass", wall_sec: 10 }),
    rec({ model: "model-a", attempt: 2, verdict: "pass", rework_rounds: 1, wall_sec: 20 }),
    rec({ model: "model-a", attempt: 1, verdict: "error", error_kind: "quota", error: "daily quota", wall_sec: 30 }),
    rec({ model: "model-a", attempt: 1, verdict: "error", error: "missing outputs", wall_sec: 40 }),
    rec({ model: "model-a", attempt: 1, verdict: "fail", error_kind: "gate", error: "check failed", wall_sec: 50 }),
  ];
  const board = buildStageScoreboard(records, { minN: 3, now: NOW }, PRICES);
  const row = board.stages[0].rows[0];
  assert.equal(row.attempts, 5);
  assert.equal(row.passes, 2);
  assert.equal(row.first_attempts, 4);
  assert.equal(row.first_pass_rate, 0.25, "only the first of four first attempts passed");
  assert.equal(row.mean_rework_rounds, 0.2);
  assert.equal(row.error_counts_by_kind.quota, 1);
  assert.equal(row.error_counts_by_kind["no-output"], 1);
  assert.equal(row.error_counts_by_kind.invalid, 1);
  assert.equal(row.median_wall_sec, 30);
  assert.equal(row.p90_wall_sec, 50);
});

test("scoreboard: --stage and --since filters narrow the ledger", () => {
  const records = [
    rec({ stage: "S4", model: "model-a", ts: "2026-11-01T10:00:00.000Z" }),
    rec({ stage: "S5", model: "model-b", ts: "2026-12-11T10:00:00.000Z" }),
  ];
  const byStage = buildStageScoreboard(records, { stage: "S5", now: NOW }, PRICES);
  assert.deepEqual(byStage.stages.map((s) => s.stage), ["S5"]);
  const recent = buildStageScoreboard(records, { since: "2026-12-01", now: NOW }, PRICES);
  assert.equal(recent.totals.records, 1);
  assert.equal(recent.stages[0].stage, "S5");
  assert.throws(() => buildStageScoreboard(records, { since: "not-a-date" }), /invalid --since/);
});

test("scoreboard: markdown carries the recommendation, cost and trust columns", () => {
  const records = [1, 2, 3].map((i) => rec({ model: "model-a", ts: `2026-12-0${i}T10:00:00.000Z` }));
  const board = buildStageScoreboard(records, { minN: 3, now: NOW }, PRICES);
  const md = renderScoreboardMarkdown(board);
  assert.match(md, /## Recommendations/);
  assert.match(md, /\| S4 \| `model-a` \|/);
  assert.match(md, /Cost\/pass/);
  assert.match(md, /quality 1, time 0.2, cost 0.1/);
});

test("scoreboard: suggested preferences use the agents-config task key and never apply", () => {
  const records = [1, 2, 3].map((i) => rec({ model: "model-a", ts: `2026-12-0${i}T10:00:00.000Z` }));
  const board = buildStageScoreboard(records, { minN: 3, now: NOW }, PRICES);
  const prefs = buildSuggestedPrefs(board, {
    defaults: {},
    stages: { "script-writer": { stage: "S4", role: "write", needs_vision: false } },
  }, NOW);
  assert.equal(prefs.preferences["script-writer"].prefer, "model-a");
  assert.match(prefs.preferences["script-writer"].fallback, /engine selection policy/);
  assert.match(prefs.note, /SUGGESTION ONLY/);
  assert.equal(prefs.updated, "2026-12-12");
});

test("scoreboard: policy config exposes min_n and weights with sane defaults", () => {
  const defaults = normalizePolicyConfig({});
  assert.equal(defaults.scoreboard.min_n, 3);
  assert.deepEqual(defaults.scoreboard.weights, { quality: 1, time: 0.2, cost: 0.1 });
  const custom = normalizePolicyConfig({ scoreboard: { min_n: 5, weights: { quality: 1, time: 0.5, cost: 0.05 } } });
  assert.equal(custom.scoreboard.min_n, 5);
  assert.deepEqual(custom.scoreboard.weights, { quality: 1, time: 0.5, cost: 0.05 });
});

test("scoreboard: stageRows flattens every stage x model row", () => {
  const board = buildStageScoreboard([
    rec({ stage: "S4", model: "model-a" }),
    rec({ stage: "S5", model: "model-b" }),
  ], { minN: 1, now: NOW }, PRICES);
  assert.deepEqual(stageRows(board).map((r) => `${r.stage}:${r.model}`).sort(), ["S4:model-a", "S5:model-b"]);
});

test("parseSince accepts a date and a relative window", () => {
  assert.equal(parseSince("2026-12-01").slice(0, 10), "2026-12-01");
  assert.equal(parseSince("2d", NOW), "2026-12-10T12:00:00.000Z");
  assert.throws(() => parseSince("yesterday"), /invalid --since/);
});

// ---------------------------------------------------------------------------
// Fixture ledger on disk (the CLI reads the same file)
// ---------------------------------------------------------------------------

test("fixture ledger: appendRecord rows are what the scoreboard groups", () => {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-scoreboard-"));
  mkdirSync(join(dir, "ledger"), { recursive: true });
  writeFileSync(runsPath(dir), "");
  appendRecord(dir, buildRecord({
    reel: "r", pack: "p", stage: "S4", role: "write", difficulty: "standard",
    model: "model-a", launcher: "fake", attempt: 1, verdict: "pass",
    tokens: { input: 100, output: 50 }, wallSec: 12, prices: PRICES, now: NOW,
  }));
  const board = buildStageScoreboard(readRecords(dir), { minN: 1 }, PRICES);
  assert.equal(board.totals.records, 1);
  assert.equal(board.stages[0].rows[0].model, "model-a");
});
