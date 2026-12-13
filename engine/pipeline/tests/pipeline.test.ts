// Tests: FakeLauncher + ConfigOnlyResolver + temp project root. No external
// launcher binary, no network. Manual and command launchers get their own tests.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadEngineConfig, normalizeEngineConfig } from "../config.ts";
import { agentStatusFailed, bareModelId, extractAgentId, modeForProvider, parseFirstJsonObject, PaseoLauncher, providerErrorFromStatus, toProviderModel } from "../adapters/paseo.ts";
import {
  CommandLauncher, FakeLauncher, ManualLauncher, ManualLaunchError, RateLimitError,
  isProviderError, providerDownMinutes, type FakeScenario,
  type Launcher, type LaunchRequest, type LaunchResult,
} from "../launcher.ts";
import { formatLedger } from "../ledger.ts";
import {
  ConfigOnlyResolver, NullGrader, RouterResolver, loadAgentsConfig, providerForModel,
  resolveCandidates, sameModel, type AgentsConfig, type RouterPick,
} from "../models.ts";
import { packDirOf, resolveRoots, resolveWithinRoots } from "../paths.ts";
import { quotaPath, loadQuota, todayStr } from "../quota.ts";
import { PipelineRunner } from "../runner.ts";
import { createLauncher } from "../runtime.ts";
import { loadState, pipelinePathOf, saveState } from "../state.ts";

const pipelineDir = join(dirname(fileURLToPath(import.meta.url)), "..");

const AGENTS_YAML = `
defaults:
  reviewer_must_differ_from_generator: true
  paid_fallback_for_any_stage: fallback-model
  vision_models: [vision-model, alt-vision-model, final-reviewer-model]
stages:
  story-writer:
    stage: S4a
    router_role: write
    primary: story-model
    reviewer: [story-reviewer-model]
    avoid: []
  comprehension-check:
    stage: S4b
    router_role: review
    primary: story-reviewer-model
    reviewer: []
    avoid: []
  deeper-fact:
    stage: S2b
    router_role: research
    primary: research-model
    reviewer: []
    avoid: []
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
  cover-designer:
    stage: S12a
    router_role: write
    primary: vision-model
    reviewer: [alt-vision-model]
    avoid: []
    needs_vision: true
  caption-writer:
    stage: S12c
    router_role: write
    primary: writer-model
    reviewer: [reviewer-model]
    avoid: []
    needs_vision: false
  distiller:
    stage: S16
    router_role: analyze
    primary: analyst-model
    reviewer: [reviewer-model]
    avoid: []
`;

const STAGE_AGENTS = [
  "story-writer", "comprehension-check", "deeper-fact",
  "script-writer", "review-listener", "review-fact-compliance", "review-engagement",
  "review-continuity", "scene-director", "prop-artist", "voice-director", "reel-reviewer",
  "cover-designer", "caption-writer", "distiller",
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

function makeRunner(scenario?: FakeScenario, opts: { launcher?: unknown; config?: Record<string, unknown> } = {}) {
  const { root, contentRoot, concept } = tempProject();
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot, pipelineDir });
  const launcher = (opts.launcher as never) ??
    new FakeLauncher(scenario);
  const runner = new PipelineRunner({
    roots,
    config: { launcher: "fake", routerCli: "", ttsDailyLimit: 10, ...(opts.config ?? {}) },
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

test("S12a cover and S12c caption run after reel review in the default graph", async () => {
  const { runner, state, contentRoot } = makeRunner();
  assert.deepEqual(state.stageOrder.slice(-3), ["S12", "S12a", "S12c"]);
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  assert.equal(state.stages.S12a.status, "passed");
  assert.equal(state.stages.S12c.status, "passed");
  const reelDir = join(contentRoot, "reels", "test-reel");
  assert.ok(existsSync(join(reelDir, "cover-brief.json")));
  assert.ok(existsSync(join(reelDir, "cover.png")));
  assert.ok(existsSync(join(reelDir, "reviews", "cover-designer.json")));
  assert.ok(existsSync(join(reelDir, "reviews", "cover-review.json")));
  assert.ok(existsSync(join(reelDir, "caption.txt")));
  assert.ok(existsSync(join(reelDir, "reviews", "caption-writer.json")));
  // Gates are wired into the default graph (skipped under the fake launcher).
  const { loadStages } = await import("../stages.ts");
  const defs = loadStages(pipelineDir);
  const cover = defs.find((d) => d.id === "S12a");
  const caption = defs.find((d) => d.id === "S12c");
  assert.ok(cover?.gates.some((g) => g.includes("check-cover")), "S12a gates on check-cover");
  assert.ok(caption?.gates.some((g) => g.includes("check_caption.py")), "S12c gates on the caption checker");
});

test("S7 runs when S6g reports NEEDS-ASSET", async () => {
  const { runner, state } = makeRunner(({ stageId }) => stageId === "S6" ? { needsAsset: true } : {});
  await runner.runAll(state);
  assert.equal(state.flags.needsAsset, true);
  assert.equal(state.stages.S7.status, "passed");
  assert.equal(state.overall, "passed");
});

// ---------- story first, then the script (S4a -> S4b -> S4) ----------

test("S4a story, S4b comprehension on another model, then S4 converts the story", async () => {
  const { runner, state, contentRoot } = makeRunner();
  assert.deepEqual(state.stageOrder.slice(0, 4), ["S4a", "S4b", "S4", "S5"], "story and its gate precede the script");
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  const reelDir = join(contentRoot, "reels", "test-reel");
  assert.ok(existsSync(join(reelDir, "story.md")), "the story artifact exists before the script");
  const comprehension = JSON.parse(readFileSync(join(reelDir, "reviews", "comprehension-check.json"), "utf8"));
  assert.equal(comprehension.verdict, "PASS");
  // The comprehension gate is a different model from the story writer.
  const storyModel = state.stages.S4a.model;
  const checkModel = state.stages.S4b.reviewerModels["comprehension-check"] ?? state.stages.S4b.model;
  assert.ok(storyModel && checkModel, "both story-writer and comprehension-check ran on a model");
  assert.ok(!sameModel(storyModel, checkModel), `${checkModel} may not review its own story`);
  // The script stage is handed the passed story, not asked to invent one.
  const prompt = readFileSync(join(reelDir, "prompts", "S4-script-writer-r1.md"), "utf8");
  assert.match(prompt, /story\.md/, "S4 prompt lists the story as an input");
});

test("a failed comprehension check sends the story back to S4a, then continues", async () => {
  const { runner, state, contentRoot } = makeRunner(({ stageId, round }) =>
    stageId === "S4b" && round === 1
      ? { verdict: "REVISE", lineFixes: [{ line_ref: "story line 1", current: "a", replacement: "b", reason: "no situation stated" }] }
      : {});
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  assert.equal(state.stages.S4a.round, 2, "the story was rewritten");
  assert.equal(state.stages.S4b.round, 2, "the gate re-read the rewritten story");
  const retryPrompt = join(contentRoot, "reels", "test-reel", "prompts", "S4a-story-writer-r2.md");
  assert.ok(existsSync(retryPrompt));
  assert.match(readFileSync(retryPrompt, "utf8"), /Fixes required by the previous review round/);
});

test("three failed comprehension checks drop the reel at the story gate", async () => {
  const { runner, state } = makeRunner(({ stageId }) => stageId === "S4b" ? { verdict: "REVISE" } : {});
  await runner.runAll(state);
  assert.equal(state.overall, "dropped");
  assert.equal(state.stages.S4b.status, "dropped");
  assert.equal(state.stages.S4.status, "pending", "the script never ran");
});

test("S7 runs from script.json needs_asset[] with no literal NEEDS-ASSET string", async () => {
  const { runner, state, contentRoot } = makeRunner(({ stageId }) => stageId === "S6" ? { needsAsset: true } : {});
  await runner.runAll(state);
  const scriptText = readFileSync(join(contentRoot, "reels", "test-reel", "script.json"), "utf8");
  assert.ok(!scriptText.includes("NEEDS-ASSET"), "no literal marker in the fixture");
  assert.equal(state.flags.needsAsset, true);
  assert.deepEqual(state.flags.needsAssetItems, ["fake-prop"]);
  assert.equal(state.stages.S7.status, "passed");
});

test("S7 runs when the scene director routes a defect to the prop artist", async () => {
  const { runner, state } = makeRunner(({ stageId }) => stageId === "S6"
    ? { defects: [{ id: "D1", severity: "blocking", owning_stage: "prop-artist", message: "the missing pot must be drawn" }] }
    : {});
  await runner.runAll(state);
  assert.equal(state.flags.needsAsset, true);
  assert.equal(state.stages.S7.status, "passed");
});

// ---------- pack-declared production defaults ----------

test("script_defaults: matching meta passes the S6g contract, a mismatch fails it", async () => {
  const matching = makeRunner();
  write(join(matching.root, "packs", "testpack", "pack.yaml"),
    "name: testpack\nscript_defaults:\n  format: serial-narrated\n  pace_profile: reel-natural\n");
  await matching.runner.runAll(matching.state);
  assert.equal(matching.state.overall, "passed", "the shipped fake scene plan matches its pack");

  const wrong = makeRunner();
  write(join(wrong.root, "packs", "testpack", "pack.yaml"),
    "name: testpack\nscript_defaults:\n  format: comic\n  pace_profile: reel-natural\n");
  await wrong.runner.runAll(wrong.state);
  assert.equal(wrong.state.overall, "failed");
  assert.match(wrong.state.stages.S6g.error ?? "", /script_defaults/);
  assert.match(wrong.state.stages.S6g.error ?? "", /meta\.format/);
});

test("pack golden_reels, always_include and acceptance reach the stage prompts", async () => {
  const { runner, state, root, contentRoot } = makeRunner();
  const packDir = join(root, "packs", "testpack");
  write(join(packDir, "rules.md"), "# Standing rules\n\nAlways name the mechanism in the same line.\n");
  write(join(packDir, "golden", "ref-1", "script.json"),
    JSON.stringify({ meta: { format: "serial-narrated", pace_profile: "reel-natural" }, scenes: [] }));
  write(join(packDir, "acceptance.yaml"), "words_per_second: [1.8, 2.1]\nturns_per_minute: [12, 15]\n");
  write(join(packDir, "pack.yaml"), [
    "name: testpack",
    "always_include: [rules.md]",
    "golden_reels:",
    "  - id: ref-1",
    "    script: golden/ref-1/script.json",
    "acceptance: acceptance.yaml",
    "",
  ].join("\n"));
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  const prompt = (name: string) => readFileSync(join(contentRoot, "reels", "test-reel", "prompts", name), "utf8");

  for (const name of ["S4a-story-writer-r1.md", "S4-script-writer-r1.md", "S6-scene-director-r1.md", "S12-reel-reviewer-r1.md"]) {
    const text = prompt(name);
    assert.match(text, /Always include \(binding pack rules\)/, `${name} carries always_include`);
    assert.match(text, /Always name the mechanism/, `${name} inlines the rule file verbatim`);
    assert.match(text, /Golden references \(shape, never content\)/, `${name} carries the golden reference`);
    assert.match(text, /ref-1/, `${name} names the golden reference id`);
  }
  const listener = prompt("S5-review-listener-r1.md");
  assert.match(listener, /Always name the mechanism/, "always_include reaches every stage, not only writers");
  assert.ok(!/Golden references/.test(listener), "golden references stay on the stages that asked for them");

  const s12 = prompt("S12-reel-reviewer-r1.md");
  assert.match(s12, /Acceptance numbers \(binding, from the pack\)/);
  assert.match(s12, /1\.8/);
  assert.match(s12, /turns_per_minute/);
});

test("optional S2b mechanism hunt is off by default and runs when enabled", async () => {
  const off = makeRunner();
  assert.ok(!off.state.stageOrder.includes("S2b"), "optional stages stay out of the default graph");

  const on = makeRunner(undefined, { config: { optionalStages: ["S2b"] } });
  assert.deepEqual(on.state.stageOrder.slice(0, 3), ["S2b", "S4a", "S4b"]);
  await on.runner.runAll(on.state);
  assert.equal(on.state.overall, "passed");
  const reelDir = join(on.contentRoot, "reels", "test-reel");
  assert.ok(existsSync(join(reelDir, "mechanism.md")), "the mechanism hunt wrote its artifact");
  const prompt = readFileSync(join(reelDir, "prompts", "S4a-story-writer-r1.md"), "utf8");
  assert.match(prompt, /mechanism\.md/, "the story stage is handed the mechanism file");
});

test("a reel is not reported passed while the reel review says REVISE", async () => {
  const { runner, state, contentRoot } = makeRunner();
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  const reelDir = join(contentRoot, "reels", "test-reel");
  // A hand-repaired render whose review still carries the old verdict.
  write(join(reelDir, "reel-review.json"), JSON.stringify({ stage: "S12", verdict: "REVISE", defects: [] }));
  const edited = runner.load("test-reel");
  edited.overall = "running";
  edited.stages.S12c.status = "pending";
  saveState(contentRoot, edited);
  const after = runner.load("test-reel");
  await runner.runAll(after);
  assert.equal(after.overall, "failed");
  assert.match(after.stages.S12.error ?? "", /not deliverable without PASS/);
});

test("a tool exit code 75 holds the stage (waiting), and a later run resumes it", async () => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-hold-"));
  const contentRoot = join(root, "content");
  const stagesDir = join(root, "stages");
  const concept = join(root, "concept.md");
  writeFileSync(concept, "# concept\n");
  write(join(root, "config", "agents.yaml"), "stages: {}\n");
  write(join(root, "packs", "testpack", "pack.yaml"), "name: testpack\n");
  const graph = (command: string) => [
    "stages:",
    "  - id: T1",
    "    kind: tool",
    "    review_stage: null",
    "    inputs: []",
    '    outputs: ["out.txt"]',
    `    commands: ["${command}"]`,
    "",
  ].join("\n");
  write(join(stagesDir, "stages.yaml"), graph("exit 75"));
  const launcher = {
    kind: "test-shell",
    async launch() { return { agentId: "x", model: "m", tokens: { input: null, output: null, total: null } }; },
  };
  const build = () => {
    const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot, pipelineDir: stagesDir });
    return new PipelineRunner({
      roots, config: { launcher: "manual", ttsDailyLimit: 10 },
      launcher: launcher as never, resolver: new ConfigOnlyResolver(), grader: new NullGrader(),
    });
  };
  const first = build();
  const state = first.newReel("testpack", "hold-reel", concept);
  await first.runAll(state);
  assert.equal(state.stages.T1.status, "waiting");
  assert.equal(state.overall, "waiting");
  assert.match(state.stages.T1.error ?? "", /exit 75/);

  write(join(stagesDir, "stages.yaml"), graph("echo ok > {reelDir}/out.txt"));
  const second = build();
  const resumed = second.load("hold-reel");
  const r = second.retry("hold-reel");
  assert.deepEqual(r.reset, ["T1"], "a held stage is resumable, not failed");
  await second.runAll(resumed);
  assert.equal(resumed.overall, "passed");
  assert.ok(existsSync(join(contentRoot, "reels", "hold-reel", "out.txt")));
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

test("S5 REVISE with a blocking defect owned by an earlier stage routes there", async () => {
  const { runner, state, contentRoot } = makeRunner(({ stageId, round }) =>
    stageId === "S5" && round === 1
      ? {
        verdict: "REVISE",
        defects: [{
          id: "D1", severity: "blocking", owning_stage: "S4a", location: "story line 1",
          evidence: "no place is named", message: "the story never says where the characters are",
        }],
      }
      : {});
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  assert.equal(state.stages.S4a.round, 2, "the earliest named stage was reset and rewritten");
  assert.equal(state.stages.S4b.round, 2, "the comprehension gate reran on the new story");
  assert.equal(state.stages.S4.round, 2, "the script was rebuilt from the rewritten story");
  assert.equal(state.stages.S5.round, 2, "the panel reviewed the rebuilt script");
  const prompt = readFileSync(join(contentRoot, "reels", "test-reel", "prompts", "S4a-story-writer-r2.md"), "utf8");
  assert.match(prompt, /the story never says where the characters are/, "the defect is the routed stage's fix note");
});

test("S5 REVISE with only a downstream owning_stage stays on the script stage", async () => {
  const { runner, state } = makeRunner(({ stageId, round }) =>
    stageId === "S5" && round === 1
      ? { verdict: "REVISE", defects: [{ id: "D1", severity: "blocking", owning_stage: "S6", message: "scene plan wording" }] }
      : {});
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  assert.equal(state.stages.S4a.round, 1, "a later stage's defect never resets the story stage");
  assert.equal(state.stages.S4.round, 2, "the default fix owner (S4) still gets the round");
});

test("S5 routing to an earlier stage still drops after three REVISE rounds", async () => {
  const { runner, state } = makeRunner(({ stageId }) => stageId === "S5"
    ? { verdict: "REVISE", defects: [{ id: "D1", severity: "blocking", owning_stage: "S4a", message: "story defect" }] }
    : {});
  await runner.runAll(state);
  assert.equal(state.overall, "dropped");
  assert.equal(state.stages.S5.status, "dropped");
  assert.equal(state.stages.S4a.round, 3, "round limits still apply to a routed REVISE");
});

// ---------- stale outputs from an earlier round/run are never accepted ----------

/**
 * Launcher that re-creates given files with an mtime one minute in the past:
 * the previous attempt's leftover output, restored no matter what this
 * attempt's prompt asked for. Simulates a launcher whose agent rewinds or
 * copies stale work instead of writing fresh output.
 */
class StaleRestoringLauncher implements Launcher {
  readonly kind = "stale-restore";
  private files: Record<string, string>;
  constructor(files: Record<string, string>) { this.files = files; }
  async launch(req: LaunchRequest): Promise<LaunchResult> {
    for (const out of req.outputs) {
      const content = this.files[out];
      if (content == null) continue;
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, content);
      const old = new Date(Date.now() - 60_000);
      utimesSync(out, old, old);
    }
    return { agentId: `stale-${req.stageId}-r${req.round}`, model: req.model, tokens: { input: null, output: null, total: null } };
  }
}

