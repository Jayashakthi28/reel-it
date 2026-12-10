// Tests: FakeLauncher + ConfigOnlyResolver + temp project root. No external
// launcher binary, no network. Manual and command launchers get their own tests.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadEngineConfig, normalizeEngineConfig } from "../config.ts";
import {
  CommandLauncher, FakeLauncher, ManualLauncher, ManualLaunchError, type FakeScenario,
} from "../launcher.ts";
import { formatLedger } from "../ledger.ts";
import { ConfigOnlyResolver, NullGrader, loadAgentsConfig, resolveCandidates, sameModel } from "../models.ts";
import { packDirOf, resolveRoots } from "../paths.ts";
import { quotaPath, todayStr } from "../quota.ts";
import { PipelineRunner } from "../runner.ts";
import { createLauncher } from "../runtime.ts";
import { loadState, pipelinePathOf, saveState } from "../state.ts";

const pipelineDir = join(dirname(fileURLToPath(import.meta.url)), "..");

const AGENTS_YAML = `
defaults:
  reviewer_must_differ_from_generator: true
  paid_fallback_for_any_stage: fallback-model
stages:
  script-writer:
    stage: S4
    router_role: write
    primary: writer-model
    reviewer: [reviewer-model]
    avoid: []
  review-listener:
    stage: S5
    router_role: review
    primary: listener-model
    reviewer: [reviewer-model]
    avoid: []
  review-fact-compliance:
    stage: S5
    router_role: review
    primary: fact-model
    reviewer: []
    avoid: []
  review-engagement:
    stage: S5
    router_role: review
    primary: engagement-model
    alt_primary: writer-model
    reviewer: []
    avoid: []
  review-continuity:
    stage: S5
    router_role: review
    primary: continuity-model
    reviewer: []
    avoid: []
  scene-director:
    stage: S6
    router_role: implement
    primary: writer-model
    reviewer: [reviewer-model]
    avoid: []
  prop-artist:
    stage: S7
    router_role: implement
    primary: vision-model
    reviewer: [alt-vision-model]
    avoid: []
    needs_vision: true
  voice-director:
    stage: S8
    router_role: implement
    primary: writer-model
    reviewer: [reviewer-model]
    avoid: []
  voice-producer:
    stage: S9
    router_role: implement
    primary: tool-model
    reviewer: [reviewer-model]
    avoid: []
  sound-designer:
    stage: S10
    router_role: implement
    primary: tool-model
    reviewer: []
    avoid: []
  renderer:
    stage: S11
    router_role: implement
    primary: tool-model
    reviewer: [vision-model]
    avoid: []
  reel-reviewer:
    stage: S12
    router_role: review
    primary: final-reviewer-model
    reviewer: [alt-vision-model]
    avoid: []
    needs_vision: true
  distiller:
    stage: S16
    router_role: analyze
    primary: analyst-model
    reviewer: [reviewer-model]
    avoid: []
`;

const STAGE_AGENTS = [
  "script-writer", "review-listener", "review-fact-compliance", "review-engagement",
  "review-continuity", "scene-director", "prop-artist", "voice-director", "reel-reviewer", "distiller",
];

function write(p: string, content: string): void {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

/** Scaffold a self-contained project/plugin root: config, skills, one pack. */
function tempProject(): { root: string; contentRoot: string; concept: string } {
  const root = mkdtempSync(join(tmpdir(), "reel-it-test-"));
  write(join(root, "config", "agents.yaml"), AGENTS_YAML);
  for (const agent of STAGE_AGENTS) {
    write(join(root, "skills", agent, "SKILL.md"),
      `---\nname: ${agent}\ndescription: test stage agent\n---\n\n# ${agent}\n\nDo the stage work. Write the outputs listed in the prompt.\n`);
    write(join(root, "skills", agent, "references", "lessons.md"), `# Lessons: ${agent}\n\n- test lesson\n`);
  }
  write(join(root, "packs", "testpack", "pack.yaml"), "name: testpack\n");
  write(join(root, "packs", "testpack", "lessons", "script-writer.md"), "# Pack lessons: script-writer\n");
  const concept = join(root, "concept.md");
  writeFileSync(concept, "# concept\n");
  return { root, contentRoot: join(root, "content"), concept };
}

function makeRunner(scenario?: FakeScenario, opts: { launcher?: unknown } = {}) {
  const { root, contentRoot, concept } = tempProject();
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot, pipelineDir });
  const launcher = (opts.launcher as never) ??
    new FakeLauncher(scenario);
  const runner = new PipelineRunner({
    roots,
    config: { launcher: "fake", routerCli: "", ttsDailyLimit: 10 },
    launcher: launcher as never,
    resolver: new ConfigOnlyResolver(),
    grader: new NullGrader(),
  });
  const state = runner.newReel("testpack", "test-reel", concept);
  return { runner, state, contentRoot, root, concept };
}

