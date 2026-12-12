// Stage personas: the bundled graph carries a human role for every stage, the
// loader keeps the extra fields, and the CLI status output uses them.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { loadStageGraph, stageLabel } from "../stages.ts";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const pipelineDir = join(here, "..");
const repoRoot = join(pipelineDir, "..", "..");
const fixture = join(repoRoot, "portal", "tests", "fixture");

test("every bundled stage defines persona, icon, summary and checks", () => {
  const graph = loadStageGraph(pipelineDir);
  const ids = graph.stages.map((stage) => stage.id);
  assert.deepEqual(ids, [
    "S4a", "S4b", "S4", "S5", "S6", "S6g", "S7",
    "S8", "S9", "S9g", "S10", "S11", "S12", "S12a", "S12c",
  ]);
  assert.deepEqual(graph.disabledOptional.map((stage) => stage.id), ["S2b"]);
  for (const stage of [...graph.stages, ...graph.disabledOptional]) {
    assert.ok(stage.persona?.trim(), `${stage.id} has a persona`);
    assert.ok(stage.icon?.trim(), `${stage.id} has an icon`);
    assert.ok(stage.summary?.trim(), `${stage.id} has a summary`);
    assert.ok(stage.checks?.length, `${stage.id} has checks`);
    for (const check of stage.checks) assert.ok(check.trim(), `${stage.id} check is not empty`);
  }
});

test("the review panel names its members and lists one check each", () => {
  const graph = loadStageGraph(pipelineDir);
  const panel = graph.stages.find((stage) => stage.id === "S5");
  assert.ok(panel);
  for (const name of ["First-time Listener", "Fact Checker", "Engagement Editor", "Continuity Editor"]) {
    assert.match(panel.persona ?? "", new RegExp(name));
  }
  assert.equal(panel.kind, "panel");
  assert.equal(panel.checks?.length, 4);
});

test("single-checker stages carry one check description", () => {
  const graph = loadStageGraph(pipelineDir);
  for (const id of ["S6g", "S9", "S9g", "S10", "S11"]) {
    const stage = graph.stages.find((entry) => entry.id === id);
    assert.ok(stage, id);
    assert.equal(stage.checks?.length, 1, `${id} has exactly one checker description`);
  }
});

test("stageLabel prefers the persona and falls back to the stage id", () => {
  assert.equal(stageLabel({ id: "S4", persona: "Script Writer", icon: "📝" }), "📝 Script Writer");
  assert.equal(stageLabel({ id: "S4", persona: "Script Writer" }), "Script Writer");
  assert.equal(stageLabel({ id: "S99" }), "S99");
  assert.equal(stageLabel(undefined), "");
});

test("pipeline status prints the persona next to the stage id", async () => {
  const cli = join(repoRoot, "engine", "pipeline", "cli.ts");
  const { stdout } = await run(process.execPath, [
    "--experimental-strip-types", cli, "status", "demo-running",
    "--content-root", join(fixture, "content"),
    "--project-root", fixture,
    "--plugin-root", repoRoot,
  ]);
  assert.match(stdout, /S4\s+📝 Script Writer/);
  assert.match(stdout, /S6\s+🎬 Scene Director/);
  assert.match(stdout, /S9\s+🗣️ Voice Actor/);
});