const S5_AGENTS = ["review-listener", "review-fact-compliance", "review-engagement", "review-continuity"];

test("a stale panel review PASS left from an earlier run is never accepted", async () => {
  const { runner, state, contentRoot } = makeRunner();
  await runner.runNext(state); // S4a
  await runner.runNext(state); // S4b
  await runner.runNext(state); // S4
  assert.equal(state.stages.S4.status, "passed");
  const reelDir = join(contentRoot, "reels", "test-reel");
  const staleFiles: Record<string, string> = {};
  for (const agent of S5_AGENTS) {
    const p = join(reelDir, "reviews", `${agent}.json`);
    staleFiles[p] =
      JSON.stringify({ stage: "S5", verdict: "PASS", scores: {}, line_fixes: [], defects: [], summary: "stale pass" });
    write(p, staleFiles[p]); // leftover from an earlier run, sitting at the expected path
    const old = new Date(Date.now() - 60_000);
    utimesSync(p, old, old);
  }
  // Every launch "succeeds" but only ever restores the previous run's PASS files.
  runner.deps.launcher = new StaleRestoringLauncher(staleFiles);
  await runner.runNext(state); // S5
  assert.equal(state.stages.S5.status, "failed");
  assert.equal(state.overall, "failed");
  assert.notEqual(state.stages.S5.verdict, "PASS", "a leftover review file must never become the verdict");
  assert.match(state.stages.S5.error ?? "", /missing or invalid review\.json/);
  assert.ok(existsSync(join(reelDir, ".stale", "reviews", "review-listener.json")),
    "the leftover review file is kept aside under .stale/, not deleted");
});

test("fresh panel reviews replace stashed leftovers and pass", async () => {
  const { runner, state, contentRoot } = makeRunner();
  await runner.runNext(state); // S4a
  await runner.runNext(state); // S4b
  await runner.runNext(state); // S4
  const reelDir = join(contentRoot, "reels", "test-reel");
  for (const agent of S5_AGENTS) {
    write(join(reelDir, "reviews", `${agent}.json`),
      JSON.stringify({ stage: "S5", verdict: "PASS", scores: {}, line_fixes: [], defects: [], summary: "stale pass" }));
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(reelDir, "reviews", `${agent}.json`), old, old);
  }
  await runner.runNext(state); // S5 with the fake launcher: writes fresh files this attempt
  assert.equal(state.stages.S5.status, "passed");
  assert.equal(state.stages.S5.verdict, "PASS");
  const review = JSON.parse(readFileSync(join(reelDir, "reviews", "review-listener.json"), "utf8")) as { summary?: string };
  assert.equal(review.summary, "fake review", "the verdict came from the fresh file, not the leftover");
});

test("a stale generator output is not accepted as the stage's work", async () => {
  const { runner, state, contentRoot } = makeRunner();
  await runner.runNext(state); // S4a
  await runner.runNext(state); // S4b
  assert.equal(state.stages.S4b.status, "passed");
  const reelDir = join(contentRoot, "reels", "test-reel");
  const staleFiles: Record<string, string> = {
    [join(reelDir, "script.md")]: "# stale script from an earlier run\nasker: old\n",
    [join(reelDir, "reviews", "script-writer.json")]: JSON.stringify({ stage: "S4", verdict: "PASS", summary: "stale" }),
  };
  runner.deps.launcher = new StaleRestoringLauncher(staleFiles);
  await runner.runNext(state); // S4
  assert.equal(state.stages.S4.status, "failed");
  assert.equal(state.overall, "failed");
  assert.notEqual(state.stages.S4.verdict, "PASS", "a leftover script must never pass the stage");
  assert.match(state.stages.S4.error ?? "", /missing outputs|candidates exhausted/);
  const recoveries = state.ledger.flatMap((e) => e.recoveries ?? []).map((r) => r.reason);
  assert.ok(recoveries.some((r) => r.includes("no outputs")), "the no-output recovery path handled the stale output");
  assert.ok(existsSync(join(reelDir, ".stale", "script.md")), "stale generator output kept aside under .stale/");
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
  await runner.runNext(state); // S4a (story) passes
  assert.equal(state.stages.S4a.status, "passed");
  const crashed = loadState(contentRoot, "test-reel");
  crashed.stages.S4b.status = "running"; // simulate a crash mid-stage
  saveState(contentRoot, crashed);
  const resumed = runner.load("test-reel");
  await runner.runAll(resumed);
  assert.equal(resumed.overall, "passed");
  assert.equal(resumed.stages.S4b.status, "passed");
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
  const reelDir = join(contentRoot, "reels", "test-reel");

  // Story first (S4a), then its comprehension gate (S4b), then the script (S4).
  await runner.runNext(state); // prepares S4a, stops
  assert.equal(state.stages.S4a.status, "pending");
  assert.match(state.stages.S4a.error ?? "", /awaiting manual/);
  const storyPrompt = join(reelDir, "prompts", "S4a-story-writer-r1.md");
  assert.ok(existsSync(storyPrompt), "story prompt file written");
  assert.equal(printed.length, 1);
  assert.ok(printed[0].includes(storyPrompt), "print into prompt file path");
  assert.ok(printed[0].includes("model story-model"), "print names the assigned model");
  assert.ok(printed[0].includes("story.md"), "print lists output files");
  assert.ok(printed[0].includes("# S4a story-writer"), "exact prompt text printed");
  assert.ok(!existsSync(join(reelDir, "story.md")), "manual launcher writes no stage outputs itself");
  write(join(reelDir, "story.md"), "# story\n## Story (spoken lines)\nasker: hello\n");
  write(join(reelDir, "reviews", "story-writer.json"),
    JSON.stringify({ stage: "S4a", verdict: "PASS", scores: {}, line_fixes: [], defects: [] }));
  await runner.runNext(state); // adopts S4a
  assert.equal(state.stages.S4a.status, "passed");
  await runner.runNext(state); // prepares S4b (comprehension), stops
  assert.equal(state.stages.S4b.status, "pending");
  write(join(reelDir, "reviews", "comprehension-check.json"),
    JSON.stringify({ stage: "S4b", verdict: "PASS", answers: {}, scores: {}, line_fixes: [], defects: [] }));
  await runner.runNext(state); // adopts S4b
  assert.equal(state.stages.S4b.status, "passed");

  await runner.runNext(state); // prepares S4, stops
  assert.equal(state.stages.S4.status, "pending");
  assert.match(state.stages.S4.error ?? "", /awaiting manual/);
  const promptPath = join(reelDir, "prompts", "S4-script-writer-r1.md");
  assert.ok(existsSync(promptPath), "script prompt file written");
  assert.ok(printed.some((t) => t.includes(promptPath)), "script prompt printed");
  assert.ok(printed.some((t) => t.includes("# S4 script-writer")), "exact prompt text printed");

  // The user's own agent does the stage work.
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
  // S4a story, S4b comprehension, then S4 script: run until the script stage is done.
  for (let i = 0; i < 4 && state.stages.S4.status !== "passed"; i++) await runner.runNext(state);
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

// ---------- G1: project overrides, dry-run resolution, vision, path safety ----------

const execFileP = promisify(execFile);
const cliPath = join(pipelineDir, "cli.ts");

class RecordingFake extends FakeLauncher {
  seen: LaunchRequest[] = [];
  async launch(req: LaunchRequest): Promise<LaunchResult> {
    this.seen.push({ ...req });
    return super.launch(req);
  }
}

/** Runner over a temp project whose agents.yaml is replaced by `yaml`. */
function runnerWithAgents(yaml: string, opts: {
  launcher?: unknown; resolver?: unknown; grader?: unknown; config?: Record<string, unknown>; pipelineDir?: string;
} = {}) {
  const { root, contentRoot, concept } = tempProject();
  write(join(root, "config", "agents.yaml"), yaml);
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot, pipelineDir: opts.pipelineDir ?? pipelineDir });
  const runner = new PipelineRunner({
    roots,
    pipelineDir: opts.pipelineDir,
    config: { launcher: "fake", routerCli: "", ttsDailyLimit: 10, ...(opts.config ?? {}) },
    launcher: (opts.launcher as never) ?? new FakeLauncher(),
    resolver: (opts.resolver as never) ?? new ConfigOnlyResolver(),
    grader: (opts.grader as never) ?? new NullGrader(),
  });
  const state = runner.newReel("testpack", "test-reel", concept);
  return { runner, state, root, contentRoot, concept };
}

