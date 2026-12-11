// Portal API tests: a real HTTP server over the committed fixture content root.
//
// The suite is read-only. When the publisher CLI exists, the approve/publish
// gate test is skipped instead of invoking it, so a test run can never write an
// approval into the fixture publish.json.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createPortalServer, type Portal } from "../server.ts";
import type { ReelDetail, ReelSummary } from "../lib/portal-types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");
const fixtureRoot = join(here, "fixture");
const contentRoot = join(fixtureRoot, "content");
const publisherCliPath = join(repoRoot, "engine", "publish", "cli.ts");
const token = "test-token";

const BUCKET_KEYS = ["in_progress", "ready", "approved", "published", "failed", "dropped"] as const;

interface ReelListResponse {
  reels: ReelSummary[];
  totals: Record<string, number>;
  quota: { date: string; used: number; limit: number; remaining: number | null } | null;
  publisher: { available: boolean; reason: string | null };
  generatedAt: string;
}

let portal: Portal;
let base = "";

before(async () => {
  portal = createPortalServer({ projectRoot: fixtureRoot, contentRoot, port: 0, token });
  await new Promise<void>((resolvePromise, reject) => {
    portal.server.once("error", reject);
    portal.server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = portal.server.address() as AddressInfo;
  base = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolvePromise) => {
    portal.server.close(() => resolvePromise());
    portal.server.closeAllConnections();
  });
});

function publisherAvailable(): boolean {
  return existsSync(publisherCliPath);
}

async function getJson<T>(pathname: string): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await fetch(`${base}${pathname}`);
  return { status: res.status, body: (await res.json()) as T, headers: res.headers };
}

test("GET /api/health reports the contract version and publisher state", async () => {
  const { status, body } = await getJson<{
    ok: boolean;
    version: string;
    publisher: { available: boolean; reason: string | null };
  }>("/api/health");
  assert.equal(status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.version, "1");
  assert.equal(body.publisher.available, publisherAvailable());
  if (!body.publisher.available) assert.equal(body.publisher.reason, "engine/publish/cli.ts is not installed yet");
});

test("GET /api/reels lists exactly the fixture reels with buckets, titles, totals and quota", async () => {
  const { status, body, headers } = await getJson<ReelListResponse>("/api/reels");
  assert.equal(status, 200);
  assert.equal(headers.get("cache-control"), "no-store");
  assert.equal(headers.get("x-content-type-options"), "nosniff");

  const ids = body.reels.map((reel) => reel.id).sort();
  assert.deepEqual(ids, ["demo-dropped", "demo-failed", "demo-ready", "demo-review", "demo-running"]);

  const byId = new Map(body.reels.map((reel) => [reel.id, reel]));
  const ready = byId.get("demo-ready");
  assert.ok(ready, "demo-ready summary is present");
  assert.ok(ready.titles.primary.length > 0);
  assert.ok(ready.titles.secondary.length > 0, "secondary titles are populated");
  assert.ok(ready.buckets.includes("published"));
  assert.ok(ready.buckets.includes("approved"));
  assert.equal(ready.primaryBucket, "published");
  assert.equal(ready.render, true);
  assert.equal(ready.hasPublishRecord, true);
  assert.equal(ready.approval.approved, true);
  assert.equal(ready.publish.instagram?.status, "published");
  assert.equal(ready.publish.instagram?.url, "https://example.com/p/demo");
  assert.equal(ready.publish.youtube?.status, "not_published");

  const review = byId.get("demo-review");
  assert.ok(review?.buckets.includes("ready"));
  assert.equal(review?.primaryBucket, "ready");
  assert.equal(review?.hasPublishRecord, false);
  assert.equal(review?.approval.approved, false);
  assert.equal(review?.render, true);

  assert.ok(byId.get("demo-failed")?.buckets.includes("failed"));
  assert.ok(byId.get("demo-dropped")?.buckets.includes("dropped"));
  assert.ok(byId.get("demo-running")?.buckets.includes("in_progress"));

  assert.equal(body.quota?.used, 3);
  assert.equal(body.quota?.limit, 10);
  assert.equal(body.quota?.remaining, 7);

  // Totals count bucket membership; totals.reels is the discovered reel count.
  const expected: Record<string, number> = { reels: body.reels.length };
  for (const key of BUCKET_KEYS) expected[key] = 0;
  for (const reel of body.reels) {
    for (const bucket of reel.buckets) {
      if ((BUCKET_KEYS as readonly string[]).includes(bucket)) expected[bucket] += 1;
    }
  }
  assert.deepEqual(body.totals, expected);
  assert.equal(body.totals.reels, 5);
  assert.equal(body.publisher.available, publisherAvailable());
  assert.ok(!Number.isNaN(Date.parse(body.generatedAt)));
});

