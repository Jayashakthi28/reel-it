// Portal API tests: a real HTTP server over the committed fixture content root.
//
// The suite is read-only. When the publisher CLI exists, the approve/publish
// gate test is skipped instead of invoking it, so a test run can never write an
// approval into the fixture publish.json.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createPortalServer, type Portal } from "../server.ts";
import { readReleaseState } from "../lib/portal-release.ts";
import { readReelDetail } from "../lib/portal-store.ts";
import type { PortalRoots, ReelDetail, ReelSummary } from "../lib/portal-types.ts";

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

  assert.equal(typeof body.release.approved, "boolean");
  assert.equal(body.release.approved, true);
  assert.equal(body.release.pipeline, "passed");
  assert.equal(body.release.render, true);
  assert.equal(typeof body.release.dryRun, "boolean");
  assert.equal(typeof body.release.killSwitch, "boolean");
  assert.ok(Array.isArray(body.release.enabled));
  assert.equal(typeof body.release.credentials.instagram, "boolean");
  assert.equal(typeof body.release.credentials.youtube, "boolean");
  assert.ok(Array.isArray(body.release.blockers.instagram));
  assert.ok(Array.isArray(body.release.blockers.youtube));
  assert.ok(Array.isArray(body.release.blockers.all));
  assert.equal(typeof body.release.allowed.instagram, "boolean");
  assert.equal(typeof body.release.allowed.youtube, "boolean");
  assert.equal(typeof body.release.allowed.all, "boolean");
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

const RELEASE_ENV_KEYS = [
  "REEL_IT_CONFIG",
  "IG_ACCESS_TOKEN",
  "IG_USER_ID",
  "YOUTUBE_CLIENT_ID",
  "YOUTUBE_CLIENT_SECRET",
  "YOUTUBE_REFRESH_TOKEN",
] as const;

const FAKE_SECRETS = {
  IG_ACCESS_TOKEN: "fake-ig-token-sentinel-9182",
  IG_USER_ID: "fake-ig-user-sentinel-7364",
  YOUTUBE_CLIENT_ID: "fake-yt-id-sentinel-5511",
  YOUTUBE_CLIENT_SECRET: "fake-yt-secret-sentinel-4422",
  YOUTUBE_REFRESH_TOKEN: "fake-yt-refresh-sentinel-3300",
} as const;