const CUSTOM_STAGES = `
vars:
  probeStageVar: from-stages-yaml
stages:
  - id: T1
    kind: tool
    config_key: renderer
    tool: probe
    inputs: ["{concept}"]
    outputs: ["probe-out.txt"]
    commands: ["echo {ttsDir} {videoDir} {probeDir} {probeStageVar}"]
`;

test("G1.1 project stages.yaml + named dirs override {ttsDir}/{videoDir} in the plan", async () => {
  const { root } = tempProject();
  const customDir = join(root, "my-pipeline");
  write(join(customDir, "stages.yaml"), CUSTOM_STAGES);
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, pipelineDir: customDir });
  const runner = new PipelineRunner({
    roots,
    config: {
      launcher: "fake", ttsDailyLimit: 10,
      dirs: { ttsDir: "my-tools/tts", videoDir: "{projectRoot}/my-renderer", probeDir: "probe/named" },
    },
    launcher: new FakeLauncher(),
    resolver: new ConfigOnlyResolver(),
    grader: new NullGrader(),
  });
  assert.deepEqual(runner.stages.map((d) => d.id), ["T1"], "project stage graph loaded, not the bundled one");
  const state = runner.newReel("testpack", "probe-reel", join(root, "concept.md"));
  const plan = (await runner.dryRunPlan(state)).join("\n");
  assert.ok(plan.includes(join(root, "my-tools", "tts")), "plan uses project {ttsDir}");
  assert.ok(plan.includes(join(root, "my-renderer")), "plan uses project {videoDir}");
  assert.ok(plan.includes(join(root, "probe", "named")), "plan resolves arbitrary {probeDir}");
  assert.ok(plan.includes("from-stages-yaml"), "plan resolves stages.yaml top-level vars");
  await runner.runAll(state);
  assert.equal(state.stages.T1.status, "passed");
  assert.ok(existsSync(join(runner.roots.contentRoot, "reels", "probe-reel", "probe-out.txt")));
});

test("G1.1 pipelineDir precedence: flag/deps > config > project config/reel-it > bundled", () => {
  const { root } = tempProject();
  // Project auto-detection: <project>/config/reel-it/stages.yaml.
  const projectDir = join(root, "config", "reel-it");
  write(join(projectDir, "stages.yaml"), CUSTOM_STAGES);
  const auto = resolveRoots({ projectRoot: root, pluginRoot: root });
  assert.equal(auto.pipelineDir, projectDir, "project config/reel-it/stages.yaml wins over the bundled graph");
  // Explicit pipelineDir beats the project location.
  const explicit = join(root, "elsewhere");
  write(join(explicit, "stages.yaml"), CUSTOM_STAGES);
  assert.equal(
    resolveRoots({ projectRoot: root, pluginRoot: root, pipelineDir: explicit }).pipelineDir,
    explicit,
  );
  // Engine-config pipelineDir (relative to the project) beats auto-detection,
  // and an explicit deps.pipelineDir (--pipeline-dir) beats the config value.
  const viaConfig = new PipelineRunner({
    roots: resolveRoots({ projectRoot: root, pluginRoot: root }),
    config: { launcher: "fake", pipelineDir: "elsewhere" },
    launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), grader: new NullGrader(),
  });
  assert.equal(viaConfig.roots.pipelineDir, explicit, "config pipelineDir resolved against the project root");
  const viaFlag = new PipelineRunner({
    roots: resolveRoots({ projectRoot: root, pluginRoot: root }),
    pipelineDir: projectDir,
    config: { launcher: "fake", pipelineDir: "elsewhere" },
    launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), grader: new NullGrader(),
  });
  assert.equal(viaFlag.roots.pipelineDir, projectDir, "--pipeline-dir beats config pipelineDir");
});

test("G1.1 CLI --pipeline-dir drives `new` stage order and the dry-run plan", async () => {
  const { root, contentRoot, concept } = tempProject();
  const customDir = join(root, "cli-pipeline");
  write(join(customDir, "stages.yaml"), CUSTOM_STAGES);
  const cli = (args: string[]) => execFileP(process.execPath,
    ["--experimental-strip-types", cliPath, ...args], { cwd: root });
  await cli(["new", "testpack", "cli-reel", "--concept", concept,
    "--project-root", root, "--content-root", contentRoot, "--pipeline-dir", customDir]);
  const saved = JSON.parse(readFileSync(join(contentRoot, "reels", "cli-reel", "pipeline.json"), "utf8")) as { stageOrder: string[] };
  assert.deepEqual(saved.stageOrder, ["T1"]);
  const { stdout } = await cli(["run", "cli-reel", "--dry-run",
    "--project-root", root, "--content-root", contentRoot, "--pipeline-dir", customDir]);
  assert.ok(stdout.includes("T1"), "dry-run plan shows the project stage");
});

test("G1.2 dry run uses the configured resolver and never shows the generator as its reviewer", async () => {
  const seenVisionFlags: boolean[] = [];
  const resolver = {
    kind: "router",
    pick: async (_summary: string, cfg?: { needs_vision?: boolean; router_role?: string }): Promise<RouterPick> => {
      seenVisionFlags.push(Boolean(cfg?.needs_vision));
      return {
        model: "writer-model", difficulty: "standard", alternatives: ["reviewer-model"],
        paseoProvider: "opencode/opencode/writer-model", variant: "high",
      };
    },
  };
  const { runner, state } = runnerWithAgents(AGENTS_YAML, { resolver });
  const plan = await runner.dryRunPlan(state);
  const text = plan.join("\n");
  assert.ok(text.includes("external router"), "plan reports router resolution");
  assert.ok(seenVisionFlags.includes(true), "resolver was consulted for needs_vision stages");
  // Fresh reel: S4 has not run, so the panel/S12 reviewer filter must use the
  // *planned* generator model (writer-model), never the empty state.
  for (const line of plan.filter((l) => l.includes("[review]"))) {
    assert.ok(!line.includes("model=writer-model"), `reviewer line reuses generator: ${line}`);
  }
  assert.ok(!text.includes("WARNING: reviewer model equals generator"), text);
  assert.ok(text.includes("provider=opencode/opencode/writer-model"), "plan surfaces the router provider string");
  assert.ok(text.includes("variant=high"), "plan surfaces the router variant");
});

test("G1.2 CLI dry run resolves through routerCli from the engine config", async () => {
  const { root, contentRoot, concept } = tempProject();
  const routerScript = join(root, "fake-router.mjs");
  write(routerScript, [
    "const out = { model: 'router-pick-model', difficulty: 'standard',",
    "  paseoProvider: 'opencode/opencode/router-pick-model', variant: 'low', alternatives: [] };",
    "process.stdout.write(JSON.stringify(out));",
  ].join("\n"));
  write(join(root, "reel-it.config.json"), JSON.stringify({ launcher: "fake", routerCli: routerScript }));
  const pluginRoot = join(pipelineDir, "..", "..");
  const cli = (args: string[]) => execFileP(process.execPath,
    ["--experimental-strip-types", cliPath, ...args], { cwd: root });
  await cli(["new", "testpack", "dry-reel", "--concept", concept,
    "--project-root", root, "--plugin-root", pluginRoot, "--content-root", contentRoot]);
  const { stdout } = await cli(["run", "dry-reel", "--dry-run",
    "--project-root", root, "--plugin-root", pluginRoot, "--content-root", contentRoot]);
  assert.ok(stdout.includes("model=router-pick-model"), "dry run shows the router pick, not (none)");
  assert.ok(stdout.includes("provider=opencode/opencode/router-pick-model"));
  const { stdout: noResolve } = await cli(["run", "dry-reel", "--dry-run", "--no-resolve",
    "--project-root", root, "--plugin-root", pluginRoot, "--content-root", contentRoot]);
  assert.ok(!noResolve.includes("router-pick-model"), "--no-resolve forces config-only resolution");
});

test("G1.3 paseo provider derivation: opencode, opencode-go, antigravity, bare, qualified, override", () => {
  assert.equal(toProviderModel("opencode/example-model"), "opencode/opencode/example-model");
  assert.equal(toProviderModel("opencode-go/example-model"), "opencode/opencode-go/example-model");
  assert.equal(toProviderModel("antigravity/example-model"), "opencode/antigravity/example-model");
  assert.equal(toProviderModel("example-model"), "opencode/opencode/example-model");
  assert.equal(toProviderModel("opencode/opencode-go/example-model"), "opencode/opencode-go/example-model", "already qualified passes through");
  assert.equal(toProviderModel("antigravity/example-model", "antigravity/example-model"), "antigravity/example-model", "router override is verbatim");
  assert.equal(bareModelId("opencode/opencode-go/example-model"), "opencode-go/example-model");
  assert.equal(bareModelId("antigravity/example-model"), "example-model");
  assert.equal(bareModelId("opencode/opencode/example-model"), "opencode/example-model");
});

test("G1.3 paseo modes are per-provider (build for opencode, full-access style elsewhere)", () => {
  assert.equal(modeForProvider("opencode/opencode/example-model"), "build", "legacy default kept for opencode");
  assert.equal(modeForProvider("antigravity/example-model"), undefined, "no mode invented for other harnesses");
  assert.equal(
    modeForProvider("antigravity/example-model", { modes: { antigravity: "full-access" } }),
    "full-access",
  );
  assert.equal(
    modeForProvider("opencode/opencode/example-model", { modes: { opencode: "plan" } }),
    "plan",
    "per-provider map beats the legacy default",
  );
});