test("happy path reaches S12 (S7 skipped without NEEDS-ASSET)", async () => {
  const { runner, state, contentRoot } = makeRunner();
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  assert.equal(state.stages.S12.status, "passed");
  assert.equal(state.stages.S7.status, "skipped");
  assert.ok(existsSync(pipelinePathOf(contentRoot, "test-reel")));
  assert.ok(existsSync(join(contentRoot, "reels", "test-reel", "prompts", "S4-script-writer-r1.md")));
  assert.ok(existsSync(join(contentRoot, "reels", "test-reel", "reel-review.json")));
});

test("S7 runs when S6g reports NEEDS-ASSET", async () => {
  const { runner, state } = makeRunner(({ stageId }) => stageId === "S6" ? { needsAsset: true } : {});
  await runner.runAll(state);
  assert.equal(state.flags.needsAsset, true);
  assert.equal(state.stages.S7.status, "passed");
  assert.equal(state.overall, "passed");
});

test("S5 REVISE loops back to S4, then PASS", async () => {
  const { runner, state } = makeRunner(({ stageId, round }) =>
    stageId === "S5" && round === 1
      ? { verdict: "REVISE", lineFixes: [{ line_ref: "Story line 1", current: "a", replacement: "b", reason: "clarity" }] }
      : {});
  await runner.runAll(state);
  assert.equal(state.stages.S4.round, 2);
  assert.equal(state.stages.S5.round, 2);
  assert.equal(state.overall, "passed");
});

test("three REVISE rounds drop the reel", async () => {
  const { runner, state } = makeRunner(({ stageId }) => stageId === "S5" ? { verdict: "REVISE", lineFixes: [] } : {});
  await runner.runAll(state);
  assert.equal(state.overall, "dropped");
  assert.equal(state.stages.S4.round, 3);
  assert.equal(state.stages.S5.status, "dropped");
});

test("S12 blocking defect routes back to the owning stage (S10)", async () => {
  const { runner, state } = makeRunner(({ stageId, round }) =>
    stageId === "S12" && round === 1
      ? { verdict: "REVISE", defects: [{ id: "D1", severity: "blocking", owning_stage: "S10", location: "0:12", evidence: "x", message: "mix defect" }] }
      : {});
  await runner.runAll(state);
  assert.equal(state.stages.S10.round, 2);
  assert.equal(state.stages.S12.round, 2);
  assert.equal(state.overall, "passed");
});

test("reviewer model never equals the generator model", async () => {
  const { root } = tempProject();
  const agents = loadAgentsConfig(root);
  const cfg = agents.stages["review-continuity"];
  const candidates = resolveCandidates(cfg, agents, { isReview: true, generatorModel: "writer-model" });
  assert.ok(candidates.length > 0);
  assert.ok(candidates.every((c) => !sameModel(c, "writer-model")));
  // integration: panel reviewer models recorded on a real run differ from S4's model
  const { runner, state } = makeRunner();
  await runner.runAll(state);
  const writer = state.stages.S4.model;
  for (const [agent, model] of Object.entries(state.stages.S5.reviewerModels)) {
    assert.ok(!sameModel(model, writer), `${agent} reused generator model ${writer}`);
  }
});

test("S9 is refused when the daily voice quota is spent", async () => {
  const { runner, state, contentRoot } = makeRunner();
  mkdirSync(dirname(quotaPath(contentRoot)), { recursive: true });
  writeFileSync(quotaPath(contentRoot), JSON.stringify({ date: todayStr(), used: 10, limit: 10 }));
  await runner.runAll(state);
  assert.equal(state.stages.S9.status, "waiting-quota");
  assert.equal(state.overall, "waiting-quota");
  assert.equal(state.stages.S10.status, "pending");
});

test("a stage left running (crash) is resumed, not skipped", async () => {
  const { runner, state, contentRoot } = makeRunner();
  await runner.runNext(state); // S4 passes
  assert.equal(state.stages.S4.status, "passed");
  const crashed = loadState(contentRoot, "test-reel");
  crashed.stages.S5.status = "running"; // simulate a crash mid-stage
  saveState(contentRoot, crashed);
  const resumed = runner.load("test-reel");
  await runner.runAll(resumed);
  assert.equal(resumed.overall, "passed");
  assert.equal(resumed.stages.S5.status, "passed");
  const saved = JSON.parse(readFileSync(pipelinePathOf(contentRoot, "test-reel"), "utf8"));
  assert.equal(saved.overall, "passed");
});