function withTempFixture(fn: (roots: PortalRoots) => void): void {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-it-portal-release-"));
  const savedEnv = new Map<string, string | undefined>();
  for (const key of RELEASE_ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  try {
    cpSync(fixtureRoot, tempRoot, { recursive: true });
    fn({
      projectRoot: tempRoot,
      contentRoot: join(tempRoot, "content"),
      repoRoot,
    });
  } finally {
    for (const key of RELEASE_ENV_KEYS) {
      const prev = savedEnv.get(key);
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function writeTempConfig(projectRoot: string, publish: Record<string, unknown>): void {
  writeFileSync(join(projectRoot, "reel-it.config.json"), JSON.stringify({ publish }, null, 2));
}

function writeTempEnv(projectRoot: string, entries: Record<string, string>): void {
  const lines = Object.entries(entries).map(([k, v]) => `${k}=${v}`);
  writeFileSync(join(projectRoot, ".env"), lines.join("\n") + "\n");
}

function assertNoSecretsLeaked(state: unknown): void {
  const serialized = JSON.stringify(state);
  for (const value of Object.values(FAKE_SECRETS)) {
    assert.ok(!serialized.includes(value), "release state must never expose secret values");
  }
}

test("readReleaseState allows all when approved, passed, rendered, enabled and credentials present; dry_run does not block", () => {
  withTempFixture((roots) => {
    writeTempEnv(roots.projectRoot, FAKE_SECRETS);
    writeTempConfig(roots.projectRoot, {
      enabled: ["instagram", "youtube"],
      dry_run: false,
      kill_switch: false,
    });

    const green = readReleaseState(roots, { approved: true, pipeline: "passed", render: true });
    assert.equal(green.dryRun, false);
    assert.equal(green.killSwitch, false);
    assert.deepEqual(green.credentials, { instagram: true, youtube: true });
    assert.deepEqual(green.allowed, { instagram: true, youtube: true, all: true });
    assert.deepEqual(green.blockers, { instagram: [], youtube: [], all: [] });
    assertNoSecretsLeaked(green);

    const detailGreen = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null);
    assert.ok(detailGreen);
    // The detail adds the reel-specific facts: the fixture's Instagram post is
    // already published, so only YouTube remains open.
    assert.deepEqual(detailGreen.release, readReleaseState(roots, {
      approved: true,
      pipeline: "passed",
      render: true,
      reelId: "demo-ready",
      published: { instagram: true, youtube: false },
    }));
    assert.deepEqual(detailGreen.release.missing, []);
    assert.equal(detailGreen.release.allowed.youtube, true);
    assert.equal(detailGreen.release.allowed.instagram, false);

    writeTempConfig(roots.projectRoot, {
      enabled: ["instagram", "youtube"],
      dry_run: true,
      kill_switch: false,
    });
    const dry = readReleaseState(roots, { approved: true, pipeline: "passed", render: true });
    assert.equal(dry.dryRun, true);
    assert.deepEqual(dry.allowed, { instagram: true, youtube: true, all: true });
    assert.deepEqual(dry.blockers, { instagram: [], youtube: [], all: [] });
    assertNoSecretsLeaked(dry);
  });
});

test("readReleaseState blocks unapproved, non-passed pipeline, and missing render via reel files", () => {
  withTempFixture((roots) => {
    writeTempEnv(roots.projectRoot, FAKE_SECRETS);
    writeTempConfig(roots.projectRoot, {
      enabled: ["instagram", "youtube"],
      dry_run: false,
      kill_switch: false,
    });

    const readyDir = join(roots.contentRoot, "reels", "demo-ready");

    // 1. Unapproved blocks all
    const publishPath = join(readyDir, "publish.json");
    const publishJson = JSON.parse(readFileSync(publishPath, "utf8")) as { approval: { approved: boolean } };
    publishJson.approval.approved = false;
    writeFileSync(publishPath, JSON.stringify(publishJson, null, 2));

    const unapproved = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null)?.release;
    assert.ok(unapproved);
    assert.equal(unapproved.approved, false);
    assert.deepEqual(unapproved.allowed, { instagram: false, youtube: false, all: false });
    assert.ok(unapproved.blockers.instagram.includes("reel is not approved"));
    assert.ok(unapproved.blockers.youtube.includes("reel is not approved"));
    assert.ok(unapproved.blockers.all.includes("Instagram: reel is not approved"));
    assert.ok(unapproved.blockers.all.includes("YouTube: reel is not approved"));
    assertNoSecretsLeaked(unapproved);

    // Restore approval, then set pipeline.overall != "passed"
    publishJson.approval.approved = true;
    writeFileSync(publishPath, JSON.stringify(publishJson, null, 2));
    const pipelinePath = join(readyDir, "pipeline.json");
    const pipelineJson = JSON.parse(readFileSync(pipelinePath, "utf8")) as { overall: string };
    pipelineJson.overall = "running";
    writeFileSync(pipelinePath, JSON.stringify(pipelineJson, null, 2));

    const notPassed = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null)?.release;
    assert.ok(notPassed);
    assert.equal(notPassed.pipeline, "running");
    assert.deepEqual(notPassed.allowed, { instagram: false, youtube: false, all: false });
    assert.ok(notPassed.blockers.instagram.includes("pipeline overall is running (must be passed)"));
    assert.ok(notPassed.blockers.youtube.includes("pipeline overall is running (must be passed)"));

    const missingPipeline = readReleaseState(roots, { approved: true, pipeline: null, render: true });
    assert.deepEqual(missingPipeline.allowed, { instagram: false, youtube: false, all: false });
    assert.ok(missingPipeline.blockers.instagram.includes("pipeline overall is missing (must be passed)"));

    // Restore pipeline.overall = "passed", then remove render mp4
    pipelineJson.overall = "passed";
    writeFileSync(pipelinePath, JSON.stringify(pipelineJson, null, 2));
    rmSync(join(readyDir, "reel.mp4"));

    const noRender = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null)?.release;
    assert.ok(noRender);
    assert.equal(noRender.render, false);
    assert.deepEqual(noRender.allowed, { instagram: false, youtube: false, all: false });
    assert.ok(noRender.blockers.instagram.includes("render mp4 is missing"));
    assert.ok(noRender.blockers.youtube.includes("render mp4 is missing"));
    assertNoSecretsLeaked(noRender);
  });
});

