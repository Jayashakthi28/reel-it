// Daily showrunner: selected ideas become reels through the normal pipeline,
// early research stages receive the idea context, and voice/publish budgets are
// respected. FakeLauncher only; no network, no publishing.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { normalizeEngineConfig } from "../config.ts";
import { FakeLauncher } from "../launcher.ts";
import { ConfigOnlyResolver } from "../models.ts";
import { resolveRoots } from "../paths.ts";
import { readPlanItems } from "../plan-store.ts";
import { todayStr } from "../quota.ts";
import { runDaily } from "../daily.ts";
import { runScout } from "../scout.ts";

const AGENTS_YAML = `
defaults:
  reviewer_must_differ_from_generator: true
stages:
  scout:
    stage: S1
    router_role: research
    primary: scout-model
    reviewer: []
    avoid: []
  fact-checker:
    stage: S2
    router_role: research
    primary: fact-model
    reviewer: []
    avoid: []
  trend-scout:
    stage: scout
    router_role: research
    primary: scout-model
    reviewer: []
    avoid: []
`;

const TWO_STAGE_GRAPH = `
stages:
  - id: S1
    kind: agent
    persona: Scout
    icon: "🔭"
    summary: "Find the facts."
    checks: ["tries"]
    agent: scout
    config_key: scout
    inputs: ["{concept}"]
    outputs: ["nuggets.md"]
    gates: []
  - id: S2
    kind: agent
    persona: Fact Checker
    icon: "✅"
    summary: "Check the facts."
    checks: ["checks"]
    agent: fact-checker
    config_key: fact-checker
    inputs: ["nuggets.md"]
    outputs: ["fact-check.md"]
    gates: []
`;

const TTS_ONLY_GRAPH = `
stages:
  - id: S9
    kind: tool
    persona: Voice Actor
    icon: "🗣️"
    summary: "Record the voice."
    checks: ["records"]
    config_key: voice-producer
    tool: tts
    tts_requests: 2
    inputs: ["idea.md"]
    outputs: ["voice/dialogue.wav"]
    gates: []
`;

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function tempDailyProject(opts: { graph?: string; plan?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), "reel-it-daily-"));
  const contentRoot = join(root, "content");
  write(join(root, "config", "agents.yaml"), AGENTS_YAML);
  write(join(root, "config", "reel-it", "stages.yaml"), opts.graph ?? TWO_STAGE_GRAPH);
  for (const agent of ["scout", "fact-checker", "trend-scout"]) {
    write(join(root, "skills", agent, "SKILL.md"),
      `---\nname: ${agent}\ndescription: test agent\n---\n\n# ${agent}\n\nWrite the outputs.\n`);
  }
  write(join(root, "packs", "testpack", "pack.yaml"), "name: testpack\n");
  write(join(root, "packs", "testpack", "domain.yaml"), [
    "topic_areas:",
    "  - id: test-category",
    "    name: Test category",
    "source_whitelist:",
    "  tiers:",
    "    - id: tier-1",
    "      hosts: [one.example.org]",
    "  news_sources:",
    "    - name: Reference one",
    "      url: https://one.example.org/recent",
    "      tier: tier-1",
    "",
  ].join("\n"));
  const plan = opts.plan ?? [
    "items:",
    "  - id: idea-one",
    "    title: A selected idea",
    "    hook: The obvious step is not the one that works.",
    "    brief: A short test shows the real cause.",
    "    category: test-category",
    "    score: 8.4",
    "    why_now: A dated public change makes this timely.",
    "    selected: true",
    "    target_date: 2026-12-12",
    "    status: idea",
    "    managed: true",
    "    sources:",
    "      - name: Reference one",
    "        url: https://one.example.org/a",
    "        tier: tier-1",
    "      - name: Reference two",
    "        url: https://two.example.org/b",
    "        tier: tier-2",
    "",
  ].join("\n");
  write(join(contentRoot, "plan", "ideas", "scout-2026-12-12.yaml"), plan);
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot });
  return { root, contentRoot, roots };
}