test("G1.3 paseo adapter passes provider/model/variant/workspace as argv (fake binary, no shell)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-paseo-"));
  const bin = join(dir, "fake-paseo.mjs");
  write(bin, [
    "#!/usr/bin/env node",
    'import { writeFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    'if (args[0] === "run") { writeFileSync("paseo-run-argv.json", JSON.stringify(args)); process.stdout.write(JSON.stringify({ id: "agent-1" })); }',
    'else if (args[0] === "wait") process.stdout.write("ok");',
    'else if (args[0] === "inspect") process.stdout.write(JSON.stringify({ tokens: { input: 3, output: 4 } }));',
  ].join("\n"));
  chmodSync(bin, 0o755);
  const launcher = new PaseoLauncher(bin, {
    workspace: "ws-123",
    modes: { antigravity: "full-access" },
  });
  const evilPrompt = "do the work; touch pwned $(touch pwned2)";
  const result = await launcher.launch({
    stageId: "S12a", agent: "cover-designer", round: 1,
    model: "antigravity/example-model", name: "title with spaces",
    promptText: evilPrompt, promptPath: join(dir, "prompt.md"),
    reelDir: dir, cwd: dir, outputs: [],
    provider: "antigravity/example-model", variant: "high",
  });
  assert.equal(result.agentId, "agent-1");
  const argv = JSON.parse(readFileSync(join(dir, "paseo-run-argv.json"), "utf8")) as string[];
  assert.equal(argv[argv.indexOf("--provider") + 1], "antigravity/example-model", "router provider verbatim");
  assert.equal(argv[argv.indexOf("--model") + 1], "example-model", "--model is the bare model id");
  assert.equal(argv[argv.indexOf("--thinking") + 1], "high", "variant passes as --thinking");
  assert.equal(argv[argv.indexOf("--workspace") + 1], "ws-123");
  assert.equal(argv[argv.indexOf("--mode") + 1], "full-access", "per-provider mode for antigravity");
  assert.equal(argv[argv.length - 1], evilPrompt, "prompt is one literal argv token");
  assert.ok(!existsSync(join(dir, "pwned")), "shell metacharacters in the prompt did not execute");
});

test("adapter output parsing: agentId/id keys, trailing lines, pretty JSON, UUID fallback", () => {
  const uuid = "9542964b-9f18-4e14-8604-9b4ba30ed8b6";
  // a) pure single-line JSON, no trailing line
  assert.equal(extractAgentId(`{"agentId": "${uuid}", "status": "running"}`), uuid);
  // b) JSON object followed by a trailing non-JSON line
  assert.equal(
    extractAgentId(`{"agentId": "${uuid}", "status": "running"}\nUsing workspace ...\n`),
    uuid,
  );
  // c) `id` instead of `agentId`
  assert.equal(extractAgentId(`{"id": "${uuid}", "status": "running"}\nUsing workspace ...\n`), uuid);
  // d) UUID fallback in non-JSON text; a truncated dash string must not match
  assert.equal(extractAgentId(`agent ${uuid} created\n`), uuid);
  assert.equal(extractAgentId("agent 9542964b-9f18-4e14-8604 created\n"), "");
  // f) pretty-printed multi-line JSON object followed by a trailing line
  const pretty = `${JSON.stringify({ agentId: uuid, status: "running" }, null, 2)}\nUsing workspace ...\n`;
  assert.equal(extractAgentId(pretty), uuid);
  assert.deepEqual(parseFirstJsonObject(pretty), { agentId: uuid, status: "running" });
  // braces inside strings do not end the object early; leading lines are tolerated
  assert.equal(extractAgentId(`starting\n{"agentId": "${uuid}", "note": "} {"}\nUsing workspace ...\n`), uuid);
});

test("adapter launch + inspect tolerate trailing non-JSON lines (fake binary)", async () => {
  const uuid = "9542964b-9f18-4e14-8604-9b4ba30ed8b6";
  const dir = mkdtempSync(join(tmpdir(), "reel-it-adapter-parse-"));
  const bin = join(dir, "fake-cli.mjs");
  const runOut = `{"agentId": "${uuid}", "status": "running"}\nUsing workspace ...\n`;
  const inspectOut = `${JSON.stringify({ tokens: { inputTokens: 11, outputTokens: 7, totalTokens: 18 } })}\nUsing workspace ...\n`;
  write(bin, [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    `if (args[0] === "run") process.stdout.write(${JSON.stringify(runOut)});`,
    `else if (args[0] === "wait") process.stdout.write("ok");`,
    `else if (args[0] === "inspect") process.stdout.write(${JSON.stringify(inspectOut)});`,
  ].join("\n"));
  chmodSync(bin, 0o755);
  const launcher = new PaseoLauncher(bin);
  const result = await launcher.launch({
    stageId: "S4", agent: "script-writer", round: 1, model: "example-model",
    name: "t", promptText: "PROMPT", promptPath: join(dir, "prompt.md"),
    reelDir: dir, cwd: dir, outputs: [],
  });
  assert.equal(result.agentId, uuid);
  assert.deepEqual(result.tokens, { input: 11, output: 7, total: 18 });
});

test("G1.5 RouterResolver forwards --explore/--require-vision and keeps paseoProvider/variant/score", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-router-"));
  const cli = join(dir, "router.mjs");
  const argvFile = join(dir, "router-argv.json");
  write(cli, [
    'import { writeFileSync } from "node:fs";',
    "const args = process.argv.slice(2);",
    `writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args));`,
    "process.stdout.write(JSON.stringify({",
    "  model: 'vision-pick', difficulty: 'high', score: 8.5,",
    "  paseoProvider: 'opencode/opencode-go/vision-pick', variant: 'low',",
    "  capabilities: { input: ['text', 'image'], output: ['text'] },",
    "  alternatives: [{ model: 'alt-pick', paseoProvider: 'antigravity/alt-pick', variant: 'medium' }, 'plain-alt'],",
    "}));",
  ].join("\n"));
  const pick = await new RouterResolver(cli).pick("S12 reel-reviewer", {
    router_role: "review", needs_vision: true,
  });
  assert.ok(pick, "router answered");
  const argv = JSON.parse(readFileSync(argvFile, "utf8")) as string[];
  assert.ok(argv.includes("--explore"), "--explore forwarded");
  assert.ok(argv.includes("--require-vision"), "--require-vision forwarded for needs_vision stages");
  assert.equal(argv[argv.indexOf("--role") + 1], "review");
  assert.equal(pick.paseoProvider, "opencode/opencode-go/vision-pick");
  assert.equal(pick.variant, "low");
  assert.equal(pick.score, 8.5);
  assert.deepEqual(pick.capabilities, ["text", "image"]);
  assert.deepEqual(pick.alternatives, ["alt-pick", "plain-alt"]);
  assert.deepEqual(providerForModel(pick, "alt-pick"), { provider: "antigravity/alt-pick", variant: "medium" });
  assert.deepEqual(providerForModel(pick, "vision-pick"), { provider: "opencode/opencode-go/vision-pick", variant: "low" });
});

test("G1.4 resolveCandidates enforces the vision capability list for needs_vision stages", () => {
  const agents: AgentsConfig = {
    defaults: { vision_models: ["vision-model", "alt-vision-model"] },
    stages: {},
  };
  const cfg = { needs_vision: true, primary: "text-model", reviewer: ["alt-vision-model"], avoid: [] };
  const candidates = resolveCandidates(cfg, agents, {});
  assert.deepEqual(candidates, ["alt-vision-model"], "text-only primary filtered out by the capability list");
  // A non-vision stage is unaffected by the list.
  const plain = resolveCandidates({ primary: "text-model" }, agents, {});
  assert.deepEqual(plain, ["text-model"]);
});

const NO_VISION_YAML = `
defaults:
  reviewer_must_differ_from_generator: true
  vision_models: [vision-model]
stages:
  story-writer: { stage: S4a, router_role: write, primary: story-model }
  comprehension-check: { stage: S4b, router_role: review, primary: story-reviewer-model }
  script-writer: { stage: S4, router_role: write, primary: writer-model, reviewer: [reviewer-model] }
  review-listener: { stage: S5, router_role: review, primary: reviewer-model }
  review-fact-compliance: { stage: S5, router_role: review, primary: reviewer-model }
  review-engagement: { stage: S5, router_role: review, primary: reviewer-model }
  review-continuity: { stage: S5, router_role: review, primary: reviewer-model }
  scene-director: { stage: S6, router_role: implement, primary: writer-model }
  prop-artist: { stage: S7, router_role: implement, primary: vision-model, needs_vision: true }
  voice-director: { stage: S8, router_role: implement, primary: writer-model }
  voice-producer: { stage: S9, router_role: implement, primary: tool-model }
  sound-designer: { stage: S10, router_role: implement, primary: tool-model }
  renderer: { stage: S11, router_role: implement, primary: tool-model }
  reel-reviewer: { stage: S12, router_role: review, primary: writer-model, reviewer: [reviewer-model], needs_vision: true }
  cover-designer: { stage: S12a, router_role: write, primary: vision-model, needs_vision: true }
  caption-writer: { stage: S12c, router_role: write, primary: writer-model }
`;

test("G1.4 needs_vision stage fails clearly when no vision model is available (never runs a text model)", async () => {
  const launcher = new RecordingFake();
  const { runner, state } = runnerWithAgents(NO_VISION_YAML, { launcher });
  await runner.runAll(state);
  assert.equal(state.overall, "failed");
  assert.equal(state.stages.S12.status, "failed");
  assert.match(state.stages.S12.error ?? "", /no vision model available/);
  assert.ok(!launcher.seen.some((r) => r.stageId === "S12"), "no text model was launched for the vision stage");
});

test("G1.4 vision_fallback: manual pauses the stage for a human instead of failing", async () => {
  const yaml = NO_VISION_YAML.replace(
    "  vision_models: [vision-model]\n",
    "  vision_models: [vision-model]\n  vision_fallback: manual\n",
  );
  const launcher = new RecordingFake();
  const { runner, state } = runnerWithAgents(yaml, { launcher });
  await runner.runAll(state);
  assert.notEqual(state.overall, "passed");
  assert.equal(state.stages.S12.status, "pending");
  assert.match(state.stages.S12.error ?? "", /awaiting manual vision review: no vision model available/);
  assert.ok(!launcher.seen.some((r) => r.stageId === "S12"), "stage paused before launching any model");
});

test("G1.6 resolveWithinRoots keeps inputs/outputs inside the reel/project dirs", () => {
  const { root } = tempProject();
  const plugin = mkdtempSync(join(tmpdir(), "reel-it-plugin-"));
  const roots = resolveRoots({ projectRoot: root, pluginRoot: plugin, contentRoot: join(root, "content") });
  const reelDir = join(root, "content", "reels", "r1");
  assert.equal(resolveWithinRoots(roots, reelDir, "script.md", { kind: "output" }), join(reelDir, "script.md"));
  assert.equal(
    resolveWithinRoots(roots, reelDir, join(root, "renders", "r1.mp4"), { kind: "output" }),
    join(root, "renders", "r1.mp4"),
    "{projectRoot}-filled absolute outputs accepted",
  );
  assert.equal(
    resolveWithinRoots(roots, reelDir, "../../renders/r1.mp4", { kind: "output" }),
    join(root, "content", "renders", "r1.mp4"),
    "relative hops landing inside the project accepted",
  );
  assert.throws(
    () => resolveWithinRoots(roots, reelDir, "../../../../escape.txt", { kind: "output" }),
    /escapes the reel\/project dirs/,
  );
  assert.throws(
    () => resolveWithinRoots(roots, reelDir, "/etc/passwd", { kind: "input" }),
    /escapes the reel\/project dirs/,
  );
  assert.throws(
    () => resolveWithinRoots(roots, reelDir, join(roots.pluginRoot, "evil.txt"), { kind: "output" }),
    /escapes the reel\/project dirs/,
    "outputs may not write into the plugin installation",
  );
  const concept = join(root, "elsewhere", "concept.md");
  assert.equal(
    resolveWithinRoots(roots, reelDir, concept, { kind: "input", conceptPath: concept }),
    concept,
    "the concept file is an allowed input outside the roots",
  );
});