test("readReleaseState enforces kill_switch, publish.enabled subset, and missing credential key reporting without leaking values", () => {
  withTempFixture((roots) => {
    writeTempEnv(roots.projectRoot, FAKE_SECRETS);
    writeTempConfig(roots.projectRoot, {
      enabled: ["instagram", "youtube"],
      dry_run: false,
      kill_switch: true,
    });

    const killed = readReleaseState(roots, { approved: true, pipeline: "passed", render: true });
    assert.equal(killed.killSwitch, true);
    assert.deepEqual(killed.allowed, { instagram: false, youtube: false, all: false });
    assert.ok(killed.blockers.instagram.includes("publish.kill_switch is on"));
    assert.ok(killed.blockers.youtube.includes("publish.kill_switch is on"));
    assertNoSecretsLeaked(killed);

    // Only youtube enabled => instagram blocked AND all blocked, youtube allowed when creds present
    writeTempConfig(roots.projectRoot, {
      enabled: ["youtube"],
      dry_run: false,
      kill_switch: false,
    });
    const ytOnly = readReleaseState(roots, { approved: true, pipeline: "passed", render: true });
    assert.deepEqual(ytOnly.enabled, ["youtube"]);
    assert.deepEqual(ytOnly.allowed, { instagram: false, youtube: true, all: false });
    assert.deepEqual(ytOnly.blockers.youtube, []);
    assert.ok(ytOnly.blockers.instagram.includes("Instagram is not in publish.enabled"));
    assert.ok(ytOnly.blockers.all.includes("Instagram: Instagram is not in publish.enabled"));
    assertNoSecretsLeaked(ytOnly);

    // Partial credentials: only IG_ACCESS_TOKEN and YOUTUBE_CLIENT_ID set
    writeTempConfig(roots.projectRoot, {
      enabled: ["instagram", "youtube"],
      dry_run: false,
      kill_switch: false,
    });
    writeTempEnv(roots.projectRoot, {
      IG_ACCESS_TOKEN: FAKE_SECRETS.IG_ACCESS_TOKEN,
      YOUTUBE_CLIENT_ID: FAKE_SECRETS.YOUTUBE_CLIENT_ID,
    });
    const missingCreds = readReleaseState(roots, { approved: true, pipeline: "passed", render: true });
    assert.deepEqual(missingCreds.credentials, { instagram: false, youtube: false });
    assert.deepEqual(missingCreds.allowed, { instagram: false, youtube: false, all: false });
    assert.ok(missingCreds.blockers.instagram.includes("Instagram credentials are missing: IG_USER_ID"));
    assert.ok(
      missingCreds.blockers.youtube.includes(
        "YouTube credentials are missing: YOUTUBE_CLIENT_SECRET, YOUTUBE_REFRESH_TOKEN",
      ),
    );
    assertNoSecretsLeaked(missingCreds);
  });
});

const PUBLISHED_YOUTUBE = {
  status: "published",
  remote_id: "yt-demo-001",
  url: "https://youtube.com/shorts/yt-demo-001",
  published_at: "2026-12-11T11:30:00.000Z",
  error: null,
  attempts: 1,
  dry_run: false,
};

function markYoutubePublished(roots: PortalRoots): void {
  const path = join(roots.contentRoot, "reels", "demo-ready", "publish.json");
  const record = JSON.parse(readFileSync(path, "utf8")) as { targets: Record<string, unknown> };
  record.targets.youtube = PUBLISHED_YOUTUBE;
  writeFileSync(path, JSON.stringify(record, null, 2));
}

