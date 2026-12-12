// Nightly scout: pack-driven topics/sources, schema validation, dedupe, picks.
// FakeLauncher only; no network, no external binary, no model call.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { normalizeEngineConfig } from "../config.ts";
import { FakeLauncher } from "../launcher.ts";
import { ConfigOnlyResolver } from "../models.ts";
import { resolveRoots } from "../paths.ts";
import { readPlanItems } from "../plan-store.ts";
import { readScoutPackConfig, runScout, validateScoutOutput } from "../scout.ts";

const AGENTS_YAML = `
defaults:
  reviewer_must_differ_from_generator: true
stages:
  trend-scout:
    stage: scout
    router_role: research
    primary: scout-model
    reviewer: [scout-fallback]
    avoid: []
    needs_vision: false
`;

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function tempScoutProject() {
  const root = mkdtempSync(join(tmpdir(), "reel-it-scout-"));
  const contentRoot = join(root, "content");
  write(join(root, "config", "agents.yaml"), AGENTS_YAML);
  write(join(root, "skills", "trend-scout", "SKILL.md"),
    "---\nname: trend-scout\ndescription: test scout\nreads_from_pack:\n  - domain.yaml\n  - theme/inventory.json\n---\n\n# Trend Scout\n");
  write(join(root, "skills", "trend-scout", "references", "lessons.md"), "# lessons\n");
  const packDir = join(root, "packs", "testpack");
  write(join(packDir, "domain.yaml"), [
    "topic_areas:",
    "  - id: test-category",
    "    name: Test category",
    "  - id: second-category",
    "    name: Second category",
    "source_whitelist:",
    "  tiers:",
    "    - id: tier-1",
    "      trust: highest",
    "      hosts: [\"Reference one (one.example.org)\"]",
    "    - id: tier-2",
    "      trust: high",
    "      hosts: [\"Reference two (two.example.org)\"]",
    "  news_sources:",
    "    - name: Reference one",
    "      url: https://one.example.org/recent",
    "      tier: tier-1",
    "",
  ].join("\n"));
  write(join(packDir, "theme", "inventory.json"), JSON.stringify({ props: ["cup", "towel"], backgrounds: ["counter"] }));
  write(join(packDir, "formats.yaml"), "enabled: [F1]\n");
  write(join(packDir, "characters", "asker.yaml"), "name: asker\n");
  const roots = resolveRoots({ projectRoot: root, pluginRoot: root, contentRoot });
  return { root, contentRoot, packDir, roots };
}

function candidate(overrides: Record<string, unknown> = {}) {
  return {
    id: "idea-one",
    title: "A brand new idea",
    hook: "The obvious step is not the one that works.",
    brief: "A short test shows the real cause.",
    category: "test-category",
    why_now: "A dated public change makes this timely.",
    score: {
      novelty: 8, usefulness: 8, surprising_why: 8, timeliness: 8,
      source_quality: 8, fit: 8, feasibility: 8,
    },
    sources: [
      { name: "Reference one", url: "https://one.example.org/a", tier: "tier-1" },
      { name: "Reference two", url: "https://two.example.org/b", tier: "tier-2" },
    ],
    ...overrides,
  };
}

test("scout writes idea records and picks N for the target date", async () => {
  const { roots } = tempScoutProject();
  const config = normalizeEngineConfig({ launcher: "fake", ttsDailyLimit: 10 });
  const output = {
    candidates: [
      candidate({ id: "idea-one", title: "A brand new idea", score: { novelty: 9, usefulness: 8, surprising_why: 8, timeliness: 8, source_quality: 8, fit: 8, feasibility: 8 } }),
      candidate({ id: "idea-two", title: "A second idea", hook: "A different opening line.", category: "second-category", sources: [
        { name: "Reference one", url: "https://one.example.org/c", tier: "tier-1" },
        { name: "Reference two", url: "https://two.example.org/d", tier: "tier-2" },
      ] }),
      candidate({ id: "idea-three", title: "A third idea", hook: "One more opening line.", why_now: "A different dated reason.", sources: [
        { name: "Reference one", url: "https://one.example.org/g", tier: "tier-1" },
        { name: "Reference two", url: "https://two.example.org/h", tier: "tier-2" },
      ] }),
    ],
  };
  const result = await runScout(
    { roots, config, launcher: new FakeLauncher(() => ({ scout: output })), resolver: new ConfigOnlyResolver() },
    { pack: "testpack", runDate: "2026-12-12", date: "2026-12-13", reelsPerDay: 2, quiet: true },
  );
  assert.equal(result.ok, true);
  assert.deepEqual(result.selected, ["idea-one", "idea-two"]);
  assert.equal(result.candidate_count, 3);
  assert.ok(result.ideas_file);
  const items = readPlanItems(roots.contentRoot).items.map((entry) => entry.item);
  assert.equal(items.length, 3);
  const first = items.find((item) => item.id === "idea-one");
  assert.equal(first?.status, "idea");
  assert.equal(first?.category, "Test category");
  assert.equal(first?.target_date, "2026-12-13");
  assert.equal(first?.selected, true);
  assert.equal(first?.score, 8.1);
  assert.equal(first?.why_now, "A dated public change makes this timely.");
  assert.ok(first?.sources?.some((source) => source.tier === "tier-1"));
  const third = items.find((item) => item.id === "idea-three");
  assert.equal(third?.selected, false);
  assert.equal(third?.target_date, undefined);
});