test("G1.6 a stage output escaping the project fails the stage loudly", async () => {
  const { root } = tempProject();
  const customDir = join(root, "escape-pipeline");
  write(join(customDir, "stages.yaml"), [
    "stages:",
    "  - id: T1",
    "    kind: tool",
    "    config_key: renderer",
    "    tool: probe",
    "    inputs: []",
    '    outputs: ["../../../../../escape.txt"]',
    "    commands: []",
    "",
  ].join("\n"));
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, pipelineDir: customDir });
  const runner = new PipelineRunner({
    roots, config: { launcher: "fake" },
    launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), grader: new NullGrader(),
  });
  const state = runner.newReel("testpack", "escape-reel", join(root, "concept.md"));
  await runner.runAll(state);
  assert.equal(state.stages.T1.status, "failed");
  assert.match(state.stages.T1.error ?? "", /escapes the reel\/project dirs/);
});

test("G1.5 router provider/variant reach the launcher request on a real run", async () => {
  const launcher = new RecordingFake();
  const resolver = {
    kind: "router",
    pick: async (_summary: string, cfg?: { router_role?: string }): Promise<RouterPick | null> => {
      if (cfg?.router_role === "write") {
        return {
          model: "writer-model", difficulty: "standard", alternatives: [],
          paseoProvider: "opencode/opencode/writer-model", variant: "high",
        };
      }
      return null;
    },
  };
  const { runner, state } = runnerWithAgents(AGENTS_YAML, { launcher, resolver });
  await runner.runAll(state);
  assert.equal(state.overall, "passed");
  const s4req = launcher.seen.find((r) => r.stageId === "S4");
  assert.ok(s4req);
  assert.equal(s4req.provider, "opencode/opencode/writer-model");
  assert.equal(s4req.paseoProvider, "opencode/opencode/writer-model");
  assert.equal(s4req.variant, "high");
  assert.equal(state.stages.S4.provider, "opencode/opencode/writer-model", "pick kept on stage state");
  assert.equal(state.stages.S4.variant, "high");
});

// ---------- H1: engine self-recovery ----------

type ScriptedOutcome = "none" | { json?: Record<string, unknown>; files?: Record<string, string> };

/**
 * Launcher that writes stage outputs like the fake one but is NOT marked fake,
 * so the stage's real (cheap, project-owned) gates run. Lets a test script the
 * exact failure and the exact fix round per stage/model/round.
 */
class ScriptedLauncher implements Launcher {
  readonly kind = "scripted";
  seen: LaunchRequest[] = [];
  private script: (req: LaunchRequest) => ScriptedOutcome;
  constructor(script: (req: LaunchRequest) => ScriptedOutcome) { this.script = script; }
  async launch(req: LaunchRequest): Promise<LaunchResult> {
    this.seen.push({ ...req });
    const outcome = this.script(req);
    const tokens = { input: null, output: null, total: null };
    if (outcome === "none") return { agentId: `scripted-${req.stageId}-r${req.round}`, model: req.model, tokens };
    for (const out of req.outputs) {
      mkdirSync(dirname(out), { recursive: true });
      const base = basename(out);
      let content: string;
      if (outcome.files && base in outcome.files) content = outcome.files[base];
      else if (base === "script.md") content = "# reel script\nasker: hello\n";
      else if (base === "comprehension.md") content = "# comprehension\nretold\n";
      else if (base === "script.json") content = JSON.stringify({ scenes: [{ id: "s1", text: "hello" }] });
      else if (base === "voice-plan.json") content = JSON.stringify({ requests: 1 });
      else if (base === "timing.json") content = JSON.stringify({ version: 2, audio: "dialogue.wav", totalSec: 1, scenes: {} });
      else if (base.endsWith(".json")) {
        content = JSON.stringify(outcome.json ?? {
          stage: req.stageId, verdict: "PASS", scores: { understanding: 8 }, line_fixes: [], defects: [],
        });
      } else content = "fake\n";
      writeFileSync(out, content);
    }
    return { agentId: `scripted-${req.stageId}-r${req.round}`, model: req.model, tokens };
  }
}

class RecordingGrader {
  grades: { model: string; role: string; score: number; difficulty: string; note: string }[] = [];
  async grade(g: { model: string; role: string; score: number; difficulty: string; note: string }): Promise<void> {
    this.grades.push(g);
  }
}

const GATE_GRAPH = `
stages:
  - id: A1
    kind: agent
    agent: scene-director
    config_key: scene-director
    review_stage: A1g
    inputs: []
    outputs: ["script.json"]
    gates: []
  - id: A1g
    kind: gate
    inputs: ["script.json"]
    outputs: ["reviews/A1g.json"]
    gates: ['grep -q OK {reelDir}/script.json || (echo "2 MISSING-IN-SCENE" && exit 1)']
`;

test("H1a a failing gate stage routes its exact output to the owning agent, then reruns the gate", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "gate-pipeline");
  write(join(graphDir, "stages.yaml"), GATE_GRAPH);
  const launcher = new ScriptedLauncher((req) => req.round === 1 ? {} : { files: { "script.json": "OK" } });
  const { runner, state, contentRoot } = runnerWithAgents(AGENTS_YAML, { launcher, pipelineDir: graphDir });
  await runner.runAll(state);

  assert.equal(state.overall, "passed");
  assert.equal(state.stages.A1g.status, "passed");
  assert.equal(state.stages.A1.round, 2, "owner agent got a fix round");
  const ownerEntry = state.ledger.find((e) => e.stage === "A1");
  assert.ok(ownerEntry, "owner attempt recorded");
  const prompt = readFileSync(join(contentRoot, "reels", "test-reel", "prompts", "A1-scene-director-r2.md"), "utf8");
  assert.ok(prompt.includes("2 MISSING-IN-SCENE"), "fix prompt carries the gate's exact stdout");
  assert.ok(prompt.includes("Fix round: fix only what is listed here"), "fix prompt says fix only these");
  const gateEntry = state.ledger.find((e) => e.stage === "A1g");
  assert.ok(gateEntry?.recoveries?.length, "gate recovery logged in the run ledger");
  assert.equal(gateEntry?.recoveries?.[0].reason.includes("A1"), true, "recovery names the owning stage");
  const runs = readFileSync(join(contentRoot, "ledger", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(runs.some((r) => r.stage === "A1" && String(r.note).startsWith("recovery:") && String(r.error).includes("MISSING-IN-SCENE")),
    "scorecard counts the rework against the owning agent's model");
});

test("H1b an agent stage's own failing gate gets one fix round with the gate output, up to max rounds", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "agent-gate-pipeline");
  write(join(graphDir, "stages.yaml"), `
stages:
  - id: A1
    kind: agent
    agent: scene-director
    config_key: scene-director
    inputs: []
    outputs: ["script.json"]
    gates: ['grep -q OK {reelDir}/script.json || (echo "3 MISSING-IN-SCENE" && exit 1)']
`);
  const fixed = new ScriptedLauncher((req) => req.round === 1 ? {} : { files: { "script.json": "OK" } });
  const pass = runnerWithAgents(AGENTS_YAML, { launcher: fixed, pipelineDir: graphDir });
  await pass.runner.runAll(pass.state);
  assert.equal(pass.state.overall, "passed", pass.state.stages.A1.error ?? "");
  assert.equal(pass.state.stages.A1.round, 2);
  const prompt = readFileSync(join(pass.contentRoot, "reels", "test-reel", "prompts", "A1-scene-director-r2.md"), "utf8");
  assert.ok(prompt.includes("3 MISSING-IN-SCENE"));
  assert.ok(pass.state.ledger.find((e) => e.stage === "A1")?.recoveries?.length);

  // Always failing: the reel fails only after the stage's max rounds are spent.
  const always = new ScriptedLauncher(() => ({}));
  const fail = runnerWithAgents(AGENTS_YAML, { launcher: always, pipelineDir: graphDir });
  await fail.runner.runAll(fail.state);
  assert.equal(fail.state.overall, "failed");
  assert.equal(fail.state.stages.A1.round, 3, "three attempts, then fail");
  assert.equal(fail.state.ledger.filter((e) => e.stage === "A1").length, 3, "one ledger entry per attempt");
});

test("H1g a gate fix round has its own budget: a stage that spent every review round still gets bounced", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "gate-after-rounds-pipeline");
  write(join(graphDir, "stages.yaml"), GATE_GRAPH);
  // Rounds 1..3 leave the contract broken, like a real scene plan that spent its
  // rounds on review fixes and then failed the renderer's prepare-reel gate; only
  // round 4 is valid. The old shared cap denied the third bounce and failed the reel.
  const launcher = new ScriptedLauncher((req) => req.round < 4
    ? { files: { "script.json": "BAD" } }
    : { files: { "script.json": "OK" } });
  const { runner, state, contentRoot } = runnerWithAgents(AGENTS_YAML, { launcher, pipelineDir: graphDir });
  await runner.runAll(state);

  assert.equal(state.overall, "passed", state.stages.A1g.error ?? "");
  assert.equal(state.stages.A1.round, 4, "the owner agent ran a fourth attempt");
  assert.equal(state.stages.A1.gateFixes, 3, "three gate-driven fix rounds, counted apart");
  assert.equal(state.stages.A1g.status, "passed");
  const prompt = readFileSync(join(contentRoot, "reels", "test-reel", "prompts", "A1-scene-director-r4.md"), "utf8");
  assert.ok(prompt.includes("2 MISSING-IN-SCENE"), "the fourth attempt carries the gate's exact output");
  const gateRecoveries = state.ledger.filter((e) => e.stage === "A1g").flatMap((e) => e.recoveries ?? []);
  assert.equal(gateRecoveries.length, 3, "one logged gate recovery per bounce");
});

test("H1g the gate fix budget is bounded, and then the gate failure stands", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "gate-budget-pipeline");
  write(join(graphDir, "stages.yaml"), GATE_GRAPH);
  const launcher = new ScriptedLauncher(() => ({ files: { "script.json": "BAD" } }));
  const { runner, state } = runnerWithAgents(AGENTS_YAML, { launcher, pipelineDir: graphDir });
  await runner.runAll(state);

  assert.equal(state.overall, "failed");
  assert.equal(state.stages.A1.round, 4, "one attempt plus three gate fix rounds, then stop");
  assert.equal(state.stages.A1.gateFixes, 3);
  assert.equal(state.stages.A1g.status, "failed");
  assert.match(state.stages.A1g.error ?? "", /MISSING-IN-SCENE/);
});

test("H1b manual launcher: a gate failure prepares a fix prompt instead of failing the reel", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "manual-gate-pipeline");
  write(join(graphDir, "stages.yaml"), `
stages:
  - id: A1
    kind: agent
    agent: scene-director
    config_key: scene-director
    inputs: []
    outputs: ["script.json"]
    gates: ['grep -q OK {reelDir}/script.json || (echo "1 MISSING-IN-SCENE" && exit 1)']
`);
  const manual = new ManualLauncher(() => {});
  const { runner, state, contentRoot } = runnerWithAgents(AGENTS_YAML, { launcher: manual, pipelineDir: graphDir });
  const reelDir = join(contentRoot, "reels", "test-reel");

  await runner.runNext(state); // prepare A1
  assert.match(state.stages.A1.error ?? "", /awaiting manual/);
  write(join(reelDir, "script.json"), "BAD");
  await runner.runNext(state); // adopt A1 -> gate fails -> fix prompt prepared
  assert.equal(state.overall, "running", "a fixable gate failure must not fail the reel in manual mode");
  assert.equal(state.stages.A1.status, "pending");
  assert.equal(state.stages.A1.round, 2);
  assert.match(state.stages.A1.error ?? "", /awaiting manual/);
  const fixPrompt = readFileSync(join(reelDir, "prompts", "A1-scene-director-r2.md"), "utf8");
  assert.ok(fixPrompt.includes("1 MISSING-IN-SCENE"), "fix prompt carries the gate output");

  write(join(reelDir, "script.json"), "OK");
  await runner.runNext(state); // adopt the fixed output, gate passes
  assert.equal(state.stages.A1.status, "passed");
  assert.equal(state.overall, "passed");
});