test("missing title, caption or cover disables publishing and is reported on summary and detail", () => {
  withTempFixture((roots) => {
    writeTempEnv(roots.projectRoot, FAKE_SECRETS);
    writeTempConfig(roots.projectRoot, { enabled: ["instagram", "youtube"], dry_run: false });
    const readyDir = join(roots.contentRoot, "reels", "demo-ready");
    const publishPath = join(readyDir, "publish.json");
    const record = JSON.parse(readFileSync(publishPath, "utf8")) as { targets: { instagram: { status: string } } };
    record.targets.instagram.status = "not_published";
    writeFileSync(publishPath, JSON.stringify(record, null, 2));

    const ok = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null);
    assert.ok(ok);
    assert.deepEqual(ok.release.missing, []);
    assert.deepEqual(ok.summary.missing, []);
    assert.equal(ok.release.allowed.all, true);

    rmSync(join(readyDir, "cover.png"));
    writeFileSync(join(readyDir, "caption.txt"), "   \n");
    const script = JSON.parse(readFileSync(join(readyDir, "script.json"), "utf8")) as { meta: Record<string, unknown> };
    for (const key of Object.keys(script.meta)) if (key.startsWith("title")) delete script.meta[key];
    writeFileSync(join(readyDir, "script.json"), JSON.stringify(script));

    const bad = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null);
    assert.ok(bad);
    assert.deepEqual(bad.release.missing, ["title", "caption", "cover"]);
    assert.deepEqual(bad.summary.missing, ["title", "caption", "cover"]);
    assert.deepEqual(bad.release.allowed, { instagram: false, youtube: false, all: false });
    assert.ok(bad.release.blockers.youtube.includes("missing required: title, caption, cover"));
    assert.ok(bad.release.blockers.all.includes("Instagram: missing required: title, caption, cover"));

    // publish.require can relax the gate.
    writeTempConfig(roots.projectRoot, { enabled: ["instagram", "youtube"], dry_run: false, require: [] });
    const relaxed = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null);
    assert.deepEqual(relaxed?.release.missing, []);
  });
});

test("update and replace are only allowed for a published YouTube video with the required items", () => {
  withTempFixture((roots) => {
    writeTempEnv(roots.projectRoot, FAKE_SECRETS);
    writeTempConfig(roots.projectRoot, { enabled: ["instagram", "youtube"], dry_run: false });

    const before = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null);
    assert.equal(before?.release.update.allowed, false);
    assert.ok(before?.release.update.blockers.includes("YouTube video is not published yet"));
    assert.equal(before?.release.replace.allowed, false);

    markYoutubePublished(roots);
    const published = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null);
    assert.equal(published?.release.update.allowed, true);
    assert.equal(published?.release.replace.allowed, true);
    assert.equal(published?.release.allowed.youtube, false);
    assert.ok(published?.release.blockers.youtube.some((reason) => reason.includes("already published")));
    assertNoSecretsLeaked(published?.release);

    rmSync(join(roots.contentRoot, "reels", "demo-ready", "cover.png"));
    const noCover = readReelDetail(roots, "demo-ready", { available: true, reason: null }, null);
    assert.equal(noCover?.release.update.allowed, false);
    assert.ok(noCover?.release.update.blockers.includes("missing required: cover"));
  });
});