test("daily creates a reel through the pipeline and leaves it ready to publish", async () => {
  const { roots, contentRoot } = tempDailyProject();
  const config = normalizeEngineConfig({ launcher: "fake", ttsDailyLimit: 10 });
  const result = await runDaily(
    { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), now: new Date("2026-12-12T12:00:00") },
    { pack: "testpack", quiet: true },
  );
  assert.equal(result.ok, true);
  assert.equal(result.reels.length, 1);
  assert.equal(result.reels[0].status, "passed");
  const reelId = result.reels[0].reel_id;
  assert.ok(reelId);
  const reelDir = join(contentRoot, "reels", reelId);
  assert.ok(existsSync(join(reelDir, "pipeline.json")));
  assert.ok(existsSync(join(reelDir, "idea.md")));
  // Early research stages see the selected idea's why-now and sources.
  const s1Prompt = readFileSync(join(reelDir, "prompts", "S1-scout-r1.md"), "utf8");
  assert.match(s1Prompt, /Selected idea \(research context; expand and refine/);
  assert.match(s1Prompt, /A dated public change makes this timely/);
  assert.match(s1Prompt, /https:\/\/one\.example\.org\/a/);
  assert.match(s1Prompt, /Plan item: idea-one/);

  const item = readPlanItems(contentRoot).items.find((entry) => entry.item.id === "idea-one")?.item;
  assert.equal(item?.status, "ready");
  assert.equal(item?.reel_id, reelId);
  assert.match(item?.refinement ?? "", /expanded|no refinement/i);

  const summaryPath = join(contentRoot, "plan", "daily", "2026-12-12.md");
  assert.ok(existsSync(summaryPath));
  const summary = readFileSync(summaryPath, "utf8");
  assert.match(summary, /A selected idea/);
  assert.match(summary, /Status: passed/);
  assert.match(summary, /Models: S1=scout-model, S2=fact-model/);
  assert.match(summary, /Auto-publish: off/);
  assert.ok(!existsSync(join(reelDir, "publish.json")), "auto-publish is off by default");
});

test("daily carries a reel over when its voice requests exceed the remaining budget", async () => {
  const { roots, contentRoot } = tempDailyProject({ graph: TTS_ONLY_GRAPH });
  write(join(contentRoot, ".state", "quota.json"),
    JSON.stringify({ date: todayStr(), used: 9, limit: 10 }, null, 2));
  const config = normalizeEngineConfig({ launcher: "fake", ttsDailyLimit: 10 });
  const result = await runDaily(
    { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), now: new Date("2026-12-12T12:00:00") },
    { pack: "testpack", quiet: true },
  );
  assert.equal(result.reels.length, 0);
  assert.equal(result.carried.length, 1);
  assert.match(result.carried[0].reason, /needs 2 voice request/);
  assert.ok(!existsSync(join(contentRoot, "reels", "idea-one", "pipeline.json")), "the reel never started");
  const item = readPlanItems(contentRoot).items.find((entry) => entry.item.id === "idea-one")?.item;
  assert.match(item?.status_note ?? "", /carried over/);
  const summary = readFileSync(join(contentRoot, "plan", "daily", "2026-12-12.md"), "utf8");
  assert.match(summary, /Carried over/);
});

test("daily --dry-run creates no reel, plan change, summary or spend", async () => {
  const { roots, contentRoot } = tempDailyProject();
  const config = normalizeEngineConfig({ launcher: "fake", ttsDailyLimit: 10 });
  const result = await runDaily(
    { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), now: new Date("2026-12-12T00:30:00") },
    { pack: "testpack", dryRun: true, quiet: true },
  );
  assert.equal(result.reels.length, 1);
  assert.equal(result.reels[0].reel_id, "idea-one", "a free base id is used without a suffix");
  assert.equal(result.reels[0].status, "would-create");
  assert.ok(!existsSync(join(contentRoot, "reels", "idea-one", "pipeline.json")));
  assert.ok(!existsSync(join(contentRoot, "reels", "idea-one", "publish.json")));
  assert.ok(!existsSync(join(contentRoot, ".state", "quota.json")), "dry run spends no voice request");
  assert.ok(!existsSync(join(contentRoot, "plan", "daily", "2026-12-12.md")));
  const item = readPlanItems(contentRoot).items.find((entry) => entry.item.id === "idea-one")?.item;
  assert.equal(item?.status, "idea");
  assert.equal(item?.reel_id, undefined);
});