test("H1c manual launcher: a broken reviewer file gets a corrective prompt, not a failed reel", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "manual-panel-pipeline");
  write(join(graphDir, "stages.yaml"), `
stages:
  - id: S4
    kind: agent
    agent: script-writer
    config_key: script-writer
    inputs: []
    outputs: ["script.md", "reviews/script-writer.json"]
    gates: []
  - id: S5
    kind: panel
    agents: [review-listener, review-fact-compliance]
    config_key: review-listener
    inputs: ["script.md"]
    outputs:
      - "comprehension.md"
      - "reviews/review-listener.json"
      - "reviews/review-fact-compliance.json"
    gates: []
`);
  const manual = new ManualLauncher(() => {});
  const { runner, state, contentRoot } = runnerWithAgents(AGENTS_YAML, { launcher: manual, pipelineDir: graphDir });
  const reelDir = join(contentRoot, "reels", "test-reel");
  const review = (stage: string) => JSON.stringify({ stage, verdict: "PASS", scores: {}, line_fixes: [], defects: [] });

  await runner.runNext(state);
  write(join(reelDir, "script.md"), "# reel script\nasker: hello\n");
  write(join(reelDir, "reviews", "script-writer.json"), review("S4"));
  await runner.runNext(state); // adopt S4
  assert.equal(state.stages.S4.status, "passed");
  await runner.runNext(state); // prepare S5 prompts
  assert.match(state.stages.S5.error ?? "", /awaiting manual/);
  write(join(reelDir, "comprehension.md"), "retold\n");
  write(join(reelDir, "reviews", "review-fact-compliance.json"), review("S5"));
  write(join(reelDir, "reviews", "review-listener.json"), "{broken");

  await runner.runNext(state); // invalid reviewer file -> corrective prompt
  assert.equal(state.overall, "running");
  assert.equal(state.stages.S5.status, "pending");
  assert.match(state.stages.S5.error ?? "", /awaiting manual/);
  const fixPrompt = readFileSync(join(reelDir, "prompts", "S5-review-listener-r1.md"), "utf8");
  assert.ok(fixPrompt.includes("valid JSON only"), "corrective prompt carries the schema error");

  write(join(reelDir, "reviews", "review-listener.json"), review("S5"));
  await runner.runNext(state);
  assert.equal(state.stages.S5.status, "passed");
  assert.equal(state.overall, "passed");
});

test("H1c a malformed reviewer review.json is retried (same model, then fallbacks), never failing the reel", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "panel-pipeline");
  write(join(graphDir, "stages.yaml"), `
stages:
  - id: S4
    kind: agent
    agent: script-writer
    config_key: script-writer
    inputs: []
    outputs: ["script.md", "reviews/script-writer.json"]
    gates: []
  - id: S5
    kind: panel
    agents: [review-listener, review-fact-compliance]
    config_key: review-listener
    inputs: ["script.md"]
    outputs:
      - "comprehension.md"
      - "reviews/review-listener.json"
      - "reviews/review-fact-compliance.json"
    gates: []
`);
  const calls: Record<string, number> = {};
  const launcher = new ScriptedLauncher((req) => {
    calls[req.agent] = (calls[req.agent] ?? 0) + 1;
    if (req.agent === "review-listener" && calls[req.agent] === 1) {
      return { files: { "review-listener.json": "{not valid json" } };
    }
    return {};
  });
  const { runner, state, contentRoot } = runnerWithAgents(AGENTS_YAML, { launcher, pipelineDir: graphDir });
  await runner.runAll(state);

  assert.equal(state.overall, "passed", state.stages.S5.error ?? "");
  assert.equal(state.stages.S5.status, "passed");
  const listenerCalls = launcher.seen.filter((r) => r.stageId === "S5" && r.agent === "review-listener");
  assert.equal(listenerCalls.length, 2, "one retry after the malformed review");
  assert.equal(listenerCalls[1].model, listenerCalls[0].model, "same model retried first");
  const retryPrompt = readFileSync(join(contentRoot, "reels", "test-reel", "prompts", "S5-review-listener-r1-retry1.md"), "utf8");
  assert.ok(retryPrompt.includes("valid JSON only"), "retry prompt carries the schema error");
  const review = JSON.parse(readFileSync(join(contentRoot, "reels", "test-reel", "reviews", "review-listener.json"), "utf8"));
  assert.equal(review.verdict, "PASS");
  const runs = readFileSync(join(contentRoot, "ledger", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(runs.some((r) => r.stage === "S5" && String(r.note).includes("review json")), "recovery logged for the scorecard");
});

test("H1c a malformed S12 reel review is retried once, then the reel continues", async () => {
  let s12calls = 0;
  class FlakyS12Fake extends FakeLauncher {
    async launch(req: LaunchRequest): Promise<LaunchResult> {
      const result = await super.launch(req);
      if (req.stageId === "S12" && ++s12calls === 1) {
        writeFileSync(join(req.reelDir, "reel-review.json"), "{not json");
      }
      return result;
    }
  }
  const { runner, state } = runnerWithAgents(AGENTS_YAML, { launcher: new FlakyS12Fake() });
  await runner.runAll(state);
  assert.equal(state.overall, "passed", state.stages.S12.error ?? "");
  assert.equal(state.stages.S12.status, "passed");
  assert.equal(s12calls, 2, "S12 reviewer retried after the malformed review");
});

test("H1d a model that writes no outputs is graded 2, skipped, and the next candidate runs the stage", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "no-output-pipeline");
  write(join(graphDir, "stages.yaml"), `
stages:
  - id: A1
    kind: agent
    agent: scene-director
    config_key: scene-director
    inputs: []
    outputs: ["script.json"]
    gates: []
`);
  const launcher = new ScriptedLauncher((req) => req.model === "writer-model" ? "none" : {});
  const grader = new RecordingGrader();
  const { runner, state, contentRoot } = runnerWithAgents(AGENTS_YAML, { launcher, grader, pipelineDir: graphDir });
  await runner.runAll(state);

  assert.equal(state.overall, "passed", state.stages.A1.error ?? "");
  const models = launcher.seen.filter((r) => r.stageId === "A1").map((r) => r.model);
  assert.equal(models[0], "writer-model", "first candidate ran first");
  assert.ok(models.length >= 2, "the stage retried after no outputs");
  assert.ok(!models.slice(1).includes("writer-model"), "the no-output model is never offered again in this run");
  assert.equal(state.stages.A1.status, "passed");
  const low = grader.grades.find((g) => g.note === "no outputs");
  assert.ok(low, "no-output model received a low grade");
  assert.equal(low?.score, 2);
  const runs = readFileSync(join(contentRoot, "ledger", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(runs.some((r) => r.model === "writer-model" && r.note === "no outputs" && r.verdict === "error"),
    "scorecard counts the no-output failure");
  const entry = state.ledger.find((e) => e.stage === "A1");
  assert.ok(entry?.recoveries?.some((r) => r.reason.includes("no outputs")), "recovery logged with the model");
  assert.equal(state.stages.A1.round, 2);
});