async function withTempPortal(fn: (base: string, roots: PortalRoots) => Promise<void>): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), "reel-it-portal-routes-"));
  cpSync(fixtureRoot, tempRoot, { recursive: true });
  const roots: PortalRoots = { projectRoot: tempRoot, contentRoot: join(tempRoot, "content"), repoRoot };
  // dry_run keeps the real CLI from touching the network even if a flag is lost.
  writeTempConfig(tempRoot, { enabled: ["instagram", "youtube"], dry_run: true });
  markYoutubePublished(roots);
  const temp = createPortalServer({ projectRoot: tempRoot, contentRoot: roots.contentRoot, port: 0, token });
  await new Promise<void>((resolvePromise, reject) => {
    temp.server.once("error", reject);
    temp.server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  try {
    await fn(`http://127.0.0.1:${(temp.server.address() as AddressInfo).port}`, roots);
  } finally {
    await new Promise<void>((resolvePromise) => {
      temp.server.close(() => resolvePromise());
      temp.server.closeAllConnections();
    });
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

function post(base: string, path: string, body: unknown, withToken = true): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(withToken ? { "x-portal-token": token } : {}) },
    body: JSON.stringify(body),
  });
}

test("POST update runs the CLI update (dry run) and is token protected", async (t) => {
  if (!publisherAvailable()) return t.skip("publisher CLI not installed");
  await withTempPortal(async (tempBase, roots) => {
    assert.equal((await post(tempBase, "/api/reels/demo-ready/update", { dryRun: true }, false)).status, 401);
    const bad = await post(tempBase, "/api/reels/demo-ready/update", { target: "instagram" });
    assert.equal(bad.status, 400);

    const res = await post(tempBase, "/api/reels/demo-ready/update", { target: "youtube", dryRun: true });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { ok: boolean; code: number; stdout: string };
    assert.equal(out.ok, true);
    assert.equal(out.code, 0);
    assert.match(out.stdout, /part=snippet/);
    assert.match(out.stdout, /thumbnails\/set\?videoId=yt-demo-001/);
    const record = JSON.parse(readFileSync(join(roots.contentRoot, "reels", "demo-ready", "publish.json"), "utf8"));
    assert.equal(record.targets.youtube.remote_id, "yt-demo-001");
  });
});

test("POST replace needs the token and an explicit confirm, then runs publish --replace (dry run)", async (t) => {
  if (!publisherAvailable()) return t.skip("publisher CLI not installed");
  await withTempPortal(async (tempBase, roots) => {
    assert.equal((await post(tempBase, "/api/reels/demo-ready/replace", { confirm: true, dryRun: true }, false)).status, 401);
    const noConfirm = await post(tempBase, "/api/reels/demo-ready/replace", { dryRun: true });
    assert.equal(noConfirm.status, 400);
    assert.equal(((await noConfirm.json()) as { error: string }).error, "confirm_required");
    assert.equal((await post(tempBase, "/api/reels/demo-ready/replace", { confirm: true, target: "instagram" })).status, 400);

    const res = await post(tempBase, "/api/reels/demo-ready/replace", { confirm: true, dryRun: true });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { ok: boolean; stdout: string };
    assert.equal(out.ok, true);
    assert.match(out.stdout, /DELETE https:\/\/www\.googleapis\.com\/youtube\/v3\/videos\?id=yt-demo-001/);
    const record = JSON.parse(readFileSync(join(roots.contentRoot, "reels", "demo-ready", "publish.json"), "utf8"));
    assert.equal(record.targets.youtube.remote_id, "yt-demo-001");
  });
});