test("daily suffixes the reel id only on a real collision with another plan item", async () => {
  const { roots, contentRoot } = tempDailyProject();
  write(join(contentRoot, "reels", "idea-one", "pipeline.json"),
    JSON.stringify({ reelId: "idea-one", idea: { plan_item_id: "another-plan-item" } }, null, 2));
  const config = normalizeEngineConfig({ launcher: "fake" });
  const result = await runDaily(
    { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), now: new Date("2026-12-12T00:30:00") },
    { pack: "testpack", dryRun: true, quiet: true },
  );
  assert.equal(result.reels.length, 1);
  assert.equal(result.reels[0].reel_id, "idea-one-2");
});

test("daily reports no matching picks as a clear failure", async () => {
  const { roots, contentRoot } = tempDailyProject({ plan: "items: []\n" });
  const config = normalizeEngineConfig({ launcher: "fake", cadence: { pack: "testpack" } });
  const result = await runDaily(
    { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), now: new Date("2026-12-12T00:30:00") },
    { quiet: true },
  );
  assert.equal(result.ok, false);
  assert.equal(result.no_picks, true);
  assert.equal(result.reels.length, 0);
  assert.ok(!existsSync(join(contentRoot, "reels", "idea-one", "pipeline.json")));
  const summary = readFileSync(join(contentRoot, "plan", "daily", "2026-12-12.md"), "utf8");
  assert.match(summary, /No selected picks for 2026-12-12/);
  assert.match(summary, /scout --date 2026-12-12/);
});

test("a same-day scout run feeds the daily run without date overrides", async () => {
  const { roots } = tempDailyProject({ plan: "items: []\n" });
  const config = normalizeEngineConfig({ launcher: "fake", cadence: { pack: "testpack" } });
  const scoutOutput = {
    candidates: [{
      id: "same-day-idea",
      title: "A same-day selected idea",
      hook: "The obvious step is not the one that works.",
      brief: "A short test shows the real cause.",
      category: "test-category",
      why_now: "A dated change makes this timely.",
      score: {
        novelty: 8, usefulness: 8, surprising_why: 8, timeliness: 8,
        source_quality: 8, fit: 8, feasibility: 8,
      },
      sources: [
        { name: "Reference one", url: "https://one.example.org/a", tier: "tier-1" },
        { name: "Reference two", url: "https://two.example.org/b", tier: "tier-1" },
      ],
    }],
  };
  const launcher = new FakeLauncher(({ agent }) => agent === "trend-scout" ? { scout: scoutOutput } : {});
  const resolver = new ConfigOnlyResolver();
  const scout = await runScout(
    { roots, config, launcher, resolver },
    { runDate: "2026-12-12", quiet: true },
  );
  assert.equal(scout.target_date, "2026-12-12");
  const daily = await runDaily(
    { roots, config, launcher, resolver, now: new Date("2026-12-12T00:30:00") },
    { quiet: true },
  );
  assert.equal(daily.picks, 1);
  assert.equal(daily.reels.length, 1);
  assert.equal(daily.reels[0].status, "passed");
});

test("daily runs two selected picks with bounded parallelism", async () => {
  const plan = [
    "items:",
    "  - id: idea-one",
    "    title: First selected idea",
    "    hook: One.",
    "    why_now: First reason.",
    "    selected: true",
    "    target_date: 2026-12-12",
    "    status: idea",
    "    managed: true",
    "  - id: idea-two",
    "    title: Second selected idea",
    "    hook: Two.",
    "    why_now: Second reason.",
    "    selected: true",
    "    target_date: 2026-12-12",
    "    status: idea",
    "    managed: true",
    "",
  ].join("\n");
  const { roots, contentRoot } = tempDailyProject({ plan });
  const config = normalizeEngineConfig({ launcher: "fake", cadence: { max_parallel: 2, reels_per_day: 2 } });
  const result = await runDaily(
    { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver(), now: new Date("2026-12-12T12:00:00") },
    { pack: "testpack", maxParallel: 2, quiet: true },
  );
  assert.equal(result.reels.length, 2);
  assert.ok(result.reels.every((reel) => reel.status === "passed"));
  const items = readPlanItems(contentRoot).items.map((entry) => entry.item);
  assert.ok(items.every((item) => item.status === "ready"));
});

function planItemsYaml(items: Array<{ id: string; score: number; target_date: string }>): string {
  const lines = ["items:"];
  for (const item of items) {
    lines.push(
      `  - id: ${item.id}`,
      `    title: Title ${item.id}`,
      `    score: ${item.score}`,
      "    selected: true",
      `    target_date: ${item.target_date}`,
      "    status: idea",
      "    managed: true",
    );
  }
  return lines.join("\n") + "\n";
}