test("H1f a provider error mid-stage relaunches the same round on the next model, ungraded, with partial outputs handed over", async () => {
  const { root } = tempProject();
  const graphDir = join(root, "provider-error-pipeline");
  write(join(graphDir, "stages.yaml"), `
stages:
  - id: A1
    kind: agent
    agent: scene-director
    config_key: scene-director
    inputs: []
    outputs: ["story.md", "reviews/scene-director.json"]
    gates: []
`);
  // Fake router CLI recording every invocation, so the health-down is observable.
  const routerDir = mkdtempSync(join(tmpdir(), "reel-it-router-health-"));
  const routerCli = join(routerDir, "router.mjs");
  const routerArgvFile = join(routerDir, "router-argv.jsonl");
  write(routerCli, [
    `import { appendFileSync } from "node:fs";`,
    `appendFileSync(${JSON.stringify(routerArgvFile)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
  ].join("\n"));
  const launcher = new RecordingFake(
    ({ model }) => model === "writer-model"
      ? { providerError: "Free usage limit reached for this model; quota resets in 2 hours", story: "# partial story\n" }
      : {},
  );
  const grader = new RecordingGrader();
  const { runner, state, contentRoot } = runnerWithAgents(AGENTS_YAML, {
    launcher, grader, pipelineDir: graphDir, config: { routerCli },
  });
  await runner.runAll(state);

  assert.equal(state.overall, "passed", state.stages.A1.error ?? "");
  assert.equal(state.stages.A1.status, "passed");
  assert.equal(state.stages.A1.round, 1, "a provider error must not burn a round");
  assert.notEqual(state.stages.A1.model, "writer-model", "the next candidate finished the stage");
  const models = launcher.seen.filter((r) => r.stageId === "A1").map((r) => r.model);
  assert.equal(models[0], "writer-model", "the provider-limited model ran first");
  assert.ok(models.length >= 2 && !models.slice(1).includes("writer-model"), "relaunched on the next model only");
  // Not graded on quality: no grade at all for the dead model, and no fake "no outputs" grade.
  assert.ok(!grader.grades.some((g) => g.model === "writer-model"), "provider-limited model is never quality-graded");
  // The scorecard records a provider error (not a no-output quality failure).
  const runs = readFileSync(join(contentRoot, "ledger", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(runs.some((r) => r.model === "writer-model" && r.stage === "A1" && r.verdict === "error" && r.error_kind === "rate-limit"),
    "scorecard records the provider error kind");
  assert.ok(!runs.some((r) => r.model === "writer-model" && r.note === "no outputs"), "no bogus no-output record");
  const entry = [...state.ledger].reverse().find((e) => e.stage === "A1");
  assert.ok(entry?.recoveries?.some((r) => r.reason.includes("provider error") && r.model === "writer-model"),
    "recovery logged with the dead model");
  // The relaunch prompt hands over the partial output the dead model wrote.
  const prompt = readFileSync(join(contentRoot, "reels", "test-reel", "prompts", "A1-scene-director-r1.md"), "utf8");
  assert.match(prompt, /ALREADY EXIST/);
  assert.match(prompt, /story\.md/);
  assert.match(prompt, /Still missing/);
  // Router was told to mark the model down, longer because a reset was named.
  const routerCalls = readFileSync(routerArgvFile, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const health = routerCalls.find((a) => a[0] === "health" && a[1] === "down");
  assert.ok(health, `health down recorded: ${JSON.stringify(routerCalls)}`);
  assert.equal(health[2], "writer-model");
  assert.equal(health[health.indexOf("--minutes") + 1], "120", "2-hour reset -> 120 minutes down");
});

test("H1g provider-error detection covers the reported wordings, and paseo inspect status surfaces a mid-run death", async () => {
  for (const text of [
    "Free usage limit reached",
    "Rate limit exceeded",
    "HTTP 429 Too Many Requests",
    "Error: Model unavailable",
    "router policy class premium queue max_wait_ms limit reached",
    "Service temporarily overloaded",
    "Every provider serving this model trains on request data",
  ]) assert.ok(isProviderError(text), `detected: ${text}`);
  assert.ok(!isProviderError("review verdict PASS with a note about limits"), "ordinary stage text is not a provider error");
  assert.equal(providerDownMinutes("rate limit exceeded"), 60);
  assert.ok(providerDownMinutes("quota resets at 2999-01-01T00:00:00Z") > 60, "a named reset extends the mark-down");
  assert.equal(providerDownMinutes("HTTP 429, retry after 3 hours"), 180);

  const payload = JSON.stringify({ status: "error", error: "HTTP 429: Model unavailable", tokens: { input: 1 } });
  assert.match(providerErrorFromStatus(payload), /429/);
  assert.equal(agentStatusFailed(payload), true);
  assert.equal(providerErrorFromStatus(JSON.stringify({ status: "idle", tokens: { input: 1 } })), "");

  // Fake paseo binary: run/wait succeed, but inspect reports the agent died on a provider error.
  const dir = mkdtempSync(join(tmpdir(), "reel-it-paseo-provider-error-"));
  const bin = join(dir, "fake-paseo.mjs");
  write(bin, [
    "#!/usr/bin/env node",
    "const args = process.argv.slice(2);",
    'if (args[0] === "run") process.stdout.write(JSON.stringify({ id: "agent-1" }));',
    'else if (args[0] === "wait") process.stdout.write("ok");',
    `else if (args[0] === "inspect") process.stdout.write(${JSON.stringify(payload)});`,
  ].join("\n"));
  chmodSync(bin, 0o755);
  const launcher = new PaseoLauncher(bin);
  await assert.rejects(
    launcher.launch({
      stageId: "A1", agent: "scene-director", round: 1, model: "writer-model",
      name: "t", promptText: "PROMPT", promptPath: join(dir, "prompt.md"),
      reelDir: dir, cwd: dir, outputs: [],
    }),
    (e: unknown) => e instanceof RateLimitError && e.model === "writer-model" && /429/.test(e.message),
    "a provider error in the agent status is a RateLimitError, not a silent success",
  );
});

test("H1e retry resets failed stages (or --from onward) and keeps passed work; run hints at it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reel-it-retry-"));
  const { root, contentRoot, concept } = tempProject();
  const graphDir = join(root, "retry-pipeline");
  write(join(graphDir, "stages.yaml"), `
stages:
  - id: A1
    kind: agent
    agent: script-writer
    config_key: script-writer
    inputs: []
    outputs: ["script.md", "reviews/script-writer.json"]
    gates: []
  - id: A2
    kind: gate
    inputs: ["script.md"]
    outputs: ["reviews/A2.json"]
    gates: ['test -f {reelDir}/never-written.txt']
`);
  const agentScript = join(dir, "agent.mjs");
  write(agentScript, [
    'import { mkdirSync, readFileSync, writeFileSync } from "node:fs";',
    'import { basename, dirname } from "node:path";',
    "const text = readFileSync(process.argv[2], 'utf8');",
    'const section = text.split("## Outputs to write")[1].split("## Runner constraints")[0];',
    'const outs = section.split("\\n").map((l) => l.trim()).filter((l) => l.startsWith("- /"));',
    "for (const line of outs) {",
    '  const out = line.slice(2).trim();',
    "  mkdirSync(dirname(out), { recursive: true });",
    '  const base = basename(out);',
    '  if (base === "script.md") writeFileSync(out, "# reel script\\nasker: hello\\n");',
    '  else writeFileSync(out, JSON.stringify({ stage: "A1", verdict: "PASS", scores: {}, line_fixes: [], defects: [] }));',
    "}",
  ].join("\n"));
  const cli = (args: string[]) => execFileP(process.execPath,
    ["--experimental-strip-types", cliPath, ...args], { cwd: root }).then(
    (r) => ({ code: 0, stdout: r.stdout, stderr: r.stderr }),
    (e: { code?: number; stdout?: string; stderr?: string }) => ({ code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }),
  );
  write(join(root, "reel-it.config.json"), JSON.stringify({
    launcher: "command", command: [process.execPath, agentScript, "{prompt_file}"],
  }));
  const common = ["--project-root", root, "--plugin-root", root, "--content-root", contentRoot,
    "--pipeline-dir", graphDir];

  await cli(["new", "script-writer", "retry-reel", "--concept", concept, ...common]);
  const ran = await cli(["run", "retry-reel", ...common]);
  assert.equal(ran.code, 1, "a failed stage exits 1");
  assert.match(ran.stderr, /retry retry-reel/, "run prints the retry hint");
  let saved = JSON.parse(readFileSync(join(contentRoot, "reels", "retry-reel", "pipeline.json"), "utf8"));
  assert.equal(saved.stages.A1.status, "passed");
  assert.equal(saved.stages.A2.status, "failed");
  assert.equal(saved.overall, "failed");

  const retried = await cli(["retry", "retry-reel", ...common]);
  assert.equal(retried.code, 0);
  saved = JSON.parse(readFileSync(join(contentRoot, "reels", "retry-reel", "pipeline.json"), "utf8"));
  assert.equal(saved.stages.A1.status, "passed", "passed work kept");
  assert.equal(saved.stages.A2.status, "pending");
  assert.equal(saved.overall, "running");

  const from = await cli(["retry", "retry-reel", "--from", "A1", ...common]);
  assert.equal(from.code, 0);
  saved = JSON.parse(readFileSync(join(contentRoot, "reels", "retry-reel", "pipeline.json"), "utf8"));
  assert.equal(saved.stages.A1.status, "pending", "--from resets the named stage too");
  assert.equal(saved.stages.A2.status, "pending");
  assert.equal(saved.overall, "running");
});

test("H1f a reel dropped after max review rounds writes dropped-reason.md and a scorecard note", async () => {
  const { runner, state, contentRoot } = makeRunner(({ stageId }) =>
    stageId === "S5" ? { verdict: "REVISE", lineFixes: [{ line_ref: "Story line 1", current: "a", replacement: "b", reason: "clarity" }] } : {});
  await runner.runAll(state);
  assert.equal(state.overall, "dropped");
  assert.equal(state.stages.S5.status, "dropped");
  const file = join(contentRoot, "reels", "test-reel", "dropped-reason.md");
  assert.ok(existsSync(file), "dropped-reason.md written next to the reel");
  const text = readFileSync(file, "utf8");
  assert.match(text, /S5/);
  assert.match(text, /REVISE after 3 rounds/);
  assert.match(text, /Story line 1/, "last blocking line fixes listed");
  assert.equal(state.droppedReason?.includes("S5"), true, "state carries the dropped reason");
  const runs = readFileSync(join(contentRoot, "ledger", "runs.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(runs.some((r) => r.stage === "S5" && String(r.note).startsWith("dropped after")), "scorecard note for the drop");

  // A dropped reel resumes only when asked. `--from` resets the named stage
  // and everything after it; upstream stages (even dropped ones) are never
  // touched, so redoing the dropped panel starts at the panel explicitly.
  assert.throws(() => runner.retry("test-reel"), /dropped/);
  const retried = runner.retry("test-reel", { from: "S5" });
  assert.ok(retried.reset.includes("S5"), "the named dropped stage is redone");
  assert.ok(!retried.reset.includes("S4"), "--from never resets upstream stages");
  const resumed = runner.load("test-reel");
  assert.equal(resumed.stages.S4.status, "dropped", "upstream dropped stage is left alone");
  assert.equal(resumed.stages.S5.status, "pending");
  assert.equal(resumed.overall, "running");
  assert.equal(resumed.droppedReason, null);
});


// ---------- tool-stage fingerprint reuse ----------

/** Non-fake launcher with no canned outputs: tool stages run their real (cheap) shell commands. */
class ToolTestLauncher implements Launcher {
  readonly kind = "tool-test";
  launches: string[] = [];
  async launch(req: LaunchRequest): Promise<LaunchResult> {
    this.launches.push(req.stageId);
    throw new Error(`unexpected agent launch for ${req.stageId}`);
  }
}

const TOOL_WORKER = `#!/bin/sh
set -e
counter="$1"; reel="$2"; shift 2
printf 'run\\n' >> "$counter"
while [ "$#" -ge 2 ]; do
  src="$1"; dst="$2"; shift 2
  mkdir -p "$reel/$(dirname "$dst")"
  cp "$reel/$src" "$reel/$dst"
done
`;

interface ToolStageSpec {
  id: string;
  /** [declared input, declared output] pairs copied by the test worker. */
  pairs: [string, string][];
  configKey?: string;
  ttsRequests?: number;
  /** Make the stage's command fail instead of writing its outputs. */
  fail?: boolean;
}

/** Build a tool-only stages.yaml whose commands append to a per-stage counter and copy inputs. */
function toolGraph(root: string, specs: ToolStageSpec[]): string {
  const worker = join(root, "tool-worker.sh");
  write(worker, TOOL_WORKER);
  const lines = ["vars:", `  worker: ${JSON.stringify(worker)}`, "stages:"];
  for (const spec of specs) {
    const counter = counterOf(root, spec.id);
    const inputs = [...new Set(spec.pairs.map((p) => p[0]))];
    const outputs = [...new Set(spec.pairs.map((p) => p[1]))];
    const args = spec.pairs.map(([src, dst]) => `"${src}" "${dst}"`).join(" ");
    const command = spec.fail ? "exit 1" : `sh "${worker}" "${counter}" "{reelDir}" ${args}`;
    lines.push(
      `  - id: ${spec.id}`,
      "    kind: tool",
      `    config_key: ${spec.configKey ?? "renderer"}`,
      `    tool: ${spec.id.toLowerCase()}`,
      ...(spec.ttsRequests ? [`    tts_requests: ${spec.ttsRequests}`] : []),
      `    inputs: [${inputs.map((p) => JSON.stringify(p)).join(", ")}]`,
      `    outputs: [${outputs.map((p) => JSON.stringify(p)).join(", ")}]`,
      "    commands:",
      `      - ${JSON.stringify(command)}`,
      "",
    );
  }
  return lines.join("\n");
}

function counterOf(root: string, stageId: string): string {
  return join(root, `counter-${stageId}.txt`);
}

function runCount(counterPath: string): number {
  try {
    return readFileSync(counterPath, "utf8").split("\n").filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

function scorecardRuns(contentRoot: string): number {
  try {
    return readFileSync(join(contentRoot, "ledger", "runs.jsonl"), "utf8").trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function setMtime(path: string, iso: string): void {
  const d = new Date(iso);
  utimesSync(path, d, d);
}

/** Runner over a temp project with the given tool-only stages.yaml. */
function toolSetup(build: (root: string) => string, opts: { config?: Record<string, unknown> } = {}) {
  const { root, contentRoot, concept } = tempProject();
  const graphDir = join(root, "tool-pipeline");
  write(join(graphDir, "stages.yaml"), build(root));
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot, pipelineDir: graphDir });
  const launcher = new ToolTestLauncher();
  const runner = new PipelineRunner({
    roots,
    pipelineDir: graphDir,
    config: { launcher: "fake", routerCli: "", ttsDailyLimit: 10, ...(opts.config ?? {}) },
    launcher,
    resolver: new ConfigOnlyResolver(),
    grader: new NullGrader(),
  });
  const state = runner.newReel("testpack", "test-reel", concept);
  const reelDir = join(contentRoot, "reels", "test-reel");
  return { runner, state, launcher, root, contentRoot, concept, reelDir, graphDir };
}

const TWO_TOOL_STAGES: ToolStageSpec[] = [
  { id: "T1", pairs: [["in.txt", "out.txt"]] },
  { id: "T2", pairs: [["out.txt", "final.txt"]] },
];

test("tool reuse: a passed tool stage is reused without re-executing and logs verdict REUSED", async () => {
  const { runner, state, root, reelDir, contentRoot } = toolSetup((r) => toolGraph(r, TWO_TOOL_STAGES));
  write(join(reelDir, "in.txt"), "one\n");
  await runner.runNext(state); // T1 passes, T2 stays pending, overall running
  assert.equal(state.stages.T1.status, "passed");
  assert.equal(runCount(counterOf(root, "T1")), 1);
  const runsBefore = scorecardRuns(contentRoot);

  runner.retry("test-reel", { from: "T1" });
  const resumed = runner.load("test-reel");
  await runner.runNext(resumed);

  assert.equal(runCount(counterOf(root, "T1")), 1, "the command was not executed again");
  assert.equal(resumed.stages.T1.status, "passed");
  assert.equal(resumed.stages.T1.verdict, "REUSED");
  assert.equal(resumed.stages.T1.reused, true);
  const entry = resumed.ledger.filter((e) => e.stage === "T1").at(-1);
  assert.equal(entry?.reused, true, "the pipeline ledger records the reuse");
  assert.equal(entry?.ttsRequests, 0);
  assert.equal(scorecardRuns(contentRoot), runsBefore, "a reuse appends no scorecard attempt");
  assert.match(formatLedger(resumed), /reuse/i, "the ledger output shows the reuse");
});

test("tool reuse: changed input content forces a re-run", async () => {
  const { runner, state, root, reelDir } = toolSetup((r) => toolGraph(r, TWO_TOOL_STAGES));
  write(join(reelDir, "in.txt"), "one\n");
  await runner.runNext(state);
  assert.equal(runCount(counterOf(root, "T1")), 1);
  assert.equal(readFileSync(join(reelDir, "out.txt"), "utf8"), "one\n");

  write(join(reelDir, "in.txt"), "two\n");
  runner.retry("test-reel", { from: "T1" });
  const resumed = runner.load("test-reel");
  await runner.runNext(resumed);

  assert.equal(runCount(counterOf(root, "T1")), 2, "a changed input re-runs the command");
  assert.equal(resumed.stages.T1.verdict, "PASS");
  assert.equal(readFileSync(join(reelDir, "out.txt"), "utf8"), "two\n");
});

test("tool reuse: a missing declared output forces a re-run even with a matching fingerprint", async () => {
  const { runner, state, root, reelDir } = toolSetup((r) => toolGraph(r, TWO_TOOL_STAGES));
  write(join(reelDir, "in.txt"), "one\n");
  await runner.runNext(state);
  assert.equal(runCount(counterOf(root, "T1")), 1);
  assert.ok(existsSync(join(reelDir, ".fingerprints", "T1.json")), "sidecar recorded on the first pass");

  rmSync(join(reelDir, "out.txt"));
  runner.retry("test-reel", { from: "T1" });
  const resumed = runner.load("test-reel");
  await runner.runNext(resumed);

  assert.equal(runCount(counterOf(root, "T1")), 2, "missing output defeats the fingerprint");
  assert.equal(resumed.stages.T1.status, "passed");
  assert.equal(resumed.stages.T1.verdict, "PASS");
});

test("tool reuse: --force-tools executes the command despite a matching fingerprint", async () => {
  const { runner, state, root, reelDir } = toolSetup((r) => toolGraph(r, TWO_TOOL_STAGES));
  write(join(reelDir, "in.txt"), "one\n");
  await runner.runNext(state);
  assert.equal(runCount(counterOf(root, "T1")), 1);

  runner.retry("test-reel", { from: "T1" });
  const resumed = runner.load("test-reel");
  await runner.runNext(resumed, { forceTools: true });

  assert.equal(runCount(counterOf(root, "T1")), 2, "--force-tools always runs the stage");
  assert.equal(resumed.stages.T1.verdict, "PASS");
  assert.ok(existsSync(join(reelDir, ".fingerprints", "T1.json")), "the fingerprint is refreshed");
});

test("tool reuse (legacy): newer outputs are reused without a sidecar, and the fingerprint is backfilled", async () => {
  const { runner, state, root, reelDir, concept } = toolSetup((r) => toolGraph(r, TWO_TOOL_STAGES));
  write(join(reelDir, "in.txt"), "legacy\n");
  write(join(reelDir, "out.txt"), "legacy-output\n");
  setMtime(join(reelDir, "in.txt"), "2024-01-01T00:00:00Z");
  setMtime(join(reelDir, "out.txt"), "2024-01-02T00:00:00Z");

  await runner.runNext(state);
  assert.equal(runCount(counterOf(root, "T1")), 0, "legacy mtime match reuses without executing");
  assert.equal(state.stages.T1.verdict, "REUSED");
  const sidecar = JSON.parse(readFileSync(join(reelDir, ".fingerprints", "T1.json"), "utf8")) as {
    stage: string; fingerprint: string; inputs: { path: string; sha256: string }[];
  };
  assert.equal(sidecar.stage, "T1");
  assert.match(sidecar.fingerprint, /^[0-9a-f]{64}$/, "the fingerprint was backfilled");
  assert.deepEqual(sidecar.inputs.map((i) => i.path), ["in.txt"]);

  // Output older than its input: nothing may be reused, the command runs.
  const oldState = runner.newReel("testpack", "legacy-old", concept);
  const oldDir = join(runner.roots.contentRoot, "reels", "legacy-old");
  write(join(oldDir, "in.txt"), "legacy\n");
  write(join(oldDir, "out.txt"), "stale\n");
  setMtime(join(oldDir, "in.txt"), "2024-02-02T00:00:00Z");
  setMtime(join(oldDir, "out.txt"), "2024-02-01T00:00:00Z");
  await runner.runNext(oldState);
  assert.equal(runCount(counterOf(root, "T1")), 1, "a stale output forces a real run");
  assert.notEqual(oldState.stages.T1.verdict, "REUSED");

  // A corrupt sidecar is ignored safely: the legacy rule still applies, then it is rewritten.
  const corruptState = runner.newReel("testpack", "legacy-corrupt", concept);
  const corruptDir = join(runner.roots.contentRoot, "reels", "legacy-corrupt");
  write(join(corruptDir, "in.txt"), "legacy\n");
  write(join(corruptDir, "out.txt"), "legacy-output\n");
  setMtime(join(corruptDir, "in.txt"), "2024-03-01T00:00:00Z");
  setMtime(join(corruptDir, "out.txt"), "2024-03-02T00:00:00Z");
  write(join(corruptDir, ".fingerprints", "T1.json"), "{not json");
  await runner.runNext(corruptState);
  assert.equal(runCount(counterOf(root, "T1")), 1, "corrupt sidecar falls back to mtimes, no command");
  assert.equal(corruptState.stages.T1.verdict, "REUSED");
  const rewritten = JSON.parse(readFileSync(join(corruptDir, ".fingerprints", "T1.json"), "utf8")) as { fingerprint: string };
  assert.match(rewritten.fingerprint, /^[0-9a-f]{64}$/);
});

test("tool reuse (S9-shaped): preserved TTS outputs survive a downstream retry and never hit the quota gate", async () => {
  const { runner, state, root, reelDir, contentRoot } = toolSetup(
    (r) => toolGraph(r, [
      {
        id: "S9", configKey: "voice-producer", ttsRequests: 1,
        pairs: [["script.json", "voice/dialogue.wav"], ["script.json", "voice/timing.json"]],
      },
      {
        id: "S10", configKey: "sound-designer",
        pairs: [["voice/dialogue.wav", "voice/narration-mix.wav"], ["voice/timing.json", "sound-plan.json"]],
      },
      { id: "S11", configKey: "renderer", fail: true, pairs: [["voice/narration-mix.wav", "reel.mp4"]] },
    ]),
    { config: { ttsDailyLimit: 1 } },
  );
  write(join(reelDir, "script.json"), JSON.stringify({ scenes: [{ id: "s1", text: "hello" }] }));

  await runner.runAll(state);
  assert.equal(state.stages.S9.status, "passed");
  assert.equal(state.stages.S11.status, "failed");
  assert.equal(state.overall, "failed");
  assert.equal(runCount(counterOf(root, "S9")), 1);
  assert.equal(loadQuota(contentRoot, 1).used, 1, "the single voice request was spent");

  // A downstream retry leaves S9 passed: no new attempt, no new spend.
  const downstream = runner.retry("test-reel", { from: "S10" });
  assert.deepEqual(downstream.reset, ["S10", "S11"]);
  const afterDownstream = runner.load("test-reel");
  await runner.runAll(afterDownstream);
  assert.equal(afterDownstream.stages.S9.status, "passed", "S9 stays passed across a downstream retry");
  assert.equal(runCount(counterOf(root, "S9")), 1, "S9 was not re-executed");

  // Even when S9 itself is reset, matching outputs are reused before the quota gate.
  runner.retry("test-reel", { from: "S9" });
  const afterReset = runner.load("test-reel");
  await runner.runAll(afterReset);
  assert.equal(runCount(counterOf(root, "S9")), 1, "a reset S9 is reused, not re-synthesised");
  assert.equal(afterReset.stages.S9.status, "passed");
  assert.equal(afterReset.stages.S9.verdict, "REUSED");
  const s9entries = afterReset.ledger.filter((e) => e.stage === "S9");
  const reuseEntry = s9entries.at(-1);
  assert.equal(reuseEntry?.reused, true);
  assert.equal(reuseEntry?.ttsRequests, 0);
  assert.equal(loadQuota(contentRoot, 1).used, 1, "reuse spends no quota and does not hit the gate");
});

test("retry --from resets only that stage and downstream; upstream failed/dropped stages are untouched", async () => {
  const { runner, state, root, contentRoot } = toolSetup((r) => toolGraph(r, [
    { id: "T1", pairs: [["in.txt", "out.txt"]] },
    { id: "T2", pairs: [["out.txt", "mid.txt"]] },
    { id: "T3", pairs: [["mid.txt", "final.txt"]] },
  ]));
  write(join(join(contentRoot, "reels", "test-reel"), "in.txt"), "one\n");
  await runner.runAll(state);
  assert.equal(state.overall, "passed");

  // Upstream failed: --from T2 must not restart T1.
  const failed = runner.load("test-reel");
  failed.stages.T1.status = "failed";
  failed.stages.T1.error = "boom";
  failed.stages.T2.status = "passed";
  failed.stages.T3.status = "passed";
  failed.overall = "failed";
  saveState(contentRoot, failed);
  const first = runner.retry("test-reel", { from: "T2" });
  assert.deepEqual(first.reset, ["T2", "T3"]);
  const afterFirst = runner.load("test-reel");
  assert.equal(afterFirst.stages.T1.status, "failed", "upstream failed stage is untouched");
  assert.equal(afterFirst.stages.T1.error, "boom");
  assert.equal(afterFirst.stages.T2.status, "pending");
  assert.equal(afterFirst.stages.T3.status, "pending");
  assert.equal(afterFirst.overall, "running");

  // Upstream dropped: same rule.
  afterFirst.stages.T1.status = "dropped";
  afterFirst.stages.T2.status = "passed";
  afterFirst.stages.T3.status = "passed";
  afterFirst.overall = "dropped";
  saveState(contentRoot, afterFirst);
  const second = runner.retry("test-reel", { from: "T2" });
  assert.deepEqual(second.reset, ["T2", "T3"]);
  assert.equal(runner.load("test-reel").stages.T1.status, "dropped", "upstream dropped stage is untouched");

  // Unknown --from is a usage error with no state change.
  const before = readFileSync(pipelinePathOf(contentRoot, "test-reel"), "utf8");
  assert.throws(() => runner.retry("test-reel", { from: "nope" }), /unknown stage/);
  assert.equal(readFileSync(pipelinePathOf(contentRoot, "test-reel"), "utf8"), before, "no state change");
});

test("retry without --from works when overall is running with a failed stage, and a no-op changes nothing", async () => {
  const { runner, state, contentRoot } = toolSetup((r) => toolGraph(r, TWO_TOOL_STAGES));
  write(join(join(contentRoot, "reels", "test-reel"), "in.txt"), "one\n");
  await runner.runNext(state);
  assert.equal(state.stages.T1.status, "passed");

  const stuck = runner.load("test-reel");
  stuck.stages.T2.status = "failed";
  stuck.stages.T2.error = "downstream failed";
  stuck.overall = "running";
  saveState(contentRoot, stuck);

  const retried = runner.retry("test-reel");
  assert.deepEqual(retried.reset, ["T2"]);
  const after = runner.load("test-reel");
  assert.equal(after.stages.T2.status, "pending");
  assert.equal(after.stages.T1.status, "passed", "passed work is kept");
  assert.equal(after.overall, "running");

  const before = readFileSync(pipelinePathOf(contentRoot, "test-reel"), "utf8");
  const noop = runner.retry("test-reel");
  assert.deepEqual(noop.reset, []);
  assert.match(noop.message, /nothing changed/i);
  assert.equal(readFileSync(pipelinePathOf(contentRoot, "test-reel"), "utf8"), before, "a no-op retry does not rewrite state");
});

test("tool reuse: a missing declared input prevents reuse (the command runs and fails loudly)", async () => {
  const { runner, state, root, reelDir } = toolSetup((r) => toolGraph(r, TWO_TOOL_STAGES));
  write(join(reelDir, "in.txt"), "one\n");
  await runner.runNext(state);
  assert.equal(runCount(counterOf(root, "T1")), 1);

  rmSync(join(reelDir, "in.txt"));
  runner.retry("test-reel", { from: "T1" });
  const resumed = runner.load("test-reel");
  await runner.runNext(resumed);

  assert.equal(runCount(counterOf(root, "T1")), 2, "no reuse without every declared input");
  assert.equal(resumed.stages.T1.status, "failed");
  assert.notEqual(resumed.stages.T1.verdict, "REUSED");
});