test("scout drops items already published, in production or planned", async () => {
  const { roots } = tempScoutProject();
  write(join(roots.contentRoot, "plan", "plan.yaml"), [
    "items:",
    "  - id: already-planned",
    "    title: A brand new idea",
    "    hook: The obvious step is not the one that works.",
    "    status: planned",
    "    sources: [https://one.example.org/a]",
    "",
  ].join("\n"));
  const config = normalizeEngineConfig({ launcher: "fake" });
  const output = {
    candidates: [
      candidate({ id: "already-planned", title: "A brand new idea" }),
      candidate({ id: "fresh-idea", title: "An actually fresh idea", hook: "A genuinely different opening.", sources: [
        { name: "Reference one", url: "https://one.example.org/e", tier: "tier-1" },
        { name: "Reference two", url: "https://two.example.org/f", tier: "tier-2" },
      ] }),
    ],
  };
  const result = await runScout(
    { roots, config, launcher: new FakeLauncher(() => ({ scout: output })), resolver: new ConfigOnlyResolver() },
    { pack: "testpack", runDate: "2026-12-12", date: "2026-12-13", quiet: true },
  );
  assert.deepEqual(result.selected, ["fresh-idea"]);
  assert.ok(result.dropped.some((entry) => entry.title === "A brand new idea" && /duplicate/.test(entry.reason)));
  const ids = readPlanItems(roots.contentRoot).items
    .filter((entry) => entry.managed)
    .map((entry) => entry.item.id);
  assert.deepEqual(ids, ["fresh-idea"]);
});

test("scout retries a malformed model output and falls back to the next model", async () => {
  const { roots } = tempScoutProject();
  const config = normalizeEngineConfig({ launcher: "fake" });
  const bad = { candidates: [{ title: "Too thin", category: "test-category", sources: [] }] };
  const good = { candidates: [candidate({ id: "fallback-idea", title: "Fallback idea" })] };
  const launcher = new FakeLauncher(({ model }) => ({ scout: model === "scout-model" ? bad : good }));
  const result = await runScout(
    { roots, config, launcher, resolver: new ConfigOnlyResolver() },
    { pack: "testpack", runDate: "2026-12-12", date: "2026-12-13", quiet: true },
  );
  assert.deepEqual(result.models, ["scout-model", "scout-model", "scout-fallback"]);
  assert.deepEqual(result.selected, ["fallback-idea"]);
});

test("pack.yaml#scout categories and sources take precedence over domain.yaml", async () => {
  const { roots, packDir } = tempScoutProject();
  write(join(packDir, "pack.yaml"), [
    "name: testpack",
    "scout:",
    "  categories:",
    "    - id: pack-category",
    "      name: Pack category",
    "  sources:",
    "    tiers:",
    "      - id: pack-tier",
    "        trust: highest",
    "        hosts: [\"Pack source (pack.example.org)\"]",
    "    sources:",
    "      - name: Pack source",
    "        url: https://pack.example.org/recent",
    "        tier: pack-tier",
    "",
  ].join("\n"));
  const packConfig = readScoutPackConfig(packDir, "testpack");
  assert.deepEqual(packConfig.categories, [{ id: "pack-category", name: "Pack category" }]);
  assert.ok(packConfig.tiers.some((tier) => tier.id === "pack-tier"));
  assert.ok(packConfig.newsSources.some((source) => source.url === "https://pack.example.org/recent"));

  const config = normalizeEngineConfig({ launcher: "fake", cadence: { pack: "testpack" } });
  const output = {
    candidates: [
      candidate({ id: "pack-idea", title: "Pack block idea", category: "pack-category", sources: [
        { name: "Pack one", url: "https://pack.example.org/a", tier: "pack-tier" },
        { name: "Pack two", url: "https://other.example.org/b", tier: "pack-tier" },
      ] }),
      candidate({ id: "domain-idea", title: "Domain-only idea", category: "test-category", sources: [
        { name: "Domain one", url: "https://one.example.org/a", tier: "tier-1" },
        { name: "Domain two", url: "https://two.example.org/b", tier: "tier-2" },
      ] }),
    ],
  };
  // No --pack: cadence.pack supplies it.
  const result = await runScout(
    { roots, config, launcher: new FakeLauncher(() => ({ scout: output })), resolver: new ConfigOnlyResolver() },
    { runDate: "2026-12-12", quiet: true },
  );
  assert.deepEqual(result.selected, ["pack-idea"]);
  assert.ok(result.dropped.some((entry) => entry.title === "Domain-only idea" && /category/.test(entry.reason)));
});

