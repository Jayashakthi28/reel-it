// Portal insights tests: performance + comments served from the fixture,
// manual feedback (token, validation, one appended line) and the account
// insights page with its token-protected collect/analyze actions.
//
// Writes only ever happen in a temporary copy of the fixture. No test reaches
// the network: the temp config enables no platform and uses the fake analyst.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createPortalServer, type Portal } from "../server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const fixtureRoot = join(here, "fixture");
const contentRoot = join(fixtureRoot, "content");
const token = "test-token";

let portal: Portal;
let base = "";

async function listen(p: Portal): Promise<string> {
  await new Promise<void>((resolvePromise, reject) => {
    p.server.once("error", reject);
    p.server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  return `http://127.0.0.1:${(p.server.address() as AddressInfo).port}`;
}

async function close(p: Portal): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    p.server.close(() => resolvePromise());
    p.server.closeAllConnections();
  });
}

before(async () => {
  portal = createPortalServer({ projectRoot: fixtureRoot, contentRoot, port: 0, token });
  base = await listen(portal);
});

after(async () => {
  await close(portal);
});

function post(at: string, path: string, body: unknown, auth: "ok" | "none" | "wrong" = "ok"): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (auth === "ok") headers["x-portal-token"] = token;
  if (auth === "wrong") headers["x-portal-token"] = "wrong-token";
  return fetch(`${at}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}

/** A writable copy of the fixture with an offline insights config. */
async function withTempPortal(fn: (at: string, root: string) => Promise<void>): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-it-portal-insights-"));
  cpSync(fixtureRoot, tempRoot, { recursive: true });
  writeFileSync(join(tempRoot, "reel-it.config.json"), JSON.stringify({
    launcher: "fake",
    insights: { enabled: [], analyst: { launcher: "fake" } },
  }));
  const temp = createPortalServer({ projectRoot: tempRoot, contentRoot: join(tempRoot, "content"), port: 0, token });
  const at = await listen(temp);
  try {
    await fn(at, tempRoot);
  } finally {
    await close(temp);
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

interface MetricCell { value: number | null; why: string | null }
interface PlatformPerf {
  platform: string;
  published: boolean;
  snapshot_count: number;
  latest: { age_hours: number; metrics: Record<string, MetricCell>; rates: Record<string, MetricCell> } | null;
  series: Array<{ age_hours: number; views: number | null }>;
  schedule: Array<{ age_hours: number; state: string }>;
  comments: { total: number; shown: Array<{ id: string; text: string }> };
}

test("reel detail serves performance from fixture snapshots and comments", async () => {
  const res = await fetch(`${base}/api/reels/demo-ready`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    performance: { platforms: PlatformPerf[] };
    feedback: Array<{ rating: number; source: string }>;
  };
  const ig = body.performance.platforms.find((p) => p.platform === "instagram");
  const yt = body.performance.platforms.find((p) => p.platform === "youtube");
  assert.ok(ig && yt);
  assert.equal(ig.published, true);
  // The truncated middle line is skipped by the engine reader.
  assert.equal(ig.snapshot_count, 3);
  assert.deepEqual(ig.series.map((s) => s.views), [120, 480, 900]);
  assert.equal(ig.latest?.age_hours, 170);
  assert.equal(ig.latest?.metrics.views.value, 900);
  assert.equal(ig.latest?.metrics.likes.value, 54);
  // Missing stays null (never 0) and carries a reason for the tooltip.
  assert.equal(ig.latest?.metrics.shares.value, null);
  assert.match(String(ig.latest?.metrics.shares.why), /shares unavailable/);
  assert.equal(ig.latest?.rates.likes_per_view.value, 0.06);
  assert.equal(ig.latest?.rates.shares_per_view.value, null);
  assert.deepEqual(ig.schedule.slice(0, 3).map((s) => s.state), ["captured", "captured", "captured"]);
  // Deduplicated by id, newest first.
  assert.equal(ig.comments.total, 3);
  assert.deepEqual(ig.comments.shown.map((c) => c.id), ["c2", "c3", "c1"]);
  assert.equal(yt.published, false);
  assert.equal(yt.snapshot_count, 0);
  assert.equal(yt.latest, null);
  assert.equal(body.feedback.length, 1);
  assert.equal(body.feedback[0].source, "cli");
});

test("a comment containing <script> is served as JSON text and rendered as text", async () => {
  const res = await fetch(`${base}/api/reels/demo-ready`);
  assert.match(String(res.headers.get("content-type")), /^application\/json/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  const body = (await res.json()) as { performance: { platforms: PlatformPerf[] } };
  const ig = body.performance.platforms.find((p) => p.platform === "instagram");
  const c2 = ig?.comments.shown.find((c) => c.id === "c2");
  assert.equal(c2?.text, "<script>alert('x')</script><img src=x onerror=alert(1)> nice");

  // The front end never assigns HTML: comment text goes through textContent.
  const app = readFileSync(join(repoRoot, "portal", "public", "app.js"), "utf8");
  assert.doesNotMatch(app, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.match(app, /el\('p', \{ class: 'comment-text' \}, str\(c\.text\)\)/);
  assert.match(app, /node\.textContent = String\(text\)/);
});

test("dashboard summaries carry compact per-platform counts when snapshots exist", async () => {
  const res = await fetch(`${base}/api/reels`);
  const body = (await res.json()) as { reels: Array<{ id: string; stats: Record<string, { views: number; likes: number }> | null }> };
  const ready = body.reels.find((r) => r.id === "demo-ready");
  assert.deepEqual(ready?.stats?.instagram, { views: 900, likes: 54, age_hours: 170 });
  assert.equal(body.reels.find((r) => r.id === "demo-review")?.stats, null);
});

test("feedback POST without a token is rejected", async () => {
  assert.equal((await post(base, "/api/reels/demo-ready/feedback", { rating: 4 }, "none")).status, 401);
  assert.equal((await post(base, "/api/reels/demo-ready/feedback", { rating: 4 }, "wrong")).status, 403);
  const lines = readFileSync(join(contentRoot, "reels", "demo-ready", "feedback.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 1, "the committed fixture is untouched");
});

test("feedback POST validates rating, text and tags with 400s", async () => {
  const bad: Array<[unknown, string]> = [
    [{}, "bad_rating"],
    [{ rating: 0 }, "bad_rating"],
    [{ rating: 6 }, "bad_rating"],
    [{ rating: 3.5 }, "bad_rating"],
    [{ rating: "4" }, "bad_rating"],
    [{ rating: 4, text: "x".repeat(4001) }, "bad_text"],
    [{ rating: 4, text: 42 }, "bad_text"],
    [{ rating: 4, tags: Array.from({ length: 11 }, (_, i) => `t${i}`) }, "bad_tags"],
    [{ rating: 4, tags: ["a".repeat(41)] }, "bad_tags"],
    [{ rating: 4, tags: ["two words"] }, "bad_tags"],
    [{ rating: 4, tags: [7] }, "bad_tags"],
    [{ rating: 4, tags: { a: 1 } }, "bad_tags"],
  ];
  for (const [body, code] of bad) {
    const res = await post(base, "/api/reels/demo-ready/feedback", body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(((await res.json()) as { error: string }).error, code);
  }
  assert.equal((await post(base, "/api/reels/Bad_Id/feedback", { rating: 4 })).status, 400);
  assert.equal((await post(base, "/api/reels/no-such-reel/feedback", { rating: 4 })).status, 404);
});

test("a valid feedback POST appends exactly one line with source portal", async () => {
  await withTempPortal(async (at, root) => {
    const path = join(root, "content", "reels", "demo-ready", "feedback.jsonl");
    const before = readFileSync(path, "utf8").trim().split("\n");
    const res = await post(at, "/api/reels/demo-ready/feedback", {
      rating: 5, text: "  Strong hook.  ", tags: ["Hook", "pacing", "hook"],
    });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { ok: boolean; feedback: Array<{ source: string }> };
    assert.equal(out.ok, true);
    assert.equal(out.feedback[0].source, "portal", "newest first");
    const lines = readFileSync(path, "utf8").trim().split("\n");
    assert.equal(lines.length, before.length + 1);
    assert.deepEqual(lines.slice(0, before.length), before);
    const entry = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
    assert.equal(entry.source, "portal");
    assert.equal(entry.rating, 5);
    assert.equal(entry.text, "Strong hook.");
    assert.deepEqual(entry.tags, ["hook", "pacing"]);
    assert.ok(!Number.isNaN(Date.parse(String(entry.ts))));
    assert.deepEqual(Object.keys(entry).sort(), ["rating", "source", "tags", "text", "ts"]);
  });
});

test("GET /api/insights returns the report, learnings and recent runs", async () => {
  const res = await fetch(`${base}/api/insights`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    report: { rows: Array<{ reel_id: string; platform: string; matched: boolean; views: number; rates: Record<string, { rank: number | null; lift_pct: number | null }> }>; notes: string[]; min_n_for_lift: number };
    learnings: { learnings: Array<{ status: string; source: string }>; noise: unknown[]; next_tests: unknown[] };
    runs: Array<{ action: string }>;
    config: { enabled: string[]; report_age_hours: number };
    cli_available: boolean;
  };
  assert.equal(body.report.rows.length, 1);
  const row = body.report.rows[0];
  assert.equal(row.reel_id, "demo-ready");
  assert.equal(row.matched, true);
  assert.equal(row.views, 900);
  assert.equal(row.rates.likes_per_view.rank, 1);
  assert.equal(row.rates.likes_per_view.lift_pct, null, "no lift below min_n_for_lift");
  assert.ok(body.report.notes.some((n) => /baseline has 1 matched reel/.test(n)));
  assert.deepEqual(body.learnings.learnings.map((l) => l.status).sort(), ["active", "proposed", "retired"]);
  assert.ok(body.learnings.learnings.some((l) => l.source === "human"));
  assert.equal(body.learnings.noise.length, 1);
  assert.equal(body.learnings.next_tests.length, 1);
  assert.deepEqual(body.runs.map((r) => r.action), ["analyze", "collect"], "newest first");
  assert.equal(body.config.report_age_hours, 168);
  assert.equal(body.cli_available, true);
});

test("collect and analyze routes require the token and an explicit confirm", async () => {
  for (const action of ["collect", "analyze"]) {
    assert.equal((await post(base, `/api/insights/${action}`, { confirm: true }, "none")).status, 401);
    assert.equal((await post(base, `/api/insights/${action}`, { confirm: true }, "wrong")).status, 403);
    const noConfirm = await post(base, `/api/insights/${action}`, {});
    assert.equal(noConfirm.status, 400);
    assert.equal(((await noConfirm.json()) as { error: string }).error, "confirm_required");
  }
  assert.equal((await post(base, "/api/insights/delete", { confirm: true })).status, 404);
  assert.equal((await post(base, "/api/insights/delete", { confirm: true }, "none")).status, 401);
});

test("collect --due and analyze run through the insights CLI (offline config)", async () => {
  await withTempPortal(async (at, root) => {
    const collect = await post(at, "/api/insights/collect", { confirm: true });
    assert.equal(collect.status, 200);
    const c = (await collect.json()) as { ok: boolean; code: number; stdout: string };
    assert.equal(c.ok, true, JSON.stringify(c));
    assert.match(c.stdout, /nothing due|insights\.enabled is empty/);

    const analyze = await post(at, "/api/insights/analyze", { confirm: true });
    assert.equal(analyze.status, 200);
    const a = (await analyze.json()) as { ok: boolean; stdout: string; promptPath: string | null };
    assert.equal(a.ok, true, JSON.stringify(a));
    assert.equal(a.promptPath, null, "the fake launcher is not the manual one");
    assert.match(a.stdout, /learnings:/);
    assert.ok(existsSync(join(root, "content", "insights", "learnings.md")));
  });
});
