// Persona plumbing and the Content plan board.
//
// These tests use the committed fixture (plan files plus five reels) and the
// bundled stage graph. They are read-only apart from one temporary copy used to
// prove a scheduled target lands in the Scheduled column.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createPortalServer, type Portal } from "../server.ts";
import { readPlanPage } from "../lib/portal-plan.ts";
import { readStagePersonas } from "../lib/portal-personas.ts";
import type { PlanPage, PortalRoots, ReelDetail, TeamPage } from "../lib/portal-types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const fixtureRoot = join(here, "fixture");
const contentRoot = join(fixtureRoot, "content");
const token = "test-token";

let portal: Portal;
let base = "";

before(async () => {
  portal = createPortalServer({ projectRoot: fixtureRoot, contentRoot, port: 0, token });
  await new Promise<void>((resolvePromise, reject) => {
    portal.server.once("error", reject);
    portal.server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  base = `http://127.0.0.1:${(portal.server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolvePromise) => {
    portal.server.close(() => resolvePromise());
    portal.server.closeAllConnections();
  });
});

async function getJson<T>(pathname: string): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${pathname}`);
  return { status: response.status, body: (await response.json()) as T };
}

test("stage personas load in pipeline order with every field", () => {
  const personas = readStagePersonas({ projectRoot: fixtureRoot, contentRoot, repoRoot });
  assert.deepEqual(personas.map((persona) => persona.id), [
    "S2b", "S4a", "S4b", "S4", "S5", "S6", "S6g", "S7",
    "S8", "S9", "S9g", "S10", "S11", "S12", "S12a", "S12c",
  ]);
  const script = personas.find((persona) => persona.id === "S4");
  assert.equal(script?.persona, "Script Writer");
  assert.equal(script?.icon, "📝");
  assert.ok(script?.summary);
  assert.ok(script?.checks.length);
  const panel = personas.find((persona) => persona.id === "S5");
  assert.equal(panel?.checks.length, 4);
});

test("GET /api/reels/:id carries the persona on every stage view", async () => {
  const { status, body } = await getJson<ReelDetail>("/api/reels/demo-ready");
  assert.equal(status, 200);
  const s4 = body.stages.find((stage) => stage.id === "S4");
  assert.equal(s4?.persona, "Script Writer");
  assert.equal(s4?.icon, "📝");
  assert.ok(s4?.summary);
  assert.ok(s4?.checks?.length);
  const gate = body.stages.find((stage) => stage.id === "S6g");
  assert.equal(gate?.persona, "Layout Checker");
});

test("GET /api/team joins personas with the scoreboard", async () => {
  const { status, body } = await getJson<TeamPage>("/api/team");
  assert.equal(status, 200);
  assert.ok(body.crew.length >= 18);
  const s4 = body.crew.find((member) => member.id === "S4");
  assert.equal(s4?.persona, "Script Writer");
  assert.equal(s4?.pipeline, true);
  assert.equal(s4?.attempts, 2);
  assert.ok(s4?.checks.length);
  const publisher = body.crew.find((member) => member.id === "publish");
  assert.equal(publisher?.persona, "Publisher");
  assert.equal(publisher?.pipeline, false);
  const scout = body.crew.find((member) => member.id === "trend-scout");
  assert.equal(scout?.persona, "Trend Scout");
  assert.equal(scout?.kind, "before");
  assert.equal(scout?.pipeline, false);
  const showrunner = body.crew.find((member) => member.id === "daily");
  assert.equal(showrunner?.persona, "Showrunner");
  assert.equal(showrunner?.pipeline, false);
});

test("GET /api/models carries the same persona map", async () => {
  const { status, body } = await getJson<{ personas: Record<string, { persona: string }> }>("/api/models");
  assert.equal(status, 200);
  assert.equal(body.personas.S4?.persona, "Script Writer");
  assert.equal(body.personas.S5?.persona.startsWith("Review Panel"), true);
});

test("GET /api/plan merges plan files and live reels into five columns", async () => {
  const { status, body } = await getJson<PlanPage>("/api/plan");
  assert.equal(status, 200);
  assert.deepEqual(body.columns.map((column) => column.key), [
    "ideas", "in-production", "ready", "scheduled", "published",
  ]);
  const byKey = new Map(body.columns.map((column) => [column.key, column]));

  const ideas = byKey.get("ideas")?.items ?? [];
  assert.ok(ideas.some((item) => item.id === "two-minute-rule"));
  assert.ok(ideas.some((item) => item.id === "paper-map"));
  const planned = ideas.find((item) => item.id === "two-minute-rule");
  assert.equal(planned?.hook, "A short pause often works better than a long one.");
  assert.equal(planned?.target_date, "2026-12-20");
  assert.ok(planned?.sources.some((source) => source.url === "https://example.org/study"));

  const scout = ideas.find((item) => item.id === "scout-signal");
  assert.equal(scout?.category, "test-category");
  assert.equal(scout?.score, 8.4);
  assert.equal(scout?.why_now, "A dated public change makes this question timely.");
  assert.equal(scout?.selected, true);
  assert.ok(scout?.sources.some((source) => source.tier === "tier-1"));
  assert.equal(body.roles.length, 2);
  assert.deepEqual(body.roles.map((role) => role.persona), ["Trend Scout", "Showrunner"]);

  const production = byKey.get("in-production")?.items ?? [];
  const running = production.find((item) => item.reel_id === "demo-running");
  assert.ok(running);
  assert.equal(running?.current_stage?.persona, "Scene Director");
  assert.equal(running?.progress?.percent, 25);

  const ready = byKey.get("ready")?.items ?? [];
  assert.ok(ready.some((item) => item.reel_id === "demo-review"));

  const published = byKey.get("published")?.items ?? [];
  const live = published.find((item) => item.reel_id === "demo-ready");
  assert.equal(live?.title, "A Quiet Signal");
  assert.ok(live?.links.some((link) => link.url === "https://example.com/p/demo"));
  assert.ok(!published.some((item) => item.reel_id === "demo-dropped"), "dropped reels are omitted");
});

test("a publish target with scheduled_for lands in the Scheduled column", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-it-plan-"));
  try {
    cpSync(fixtureRoot, tempRoot, { recursive: true });
    const roots: PortalRoots = {
      projectRoot: tempRoot,
      contentRoot: join(tempRoot, "content"),
      repoRoot,
    };
    const reelDir = join(roots.contentRoot, "reels", "demo-review");
    // Reuse the fixture's publish record shape without naming any target here.
    const record = JSON.parse(
      readFileSync(join(roots.contentRoot, "reels", "demo-ready", "publish.json"), "utf8"),
    ) as { reel_id: string; targets: Record<string, Record<string, unknown>> };
    record.reel_id = "demo-review";
    const target = Object.values(record.targets)[0];
    target.status = "scheduled";
    target.remote_id = null;
    target.url = null;
    target.published_at = null;
    target.scheduled_for = "2026-12-20T13:00:00.000Z";
    writeFileSync(join(reelDir, "publish.json"), JSON.stringify(record, null, 2));

    const page = readPlanPage(roots);
    const scheduled = page.columns.find((column) => column.key === "scheduled");
    assert.ok(scheduled?.items.some((item) => item.reel_id === "demo-review"));
    assert.equal(page.totals.scheduled, 1);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("Team and Content plan routes are read-only and unknown routes still 404", async () => {
  assert.equal((await fetch(`${base}/api/team`)).status, 200);
  assert.equal((await fetch(`${base}/api/plan`)).status, 200);
  assert.equal((await fetch(`${base}/api/planx`)).status, 404);
  const post = await fetch(`${base}/api/plan`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(post.status, 401, "POSTs are token-gated before routing");
});

test("the frontend routes to the Team and Content plan pages and labels roles", () => {
  const source = readFileSync(join(repoRoot, "portal", "public", "app.js"), "utf8");
  assert.match(source, /#\/team/);
  assert.match(source, /#\/plan/);
  assert.match(source, /The crew making your reels/);
  assert.match(source, /\/api\/team/);
  assert.match(source, /\/api\/plan/);
  assert.match(source, /stageIdTag/);
  assert.match(source, /Selected pick/);
  assert.match(source, /Why now/);
  assert.match(source, /Nightly scout and daily show/);
  assert.match(source, /Before the pipeline/);
  const html = readFileSync(join(repoRoot, "portal", "public", "index.html"), "utf8");
  assert.match(html, /data-nav="team"/);
  assert.match(html, /data-nav="plan"/);
});