test("scout --dry-run writes no plan records", async () => {
  const { roots } = tempScoutProject();
  const config = normalizeEngineConfig({ launcher: "fake" });
  const result = await runScout(
    { roots, config, launcher: new FakeLauncher(), resolver: new ConfigOnlyResolver() },
    { pack: "testpack", runDate: "2026-12-12", dryRun: true, quiet: true },
  );
  assert.equal(result.ideas_file, null);
  assert.equal(result.selected.length, 0);
  assert.equal(readPlanItems(roots.contentRoot).items.length, 0);
});

test("scout defaults picks to the same calendar date as the run", async () => {
  const { roots } = tempScoutProject();
  const config = normalizeEngineConfig({ launcher: "fake" });
  const result = await runScout(
    { roots, config, launcher: new FakeLauncher(() => ({ scout: { candidates: [candidate()] } })), resolver: new ConfigOnlyResolver() },
    { pack: "testpack", runDate: "2026-12-12", quiet: true },
  );
  assert.equal(result.target_date, "2026-12-12");
  const item = readPlanItems(roots.contentRoot).items.find((entry) => entry.item.id === "idea-one")?.item;
  assert.equal(item?.target_date, "2026-12-12");
  assert.equal(item?.selected, true);
});

test("cadence config accepts the canonical pack/publish_caps shape and the budgets alias", () => {
  const alias = normalizeEngineConfig({
    cadence: {
      pack: "testpack",
      budgets: { instagram_posts_per_day: 2, youtube_uploads_per_day: 3 },
      research_stages: ["S1", "S2"],
      min_score: 6,
    },
  });
  assert.equal(alias.cadence.pack, "testpack");
  assert.deepEqual(alias.cadence.publish_caps, { instagram: 2, youtube: 3 });
  assert.deepEqual(alias.cadence.research_stages, ["S1", "S2"]);
  assert.equal(alias.cadence.min_score, 6);

  const canonical = normalizeEngineConfig({
    cadence: {
      publish_caps: { instagram: 1, youtube: 4 },
      budgets: { instagram_posts_per_day: 9, youtube_uploads_per_day: 9 },
    },
  });
  assert.deepEqual(canonical.cadence.publish_caps, { instagram: 1, youtube: 4 }, "canonical caps win");
  assert.equal(canonical.ttsDailyLimit, 10, "TTS stays on the top-level ttsDailyLimit");
});

test("schema validation requires pack categories, two hosts and every score axis", () => {
  const { packDir } = tempScoutProject();
  const pack = {
    categories: [{ id: "test-category", name: "Test category" }],
    newsSources: [], tiers: [], characters: [], props: [], backgrounds: [], formats: [],
  };
  const result = validateScoutOutput({ candidates: [
    candidate({ id: "ok", title: "Ok" }),
    candidate({ id: "bad-category", title: "Bad category", category: "not-in-pack" }),
    candidate({ id: "one-host", title: "One host", sources: [
      { name: "a", url: "https://same.example.org/a", tier: "tier-1" },
      { name: "b", url: "https://same.example.org/b", tier: "tier-1" },
    ] }),
    candidate({ id: "bad-score", title: "Bad score", score: { novelty: 8 } }),
  ] }, pack);
  assert.equal(result.valid.length, 1);
  assert.equal(result.valid[0].id, "ok");
  assert.ok(result.dropped.some((entry) => /category/.test(entry.reason)));
  assert.ok(result.dropped.some((entry) => /two independent/.test(entry.reason)));
  assert.ok(result.dropped.some((entry) => /score\.usefulness/.test(entry.reason)));
  // The test pack is still readable and its categories resolve.
  assert.match(readFileSync(join(packDir, "domain.yaml"), "utf8"), /test-category/);
});