test("ledger totals count the voice request", async () => {
  const { runner, state } = makeRunner();
  await runner.runAll(state);
  const text = formatLedger(state);
  assert.match(text, /TOTAL/);
  assert.match(text, /ttsRequests=1/);
});

// ---------- launcher adapters ----------

test("createLauncher selects adapters by config kind; unknown kinds throw", () => {
  assert.equal(createLauncher(normalizeEngineConfig({ launcher: "manual" })).kind, "manual");
  assert.equal(createLauncher(normalizeEngineConfig({ launcher: "command", command: ["true"] })).kind, "command");
  assert.equal(createLauncher(normalizeEngineConfig({ launcher: "fake" })).kind, "fake");
  assert.equal(createLauncher(normalizeEngineConfig({ launcher: "paseo", paseoBin: "some-binary" })).kind, "paseo");
  assert.throws(() => normalizeEngineConfig({ launcher: "nope" }), /unknown launcher/);
  // env override wins over file config
  const cfg = loadEngineConfig(resolveRoots({ projectRoot: "/nonexistent-proj", pluginRoot: "/nonexistent-plug" }),
    { env: { REEL_IT_LAUNCHER: "fake" } as NodeJS.ProcessEnv });
  assert.equal(cfg.launcher, "fake");
});

test("manual launcher prints the exact prompt, then the next run adopts its outputs", async () => {
  const printed: string[] = [];
  const manual = new ManualLauncher((t) => printed.push(t));
  const { runner, state, contentRoot } = makeRunner(undefined, { launcher: manual });

  await runner.runNext(state); // prepares S4, stops
  assert.equal(state.stages.S4.status, "pending");
  assert.match(state.stages.S4.error ?? "", /awaiting manual/);
  const promptPath = join(contentRoot, "reels", "test-reel", "prompts", "S4-script-writer-r1.md");
  assert.ok(existsSync(promptPath), "prompt file written");
  assert.equal(printed.length, 1);
  assert.ok(printed[0].includes(promptPath), "print into prompt file path");
  assert.ok(printed[0].includes("model writer-model"), "print names the assigned model");
  assert.ok(printed[0].includes("script.md"), "print lists output files");
  assert.ok(printed[0].includes("# S4 script-writer"), "exact prompt text printed");
  assert.ok(!existsSync(join(contentRoot, "reels", "test-reel", "script.md")), "manual launcher writes no stage outputs itself");

  // The user's own agent does the stage work.
  const reelDir = join(contentRoot, "reels", "test-reel");
  write(join(reelDir, "script.md"), "# reel script\nasker: hello\n");
  write(join(reelDir, "reviews", "script-writer.json"),
    JSON.stringify({ stage: "S4", verdict: "PASS", scores: {}, line_fixes: [], defects: [] }));

  await runner.runNext(state); // adopts S4 (one stage per next)
  assert.equal(state.stages.S4.status, "passed");
  await runner.runNext(state); // prepares the S5 panel prompts, stops
  assert.equal(state.stages.S5.status, "pending");
  assert.match(state.stages.S5.error ?? "", /awaiting manual/);
  for (const agent of ["review-listener", "review-fact-compliance", "review-engagement", "review-continuity"]) {
    assert.ok(existsSync(join(reelDir, "prompts", `S5-${agent}-r1.md`)), `panel prompt prepared for ${agent}`);
  }
  // Reviewers prepared for the panel differ from the script-writer model.
  for (const model of Object.values(state.stages.S5.reviewerModels)) {
    assert.ok(!sameModel(model, state.stages.S4.model), `panel reviewer reused generator model ${model}`);
  }

  // Direct unit check: launch() throws ManualLaunchError carrying the prompt path.
  const direct = new ManualLauncher(() => {});
  await assert.rejects(
    direct.launch({
      stageId: "S4", agent: "script-writer", round: 1, model: "m",
      name: "t", promptText: "PROMPT", promptPath: join(reelDir, "prompts", "direct.md"),
      reelDir, cwd: reelDir, outputs: [],
    }),
    (e: unknown) => e instanceof ManualLaunchError && (e as ManualLaunchError).promptPath.endsWith("direct.md"),
  );
});