test("daily creates at most reels_per_day reels however many scout runs picked, ties to the newest scout run", async () => {
  const { roots, contentRoot } = tempDailyProject({ plan: "items: []\n" });
  // Two scout runs both wrote three picks for 2026-12-13: six due picks in all.
  write(join(contentRoot, "plan", "ideas", "scout-2026-12-12.yaml"), planItemsYaml([
    { id: "old-high", score: 10, target_date: "2026-12-13" },
    { id: "old-tie", score: 7, target_date: "2026-12-13" },
    { id: "old-mid", score: 5, target_date: "2026-12-13" },
  ]));
  write(join(contentRoot, "plan", "ideas", "scout-2026-12-13.yaml"), planItemsYaml([
    { id: "new-tie", score: 7, target_date: "2026-12-13" },
    { id: "new-mid", score: 6, target_date: "2026-12-13" },
    { id: "new-low", score: 1, target_date: "2026-12-13" },
  ]));
  const config = normalizeEngineConfig({ launcher: "fake", cadence: { reels_per_day: 3 } });
  const deps = { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver() };
  const result = await runDaily({ ...deps, now: new Date("2026-12-13T12:00:00") }, { pack: "testpack", quiet: true });

  assert.equal(result.reels.length, 3, "at most reels_per_day new reels per day");
  assert.deepEqual(result.reels.map((r) => r.plan_item_id).sort(), ["new-tie", "old-high", "old-tie"],
    "highest scores first, the score tie goes to the newest scout run");
  assert.deepEqual(result.deferred.map((d) => d.plan_item_id).sort(), ["new-low", "new-mid", "old-mid"]);
  // Leftovers stay in the plan untouched and no reel was created for them.
  const items = new Map(readPlanItems(contentRoot).items.map((e) => [e.item.id, e.item]));
  for (const id of ["new-low", "new-mid", "old-mid"]) {
    assert.equal(items.get(id)?.status, "idea", `${id} is left for the next day`);
    assert.ok(!existsSync(join(contentRoot, "reels", id, "pipeline.json")), `${id} got no reel today`);
  }
  assert.match(readFileSync(join(contentRoot, "plan", "daily", "2026-12-13.md"), "utf8"), /Deferred to the next day/);

  // The next day picks the leftovers up.
  const nextDay = await runDaily({ ...deps, now: new Date("2026-12-14T12:00:00") }, { pack: "testpack", quiet: true });
  assert.deepEqual(nextDay.reels.map((r) => r.plan_item_id).sort(), ["new-low", "new-mid", "old-mid"]);
  assert.ok(nextDay.reels.every((r) => r.status === "passed"));
  assert.equal(nextDay.deferred.length, 0);
});

test("daily counts a carried-over reel from an earlier day before new picks", async () => {
  const { roots, contentRoot } = tempDailyProject({
    plan: planItemsYaml([{ id: "idea-carried", score: 1, target_date: "2026-12-11" }]),
  });
  const config = normalizeEngineConfig({ launcher: "fake", cadence: { reels_per_day: 2 } });
  const deps = { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver() };
  // Day one: create the reel but stop after S1, leaving it unfinished.
  const first = await runDaily(
    { ...deps, now: new Date("2026-12-11T12:00:00") },
    { pack: "testpack", quiet: true, until: "S1" },
  );
  assert.equal(first.reels.length, 1);
  assert.ok(existsSync(join(contentRoot, "reels", "idea-carried", "pipeline.json")));

  write(join(contentRoot, "plan", "ideas", "scout-2026-12-13.yaml"), planItemsYaml([
    { id: "today-high", score: 9, target_date: "2026-12-12" },
    { id: "today-low", score: 8, target_date: "2026-12-12" },
  ]));
  const second = await runDaily(
    { ...deps, now: new Date("2026-12-12T12:00:00") },
    { pack: "testpack", quiet: true },
  );
  assert.equal(second.reels.length, 2, "the carried reel counts toward the daily cap");
  assert.deepEqual(second.reels.map((r) => r.plan_item_id).sort(), ["idea-carried", "today-high"]);
  assert.ok(second.reels.every((r) => r.status === "passed"));
  assert.deepEqual(second.deferred.map((d) => d.plan_item_id), ["today-low"]);
  assert.ok(!existsSync(join(contentRoot, "reels", "today-low", "pipeline.json")));
});