test("GET /api/reels/demo-ready returns scenes, text, media, stage refs and ledger time", async () => {
  const { status, body } = await getJson<ReelDetail>("/api/reels/demo-ready");
  assert.equal(status, 200);

  assert.equal(body.pipeline.overall, "passed");
  assert.equal(body.summary.id, "demo-ready");

  assert.equal(body.script?.scenes.length, 3);
  assert.ok((body.script?.scenes[0]?.background ?? "").length > 0, "scene background is carried");
  assert.equal(body.script?.scenes[1]?.beat, "turn");
  assert.ok(body.script?.scenes[0]?.props.includes("notebook"));
  assert.ok((body.story ?? "").length > 0);
  assert.ok((body.caption ?? "").length > 0);

  assert.equal(body.media.render?.url, "/api/reels/demo-ready/media/render");
  assert.equal(body.media.render?.name, "reel.mp4");
  assert.equal(body.media.cover?.url, "/api/reels/demo-ready/media/cover");
  assert.equal(body.publisher.available, publisherAvailable());
  assert.equal(body.quota?.used, 3);

  const s4 = body.stages.find((stage) => stage.id === "S4");
  assert.ok(s4, "S4 is present in the stage graph");
  assert.equal(s4.status, "passed");
  assert.ok(s4.prompts.length >= 1, "S4 has a prompt ref");
  assert.ok(s4.prompts.every((ref) => ref.kind === "prompt" && ref.rel.startsWith("prompts/")));
  assert.ok(
    s4.reviews.some((ref) => ref.rel === "reviews/S4.json"),
    "S4 has its review ref",
  );
  assert.ok(s4.artifacts.includes("script.md"));

  // A known agent output whose filename has no S<id> prefix maps to its stage.
  const s5 = body.stages.find((stage) => stage.id === "S5");
  assert.ok(s5?.reviews.some((ref) => ref.rel === "reviews/review-listener.json"));

  assert.ok(
    body.stages.some((stage) => typeof stage.ledgerWallClockSec === "number"),
    "ledger wall clock is exposed for at least one stage",
  );
  assert.equal(s4.ledgerAttempts, 2);
  assert.ok((s4.ledgerWallClockSec ?? 0) > 0);

  // Flat lists carry every prompt/review file in the reel dir.
  assert.ok(body.prompts.some((ref) => ref.rel === "prompts/S4-script-writer-r1.md"));
  assert.ok(body.reviews.some((ref) => ref.rel === "reviews/review-listener.json"));
});

test("file reads and path traversal attempts never escape the reel dir", async () => {
  const attempts = [
    "/api/reels/demo-ready/file?rel=../../../../../../etc/passwd",
    "/api/reels/demo-ready/file?rel=..%2F..%2F..%2F..%2F..%2F..%2Fetc%2Fpasswd",
    "/api/reels/demo-ready/file?rel=.env",
    "/api/reels/..%2f..%2fetc/media/render",
  ];
  for (const attempt of attempts) {
    const res = await fetch(`${base}${attempt}`);
    assert.ok(
      res.status === 400 || res.status === 403 || res.status === 404,
      `${attempt} was not blocked (status ${res.status})`,
    );
    const text = await res.text();
    assert.ok(!text.includes("root:"), `${attempt} leaked file contents`);
    assert.ok(!text.includes("PATH="), `${attempt} leaked an env file`);
  }
});

