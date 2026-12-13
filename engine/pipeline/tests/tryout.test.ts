// Tryout tests: FakeLauncher + temp project/pack fixtures. No network, no
// real router, no real reel is touched (sandbox lives under content/.state).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { normalizeEngineConfig } from "../config.ts";
import { FakeLauncher, type FakeScenario } from "../launcher.ts";
import { resolveRoots } from "../paths.ts";
import {
  appendProvenModel, mechanicalGates, parseJudgeOutput, promotionDecision,
  rankAutoCandidates, renderTryoutSummary, runTryouts, type TryoutRecord,
} from "../tryout.ts";

function mkFixture(scenario?: FakeScenario) {
  const root = mkdtempSync(join(tmpdir(), "tryout-test-"));
  const projectRoot = join(root, "project");
  const packDir = join(projectRoot, "packs", "testpack");
  const write = (rel: string, text: string) => {
    const p = join(packDir, rel);
    mkdirSync(join(p, ".."), { recursive: true });
    writeFileSync(p, text);
  };
  write("pack.yaml", "id: testpack\n");
  write("lessons/story-writer.md", "keep it plain\n");
  write("tryouts/S4a/files/a/concept.md", "# concept\nA mat in a field.\n");
  write("tryouts/S4a/files/a/mechanism.md", "# mechanism\nThe partner does the work.\n");
  write("tryouts/S4a/files/a/story.md", "# reference story\nasker: hello\nexpert: hi\n");
  write("tryouts/S4a/files/a/story-writer.json", '{"verdict":"PASS","scores":{"x":5}}\n');
  write("tryouts/S4a/manifest.json", JSON.stringify({
    stage: "S4a", role: "write",
    cases: [{
      id: "a",
      inputs: { "concept.md": "files/a/concept.md", "mechanism.md": "files/a/mechanism.md" },
      reference: { "story.md": "files/a/story.md", "reviews/story-writer.json": "files/a/story-writer.json" },
    }],
  }));
  write("tryouts/S4b/files/a/story.md", "# story\nspeaker: a clear story\n");
  write("tryouts/S4b/files/bad/story.md", "# story\nspeaker: dull confused writing\n");
  write("tryouts/S4b/manifest.json", JSON.stringify({
    stage: "S4b", role: "review",
    cases: [
      { id: "a", inputs: { "story.md": "files/a/story.md" }, expected_verdict: "PASS" },
      { id: "bad", bad: true, inputs: { "story.md": "files/bad/story.md" }, expected_verdict: "REVISE/DROP" },
    ],
  }));
  mkdirSync(join(projectRoot, "config"), { recursive: true });
  writeFileSync(join(projectRoot, "config", "agents.yaml"), [
    "defaults:",
    "  quality_floor:",
    "    proven_models:",
    "      S4a:",
    "        - proven/judge-model-free",
    "stages:",
    "  story-writer:",
    "    stage: S4a",
    "    router_role: write",
    "  comprehension-check:",
    "    stage: S4b",
    "    router_role: review",
    "",
  ].join("\n"));
  const roots = resolveRoots({ projectRoot, pluginRoot: join(root, "plugin") });
  // pluginRoot must be the real engine checkout for skills/stages; resolveRoots
  // falls back to it only via this file's location when project has no skills/.
  const realRoots = resolveRoots({ projectRoot });
  const config = normalizeEngineConfig({ launcher: "fake" });
  const grades: { model: string; score: number; stageKey?: string }[] = [];
  return {
    root, projectRoot, roots: realRoots, config,
    launcher: new FakeLauncher(scenario),
    grades,
    grade: async (g: { model: string; role: string; score: number; difficulty: string; note: string; stageKey?: string }) => { grades.push(g); },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("parseJudgeOutput: fenced, bare, verdict-shaped, clamped", () => {
  assert.deepEqual(parseJudgeOutput('```json\n{"score": 9, "reasons": ["clear"]}\n```'), { score: 9, reasons: ["clear"] });
  assert.equal(parseJudgeOutput('noise {"score": 42, "reasons": []} tail').score, 10);
  assert.equal(parseJudgeOutput('{"verdict":"PASS","scores":{"a":4,"b":5}}').score, 9);
  assert.throws(() => parseJudgeOutput("no json here"));
});

test("mechanicalGates: missing, empty, bad JSON, limits, verdict", () => {
  const dir = mkdtempSync(join(tmpdir(), "tryout-gates-"));
  try {
    writeFileSync(join(dir, "ok.json"), '{"verdict":"PASS"}');
    writeFileSync(join(dir, "bad.json"), "{nope");
    writeFileSync(join(dir, "note.md"), "one\ntwo\n");
    const gates = mechanicalGates(dir, [join(dir, "ok.json"), join(dir, "bad.json"), join(dir, "note.md"), join(dir, "gone.md")], {
      "note.md": { min_lines: 5 },
    });
    const by = Object.fromEntries(gates.map((g) => [g.name, g.ok]));
    assert.equal(by["ok.json:json"], true);
    assert.equal(by["ok.json:verdict"], true);
    assert.equal(by["bad.json:json"], false);
    assert.equal(by["note.md:min_lines"], false);
    assert.equal(by["gone.md:exists"], false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("rankAutoCandidates: free + unrated first, benchmark evidence first, bans/proven excluded", () => {
  const models = [
    { model: "prov/big-free", free: true, confidence: "unrated", intelligenceIndex: 40, quality: 50, context: 1000 },
    { model: "prov/small-free", free: true, confidence: "unrated", intelligenceIndex: 10, quality: 90, context: 1000 },
    { model: "prov/paid", free: false, confidence: "unrated", intelligenceIndex: 99 },
    { model: "prov/known-free", free: true, confidence: "measured", intelligenceIndex: 30, quality: 60 },
    { model: "prov/banned-free", free: true, confidence: "unrated", intelligenceIndex: 50 },
    { model: "prov/contributor-free", free: true, confidence: "unrated", intelligenceIndex: 35 },
    { model: "prov/excluded-free", free: true, excluded: true, confidence: "unrated", intelligenceIndex: 60 },
  ];
  const stats = { models: [{ model: "prov/known-free", graded: 20, runs: 20 }] };
  const got = rankAutoCandidates({ models }, stats, {
    stage: "S4a", banned: ["prov/banned-free"], proven: ["prov/big-free"], limit: 10,
  });
  assert.deepEqual(got, ["prov/contributor-free", "prov/small-free"]);
});

test("promotionDecision + appendProvenModel: threshold, avg, gate failures, surgical YAML append", () => {
  const rec = (score: number, ok = true, model = "prov/m-free"): TryoutRecord => ({
    date: "2026-12-13", model, stage: "S4a", pack: "testpack", case: "a", outcome: "scored",
    score, judge: "judge", judge_score: score, reasons: [], gates: [], gates_passed: ok,
    candidate_verdict: null, duration_ms: 1, sandbox: "/x",
  });
  assert.equal(promotionDecision([rec(8), rec(9)], "S4a", "prov/m-free").eligible, false); // needs 3 on S4a
  assert.equal(promotionDecision([rec(8), rec(9), rec(7)], "S4a", "prov/m-free").eligible, true);
  assert.equal(promotionDecision([rec(9), rec(9), rec(9, false)], "S4a", "prov/m-free").eligible, false);
  assert.equal(promotionDecision([rec(8), rec(8)], "S12c", "prov/m-free").eligible, false); // wrong stage records
  const dir = mkdtempSync(join(tmpdir(), "tryout-yaml-"));
  try {
    const p = join(dir, "agents.yaml");
    writeFileSync(p, "defaults:\n  quality_floor:\n    proven_models:\n      S4a:\n        - proven/judge-model-free   # keep me\n      S4b: []\nstages: {}\n");
    assert.equal(appendProvenModel(p, "S4a", "prov/new-free"), true);
    assert.equal(appendProvenModel(p, "S4b", "prov/new-free"), true);
    assert.equal(appendProvenModel(p, "S12c", "prov/new-free"), true);
    const text = readFileSync(p, "utf8");
    assert.match(text, /- proven\/judge-model-free   # keep me/);
    assert.match(text, /S4a:\n\s+- proven\/judge-model-free[^\n]*\n\s+- prov\/new-free/);
    assert.match(text, /S4b:\n\s+- prov\/new-free/);
    assert.match(text, /S12c:\n\s+- prov\/new-free/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("end-to-end fake S4a tryout: scored by judge, recorded, never under content/reels", async () => {
  const fx = mkFixture();
  try {
    const [rec] = await runTryouts(
      { roots: fx.roots, config: fx.config, launcher: fx.launcher, grade: fx.grade },
      { pack: "testpack", stage: "S4a", model: "prov/candidate-free" },
    );
    assert.equal(rec.outcome, "scored");
    assert.equal(rec.score, 8); // fake judge PASS with 8s
    assert.equal(rec.judge, "proven/judge-model-free");
    assert.equal(rec.gates_passed, true);
    assert.ok(!rec.sandbox.includes(join("content", "reels")));
    assert.ok(rec.sandbox.includes(join(".state", "tryouts")));
    assert.equal(fx.grades.length, 1);
    assert.match(fx.grades[0].model, /candidate/);
    const jsonl = readFileSync(join(fx.roots.contentRoot, "insights", "tryouts.jsonl"), "utf8");
    assert.match(jsonl, /"score":8/);
    const md = readFileSync(join(fx.roots.contentRoot, "insights", "model-tryouts.md"), "utf8");
    assert.match(md, /on trial/);
    assert.ok(existsSync(join(rec.sandbox, "reel", "story.md")));
  } finally { fx.cleanup(); }
});

test("known-bad S4b case: a PASS verdict caps the score at 2 and records the reason", async () => {
  const fx = mkFixture();
  try {
    const [rec] = await runTryouts(
      { roots: fx.roots, config: fx.config, launcher: fx.launcher, grade: fx.grade },
      { pack: "testpack", stage: "S4b", model: "prov/other-free", caseId: "bad", judgeModel: "proven/judge-model-free" },
    );
    assert.equal(rec.candidate_verdict, "PASS"); // fake reviewer passes everything
    assert.equal(rec.score, 2);
    assert.ok(rec.reasons.some((r) => r.includes("known-bad")));
    const bans = JSON.parse(readFileSync(join(fx.roots.contentRoot, ".state", "tryout-bans.json"), "utf8"));
    assert.equal(bans.bans.S4b[0].model, "prov/other-free");
    assert.match(renderTryoutSummary([rec], bans), /banned/);
  } finally { fx.cleanup(); }
});

test("zero-output launch failure is unscored: no judge, no feedback, no ban", async () => {
  let judgeRan = false;
  const fx = mkFixture(({ agent }) => {
    if (agent === "tryout-judge") judgeRan = true;
    if (agent === "story-writer") throw new Error("agent ended in error: DEGRADED function cannot be invoked");
    return {};
  });
  try {
    const [rec] = await runTryouts(
      { roots: fx.roots, config: fx.config, launcher: fx.launcher, grade: fx.grade },
      { pack: "testpack", stage: "S4a", model: "prov/candidate-free" },
    );
    assert.equal(rec.outcome, "provider-error"); // DEGRADED = provider class
    assert.equal(rec.score, null);
    assert.equal(judgeRan, false);
    assert.equal(fx.grades.length, 0); // no router feedback score
    assert.ok(!existsSync(join(fx.roots.contentRoot, ".state", "tryout-bans.json"))); // no ban
    assert.ok(rec.reasons.some((r) => r.includes("unscored")));
    assert.ok(existsSync(join(fx.roots.contentRoot, "insights", "tryouts.jsonl"))); // still recorded
  } finally { fx.cleanup(); }
});

test("generic zero-output launch failure is a launch-error, also unscored", async () => {
  const fx = mkFixture(({ agent }) => {
    if (agent === "story-writer") throw new Error("launcher exploded");
    return {};
  });
  try {
    const [rec] = await runTryouts(
      { roots: fx.roots, config: fx.config, launcher: fx.launcher, grade: fx.grade },
      { pack: "testpack", stage: "S4a", model: "prov/candidate-free" },
    );
    assert.equal(rec.outcome, "launch-error");
    assert.equal(rec.score, null);
    assert.equal(fx.grades.length, 0);
    assert.ok(!existsSync(join(fx.roots.contentRoot, ".state", "tryout-bans.json")));
  } finally { fx.cleanup(); }
});

test("launch failure AFTER partial outputs is still graded (gates + judge)", async () => {
  const fx = mkFixture(({ agent, reelDir }) => {
    if (agent === "story-writer") {
      // Partial work: story.md written, review file never arrives.
      mkdirSync(join(reelDir, "reviews"), { recursive: true });
      writeFileSync(join(reelDir, "story.md"), "# partial story\nasker: hi\n");
      throw new Error("agent ended in error: boom");
    }
    return {};
  });
  try {
    const [rec] = await runTryouts(
      { roots: fx.roots, config: fx.config, launcher: fx.launcher, grade: fx.grade },
      { pack: "testpack", stage: "S4a", model: "prov/candidate-free" },
    );
    assert.equal(rec.outcome, "scored");
    assert.equal(rec.gates_passed, false); // missing review output
    assert.ok((rec.score ?? 99) <= 3); // gate cap applies to the partial work
    assert.ok(rec.reasons.some((r) => r.includes("after writing 1 output")));
    assert.equal(fx.grades.length, 1);
  } finally { fx.cleanup(); }
});

test("dry run writes nothing", async () => {
  const fx = mkFixture();
  try {
    const [rec] = await runTryouts(
      { roots: fx.roots, config: fx.config, launcher: fx.launcher, grade: fx.grade },
      { pack: "testpack", stage: "S4a", model: "prov/candidate-free", dryRun: true },
    );
    assert.equal(rec.outcome, "dry-run");
    assert.ok(!existsSync(join(fx.roots.contentRoot, "insights", "tryouts.jsonl")));
    assert.equal(fx.grades.length, 0);
  } finally { fx.cleanup(); }
});