test("command launcher passes placeholders as argv (never through a shell)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-cmd-"));
  const script = join(dir, "fake-agent.mjs");
  write(script, [
    'import { readFileSync, writeFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'writeFileSync("argv.json", JSON.stringify(args));',
    'const pf = args[args.indexOf("--prompt-file") + 1];',
    'writeFileSync("prompt-copy.txt", readFileSync(pf, "utf8"));',
    "process.stdout.write(JSON.stringify({ id: 'cmd-agent-1' }));",
  ].join("\n"));
  write(join(dir, "prompt.md"), "HELLO PROMPT");
  const launcher = new CommandLauncher([
    process.execPath, script,
    "--prompt-file", "{prompt_file}",
    "--model", "{model}",
    "--title", "{title}",
  ]);
  const evilModel = "evil; touch pwned";
  const evilTitle = "a title with spaces $(touch pwned2)";
  const result = await launcher.launch({
    stageId: "S4", agent: "script-writer", round: 1, model: evilModel,
    name: evilTitle, promptText: "HELLO PROMPT", promptPath: join(dir, "prompt.md"),
    reelDir: dir, cwd: dir, outputs: [],
  });
  assert.equal(result.agentId, "cmd-agent-1");
  const argv = JSON.parse(readFileSync(join(dir, "argv.json"), "utf8")) as string[];
  assert.equal(argv[argv.indexOf("--model") + 1], evilModel, "model arrived as one literal argv token");
  assert.equal(argv[argv.indexOf("--title") + 1], evilTitle, "title with spaces arrived as one argv token");
  assert.equal(readFileSync(join(dir, "prompt-copy.txt"), "utf8"), "HELLO PROMPT");
  assert.ok(!existsSync(join(dir, "pwned")), "shell metacharacters in model did not execute");
  assert.ok(!existsSync(join(dir, "pwned2")), "shell metacharacters in title did not execute");
});

test("command launcher drives a stage end to end through the runner", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-cmd-run-"));
  const script = join(dir, "stage-agent.mjs");
  write(script, [
    'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
    'import { basename, dirname } from "node:path";',
    "const promptPath = process.argv[2];",
    'const text = readFileSync(promptPath, "utf8");',
    'const section = text.split("## Outputs to write")[1].split("## Runner constraints")[0];',
    'const outs = section.split("\\n").map((l) => l.trim()).filter((l) => l.startsWith("- /"));',
    "for (const line of outs) {",
    '  const out = line.slice(2).trim();',
    "  mkdirSync(dirname(out), { recursive: true });",
    '  const base = basename(out);',
    '  if (base === "script.md") writeFileSync(out, "# reel script\\nasker: hello\\n");',
    '  else if (base.endsWith(".json")) writeFileSync(out, JSON.stringify({ stage: "S4", verdict: "PASS", scores: { understanding: 8 }, line_fixes: [], defects: [] }));',
    '  else writeFileSync(out, "fake\\n");',
    "}",
  ].join("\n"));
  const launcher = new CommandLauncher([process.execPath, script, "{prompt_file}"]);
  const { runner, state } = makeRunner(undefined, { launcher });
  await runner.runNext(state);
  assert.equal(state.stages.S4.status, "passed", state.stages.S4.error ?? "");
  assert.equal(state.stages.S4.model, "writer-model");
});

// ---------- path resolution ----------

test("pack resolution prefers the project pack and falls back to the plugin example pack", () => {
  const project = mkdtempSync(join(tmpdir(), "reel-it-proj-"));
  const plugin = mkdtempSync(join(tmpdir(), "reel-it-plug-"));
  const roots = resolveRoots({ projectRoot: project, pluginRoot: plugin });
  assert.equal(packDirOf(roots, "example"), join(plugin, "packs", "example"), "bundled example fallback");
  assert.equal(packDirOf(roots, "missing-pack"), join(project, "packs", "missing-pack"), "project path for unknown packs");
  mkdirSync(join(plugin, "packs", "example"), { recursive: true });
  assert.equal(packDirOf(roots, "example"), join(plugin, "packs", "example"));
  mkdirSync(join(project, "packs", "example"), { recursive: true });
  assert.equal(packDirOf(roots, "example"), join(project, "packs", "example"), "project pack wins when present");
});

test("agents config falls back to config/agents.example.yaml in the project", () => {
  const { root } = tempProject();
  // tempProject writes agents.yaml; remove it and leave only the example file.
  rmSync(join(root, "config", "agents.yaml"));
  write(join(root, "config", "agents.example.yaml"), AGENTS_YAML);
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root });
  const agents = loadAgentsConfig(roots);
  assert.equal(agents.stages["script-writer"]?.primary, "writer-model");
  // Normalised aliases: model/role spellings map onto primary/router_role.
  write(join(root, "config", "agents.yaml"),
    "defaults: {}\nstages:\n  script-writer:\n    model: alias-model\n    role: write\n");
  const aliased = loadAgentsConfig(roots);
  assert.equal(aliased.stages["script-writer"]?.primary, "alias-model");
  assert.equal(aliased.stages["script-writer"]?.router_role, "write");
});