test("POST approve requires the session token", async () => {
  const noToken = await fetch(`${base}/api/reels/demo-review/approve`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.ok([401, 403].includes(noToken.status), `expected 401/403, got ${noToken.status}`);

  const wrongToken = await fetch(`${base}/api/reels/demo-review/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-portal-token": "wrong" },
    body: "{}",
  });
  assert.ok([401, 403].includes(wrongToken.status), `expected 401/403, got ${wrongToken.status}`);
});

test("POST approve with the correct token reaches the publisher gate", async (t) => {
  if (publisherAvailable()) {
    t.skip("publisher CLI is installed; skipping so the test cannot mutate the fixture");
    return;
  }
  const res = await fetch(`${base}/api/reels/demo-review/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-portal-token": token },
    body: "{}",
  });
  assert.equal(res.status, 503);
  const body = (await res.json()) as { ok: boolean; error: string; message: string };
  assert.equal(body.ok, false);
  assert.equal(body.error, "publisher_unavailable");
  assert.equal(body.message, "engine/publish/cli.ts is not installed yet");
});

test("POST publish validates the target and accepts a token in the query", async () => {
  const res = await fetch(`${base}/api/reels/demo-ready/publish?token=${encodeURIComponent(token)}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ target: "elsewhere" }),
  });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.equal(body.error, "bad_target");
});

test("POST rejects a non-JSON body", async () => {
  const res = await fetch(`${base}/api/reels/demo-ready/approve`, {
    method: "POST",
    headers: { "content-type": "text/plain", "x-portal-token": token },
    body: "not json",
  });
  assert.equal(res.status, 415);
});

test("media bytes support single byte ranges and report unsatisfiable ones", async () => {
  const detail = (await getJson<ReelDetail>("/api/reels/demo-ready")).body;
  const size = detail.media.render?.size ?? 0;
  assert.ok(size > 8, "fixture render has bytes");

  const full = await fetch(`${base}/api/reels/demo-ready/media/render`);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get("accept-ranges"), "bytes");
  assert.equal(full.headers.get("content-type"), "video/mp4");
  assert.equal((await full.arrayBuffer()).byteLength, size);

  const ranged = await fetch(`${base}/api/reels/demo-ready/media/render`, {
    headers: { Range: "bytes=0-3" },
  });
  assert.equal(ranged.status, 206);
  assert.match(ranged.headers.get("content-range") ?? "", new RegExp(`^bytes 0-3/${size}$`));
  assert.equal((await ranged.arrayBuffer()).byteLength, 4);

  const suffix = await fetch(`${base}/api/reels/demo-ready/media/render`, {
    headers: { Range: "bytes=-4" },
  });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get("content-range"), `bytes ${size - 4}-${size - 1}/${size}`);
  assert.equal((await suffix.arrayBuffer()).byteLength, 4);

  const unsatisfiable = await fetch(`${base}/api/reels/demo-ready/media/render`, {
    headers: { Range: `bytes=${size + 10}-` },
  });
  assert.equal(unsatisfiable.status, 416);
  assert.equal(unsatisfiable.headers.get("content-range"), `bytes */${size}`);
});

test("reel file endpoint serves JSON and rejects sibling-reel and dot paths", async () => {
  const res = await fetch(`${base}/api/reels/demo-ready/file?rel=reviews%2FS4.json`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^application\/json/);
  const parsed = (await res.json()) as { verdict: string };
  assert.equal(parsed.verdict, "PASS");

  for (const rel of ["../demo-review/script.json", "reviews/.hidden.json", "cover.png"]) {
    const blocked = await fetch(`${base}/api/reels/demo-ready/file?rel=${encodeURIComponent(rel)}`);
    assert.ok([400, 403, 404].includes(blocked.status), `rel ${rel} was not rejected`);
  }
});

test("missing media and unknown API routes return JSON 404", async () => {
  const missing = await fetch(`${base}/api/reels/demo-running/media/render`);
  assert.equal(missing.status, 404);
  assert.equal(((await missing.json()) as { error: string }).error, "not_found");

  const unknown = await fetch(`${base}/api/does-not-exist`);
  assert.equal(unknown.status, 404);
  assert.match(unknown.headers.get("content-type") ?? "", /^application\/json/);
});

test("GET / serves the frontend when it exists", async (t) => {
  if (!existsSync(join(repoRoot, "portal", "public", "index.html"))) {
    t.skip("frontend index.html is not built yet");
    return;
  }
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/html/);
  assert.ok((await res.text()).length > 0);
});