test("the frontend wires the missing note, disabled buttons and the update/replace actions", () => {
  const source = readFileSync(join(repoRoot, "portal", "public", "app.js"), "utf8");
  assert.match(source, /`Missing: \$\{missing\.join\(', '\)\}`/);
  assert.match(source, /Update title\/description\/thumbnail/);
  assert.match(source, /Re-upload \(replace\)/);
  assert.match(source, /window\.confirm\(confirmText\(id\)\)/);
  assert.match(source, /\/\$\{key\}`/);
});

test("POST reject without token is 401; wrong token is 403; with token sets rejected state", async () => {
  await withTempPortal(async (tempBase, roots) => {
    const reelId = "demo-ready";
    // No token
    const noToken = await post(tempBase, `/api/reels/${reelId}/reject`, { reason: "bad" }, false);
    assert.equal(noToken.status, 401);
    // Wrong token
    const wrongRes = await fetch(`${tempBase}/api/reels/${reelId}/reject`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-portal-token": "wrong" },
      body: JSON.stringify({ reason: "bad" }),
    });
    assert.equal(wrongRes.status, 403);

    // With token + reason
    const res = await post(tempBase, `/api/reels/${reelId}/reject`, { reason: "not ready" });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; approval: { state: string; reason: string } };
    assert.equal(body.ok, true);
    assert.equal(body.approval.state, "rejected");
    assert.equal(body.approval.reason, "not ready");

    // Verify publish.json updated
    const publishPath = join(roots.contentRoot, "reels", reelId, "publish.json");
    const record = JSON.parse(readFileSync(publishPath, "utf8"));
    assert.equal(record.approval.state, "rejected");
    assert.equal(record.approval.reason, "not ready");
    assert.equal(record.approval.approved, false);

    // Verify detail shows rejected
    const detailRes = await fetch(`${tempBase}/api/reels/${reelId}`);
    assert.equal(detailRes.status, 200, `detail fetch failed: ${detailRes.status}`);
    const detail = (await detailRes.json()) as {
      summary: { approval?: { state: string; approved: boolean } };
      release?: { blockers: { instagram: string[]; youtube: string[]; all: string[] }; allowed: { instagram: boolean; youtube: boolean; all: boolean } };
    };
    assert.ok(detail.summary?.approval, "detail.summary.approval is missing");
    assert.equal(detail.summary.approval!.state, "rejected");
    assert.equal(detail.summary.approval!.approved, false);
    // Release gate may or may not be present depending on config; if present, verify it blocks
    if (detail.release) {
      assert.equal(detail.release.allowed.instagram, false);
      assert.equal(detail.release.allowed.youtube, false);
      assert.ok(detail.release.blockers.instagram.some((b) => b.includes("reel is not approved")));
    }
  });
});

test("POST request-changes without note is 400; with note sets changes_requested state", async () => {
  await withTempPortal(async (tempBase, roots) => {
    const reelId = "demo-ready";

    // Missing note
    const noNote = await post(tempBase, `/api/reels/${reelId}/request-changes`, {});
    assert.equal(noNote.status, 400);
    assert.equal(((await noNote.json()) as { error: string }).error, "bad_note");

    // With note
    const res = await post(tempBase, `/api/reels/${reelId}/request-changes`, { note: "fix the hook" });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; approval: { state: string; note: string } };
    assert.equal(body.ok, true);
    assert.equal(body.approval.state, "changes_requested");
    assert.equal(body.approval.note, "fix the hook");

    // Verify publish.json updated
    const publishPath = join(roots.contentRoot, "reels", reelId, "publish.json");
    const record = JSON.parse(readFileSync(publishPath, "utf8"));
    assert.equal(record.approval.state, "changes_requested");
    assert.equal(record.approval.note, "fix the hook");
    assert.equal(record.approval.approved, false);

    // Verify release gate blocks it
    const detailRes = await fetch(`${tempBase}/api/reels/${reelId}`);
    const detail = (await detailRes.json()) as { release: { blockers: { instagram: string[]; youtube: string[]; all: string[] }; allowed: { instagram: boolean; youtube: boolean; all: boolean } } };
    assert.equal(detail.release.allowed.instagram, false);
    assert.equal(detail.release.allowed.youtube, false);
    assert.ok(detail.release.blockers.instagram.some((b) => b.includes("reel is not approved")));
  });
});

test("rejected reel is blocked from publish by release gate (detail shows blockers)", async () => {
  await withTempPortal(async (tempBase, roots) => {
    const reelId = "demo-ready";

    // First reject the reel
    await post(tempBase, `/api/reels/${reelId}/reject`, { reason: "needs work" });

    // Check detail endpoint shows release blockers
    const detailRes = await fetch(`${tempBase}/api/reels/${reelId}`);
    const detail = (await detailRes.json()) as { release: { blockers: { instagram: string[]; youtube: string[]; all: string[] }; allowed: { instagram: boolean; youtube: boolean; all: boolean } } };
    assert.equal(detail.release.allowed.instagram, false);
    assert.equal(detail.release.allowed.youtube, false);
    assert.ok(detail.release.blockers.instagram.some((b) => b.includes("reel is not approved")));
  });
});

test("changes-requested reel is blocked from publish by release gate (detail shows blockers)", async () => {
  await withTempPortal(async (tempBase, roots) => {
    const reelId = "demo-ready";

    // First request changes
    await post(tempBase, `/api/reels/${reelId}/request-changes`, { note: "fix the hook" });

    // Check detail endpoint shows release blockers
    const detailRes = await fetch(`${tempBase}/api/reels/${reelId}`);
    const detail = (await detailRes.json()) as { release: { blockers: { instagram: string[]; youtube: string[]; all: string[] }; allowed: { instagram: boolean; youtube: boolean; all: boolean } } };
    assert.equal(detail.release.allowed.instagram, false);
    assert.equal(detail.release.allowed.youtube, false);
    assert.ok(detail.release.blockers.instagram.some((b) => b.includes("reel is not approved")));
  });
});

test("--token-file creates file with 0600, reuses token, enforces 0600 on existing", async () => {
  const tempDir = mkdtempSync(join(tmpdir(), "reel-it-token-file-"));
  try {
    const tokenFile = join(tempDir, "portal-token.txt");
    const tempRoot = mkdtempSync(join(tmpdir(), "reel-it-portal-token-test-"));
    cpSync(fixtureRoot, tempRoot, { recursive: true });
    writeTempConfig(tempRoot, { enabled: ["instagram", "youtube"], dry_run: true });

    // First server creates the token file
    const server1 = createPortalServer({ projectRoot: tempRoot, contentRoot: join(tempRoot, "content"), port: 0, tokenFile });
    await new Promise<void>((resolvePromise, reject) => {
      server1.server.once("error", reject);
      server1.server.listen(0, "127.0.0.1", () => resolvePromise());
    });
    const token1 = server1.token;
    await new Promise<void>((resolvePromise) => {
      server1.server.close(() => resolvePromise());
      server1.server.closeAllConnections();
    });

    // Verify file exists with 0600
    const stat1 = statSync(tokenFile);
    assert.equal(stat1.mode & 0o777, 0o600);
    const content1 = readFileSync(tokenFile, "utf8").trim();
    assert.equal(content1, token1);

    // Second server reuses the same token
    const server2 = createPortalServer({ projectRoot: tempRoot, contentRoot: join(tempRoot, "content"), port: 0, tokenFile });
    assert.equal(server2.token, token1);
    await new Promise<void>((resolvePromise) => {
      server2.server.close(() => resolvePromise());
      server2.server.closeAllConnections();
    });

    // Pre-existing file with wider permissions gets enforced to 0600
    chmodSync(tokenFile, 0o644);
    const server3 = createPortalServer({ projectRoot: tempRoot, contentRoot: join(tempRoot, "content"), port: 0, tokenFile });
    const stat3 = statSync(tokenFile);
    assert.equal(stat3.mode & 0o777, 0o600);
    await new Promise<void>((resolvePromise) => {
      server3.server.close(() => resolvePromise());
      server3.server.closeAllConnections();
    });

    rmSync(tempRoot, { recursive: true, force: true });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test("the frontend wires reject/request-changes POST paths and sticky action bar", () => {
  const source = readFileSync(join(repoRoot, "portal", "public", "app.js"), "utf8");
  // Reject endpoint
  assert.match(source, /\/api\/reels\/\$\{encodeURIComponent\(id\)\}\/reject/);
  // Request-changes endpoint
  assert.match(source, /\/api\/reels\/\$\{encodeURIComponent\(id\)\}\/request-changes/);
  // Sticky action bar elements
  assert.match(source, /sticky-action-bar/);
  assert.match(source, /stickyApprove|stickyReject|stickyFeedback|stickyPublish/);
  // startReject and startRequestChanges functions
  assert.match(source, /function startReject/);
  assert.match(source, /function startRequestChanges/);
  // updateStickyActionBar function
  assert.match(source, /function updateStickyActionBar/);
});
