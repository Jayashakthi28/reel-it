// Portal Models page: the /api/models response is built from the fixture ledger
// and carries per-stage recommendations plus per-model quality/time/cost rows.
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import type { AddressInfo } from "node:net";
import { createPortalServer, type Portal } from "../server.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureRoot = join(here, "fixture");

let portal: Portal;
let base = "";

before(async () => {
  portal = createPortalServer({ projectRoot: fixtureRoot, contentRoot: join(fixtureRoot, "content"), port: 0, token: "test-token" });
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

test("GET /api/models returns stage x model rows and recommendations", async () => {
  const response = await fetch(`${base}/api/models`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get("cache-control") ?? "", /no-store/);
  const page = (await response.json()) as {
    min_n: number;
    weights: { quality: number; time: number; cost: number };
    totals: { records: number; stages: number };
    stages: Array<{
      stage: string;
      recommended: string | null;
      alternatives: string[];
      rows: Array<{ model: string; attempts: number; cost_usd?: unknown; cost_per_pass_usd: number | null; composite: number }>;
    }>;
  };
  assert.ok(page.totals.records > 0);
  assert.ok(page.min_n >= 1);
  assert.ok(page.weights.quality > 0);
  assert.ok(page.stages.length > 0);
  const s4 = page.stages.find((s) => s.stage === "S4");
  assert.ok(s4, "fixture has S4 runs");
  assert.ok(s4!.rows.some((r) => r.model === "model-a"));
  for (const row of s4!.rows) {
    assert.ok(Number.isFinite(row.composite));
    assert.ok(row.attempts >= 1);
  }
});

test("unknown routes still 404 and the page is tokenless read-only", async () => {
  assert.equal((await fetch(`${base}/api/model`)).status, 404);
  const post = await fetch(`${base}/api/models`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(post.status, 401, "POSTs are token-gated before routing");
});
