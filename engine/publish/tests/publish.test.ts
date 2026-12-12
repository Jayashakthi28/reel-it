// Publisher tests: mocked HTTP only. No real network call is made anywhere.
//
// Mostly integration-style: a temp project with a reel, publish.json,
// pipeline.json and a fake fetch. A couple of unit tests cover redaction,
// host allowlisting, title truncation, config validation and the CLI.
import assert from "node:assert/strict";
import { execFile, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { normalizePublishConfig } from "../config.ts";
import { startPublishTunnel, type TunnelSpawner } from "../publish-tunnel.ts";
import { upsertEnvFile } from "../env.ts";
import {
  HttpClient, INSTAGRAM_FACEBOOK_LOGIN_HOSTS, INSTAGRAM_HOSTS, instagramGraphBase, instagramHosts, redact, scrubError,
} from "../http.ts";
import { refreshInstagramToken } from "../instagram.ts";
import { resolveRoots } from "../../pipeline/paths.ts";
import { PublishRunner } from "../runner.ts";
import { auditPathOf, readPublishRecord } from "../store.ts";
import { DEFAULT_COVER_TUNNEL_URL_REGEX, emptyPublishRecord } from "../types.ts";
import { buildYouTubeAuthUrl, classifyYouTubeCallback, YOUTUBE_DEVICE_GRANT_TYPE, YOUTUBE_DEVICE_SCOPE, youtubeTitle } from "../youtube.ts";

const execFileAsync = promisify(execFile);
const cliPath = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.ts");
const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("FAKE-PNG-BODY")]);
const FIXED_NOW = new Date("2026-12-11T12:00:00.000Z");

interface Fixture {
  root: string;
  contentRoot: string;
  reelId: string;
  reelDir: string;
}

interface FixtureOptions {
  publish?: Record<string, unknown>;
  config?: Record<string, unknown>;
  approved?: boolean;
  pipeline?: string | null;
  render?: boolean;
  cover?: boolean;
  title?: string;
  caption?: string;
  captionInstagram?: string;
  captionYoutube?: string;
  env?: Record<string, string>;
  record?: (record: ReturnType<typeof emptyPublishRecord>) => void;
}

function fixture(opts: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "reel-it-publish-"));
  const contentRoot = join(root, "content");
  const reelId = "demo-reel";
  const reelDir = join(contentRoot, "reels", reelId);
  mkdirSync(reelDir, { recursive: true });
  writeFileSync(join(reelDir, "script.json"), JSON.stringify({
    meta: { title_en: opts.title ?? "A demo reel title", title_es: "" },
  }));
  writeFileSync(join(reelDir, "caption.txt"), opts.caption ?? "A caption for the reel");
  if (opts.captionInstagram !== undefined) {
    writeFileSync(join(reelDir, "caption.instagram.txt"), opts.captionInstagram);
  }
  if (opts.captionYoutube !== undefined) {
    writeFileSync(join(reelDir, "caption.youtube.txt"), opts.captionYoutube);
  }
  if (opts.render !== false) writeFileSync(join(reelDir, "reel.mp4"), Buffer.from("FAKE-MP4-BYTES"));
  if (opts.cover !== false) writeFileSync(join(reelDir, "cover.png"), PNG_BYTES);
  const pipeline = opts.pipeline === null ? null : (opts.pipeline ?? "passed");
  if (pipeline !== null) writeFileSync(join(reelDir, "pipeline.json"), JSON.stringify({ overall: pipeline }));

  const record = emptyPublishRecord(reelId);
  if (opts.approved) {
    record.approval = { approved: true, approved_at: "2026-12-01T00:00:00.000Z", note: null };
  }
  opts.record?.(record);
  writeFileSync(join(reelDir, "publish.json"), JSON.stringify(record, null, 2) + "\n");

  const publish = {
    enabled: ["instagram", "youtube"],
    dry_run: false,
    ...(opts.publish ?? {}),
  };
  writeFileSync(
    join(root, "reel-it.config.json"),
    JSON.stringify({ ...(opts.config ?? {}), publish }, null, 2),
  );
  if (opts.env) {
    writeFileSync(
      join(root, ".env"),
      Object.entries(opts.env).map(([key, value]) => `${key}=${value}`).join("\n") + "\n",
    );
  }
  return { root, contentRoot, reelId, reelDir };
}

function runner(
  f: Fixture,
  fetchImpl?: typeof fetch,
  opts: {
    publish?: Record<string, unknown>;
    log?: string[];
    rendersDir?: string;
    sleep?: (ms: number) => Promise<void>;
    now?: () => Date;
    spawnTunnel?: TunnelSpawner;
    spawnTranscode?: TunnelSpawner;
    probeFetch?: typeof fetch;
  } = {},
): PublishRunner {
  const roots = resolveRoots({ projectRoot: f.root, pluginRoot: f.root, contentRoot: f.contentRoot });
  const config = normalizePublishConfig({
    enabled: ["instagram", "youtube"],
    dry_run: false,
    ...(opts.publish ?? {}),
  });
  return new PublishRunner({
    roots,
    config,
    rendersDir: opts.rendersDir,
    fetchImpl,
    log: (line) => opts.log?.push(line),
    sleep: opts.sleep ?? (async () => {}),
    now: opts.now ?? (() => FIXED_NOW),
    spawnTunnel: opts.spawnTunnel,
    spawnTranscode: opts.spawnTranscode,
    probeFetch: opts.probeFetch,
  });
}

interface HttpCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Route = (url: string, init: RequestInit) => Response | Promise<Response> | null;

function fakeHttp(routes: Route[]): { fetchImpl: typeof fetch; calls: HttpCall[] } {
  const calls: HttpCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = String(init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init.headers).forEach((value, key) => { headers[key] = value; });
    calls.push({ url, method, headers, body: init.body });
    for (const route of routes) {
      const response = await route(url, init);
      if (response) return response;
    }
    throw new Error(`unexpected HTTP call: ${method} ${url}`);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function route(method: string, pattern: RegExp, handler: Route): Route {
  return (url, init) => {
    if (String(init.method ?? "GET").toUpperCase() !== method) return null;
    return pattern.test(url) ? handler(url, init) : null;
  };
}

function bodyText(body: unknown): string {
  if (typeof body === "string") return body;
  if (body instanceof Uint8Array) return Buffer.from(body).toString("utf8");
  return "";
}

function auditLines(f: Fixture): Array<Record<string, unknown>> {
  const path = auditPathOf(f.contentRoot);
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

const IG_ENV = { IG_ACCESS_TOKEN: "SECRET-IG-TOKEN-12345", IG_USER_ID: "17841400000000000" };
const YT_ENV = {
  YOUTUBE_CLIENT_ID: "client-id.apps.googleusercontent.com",
  YOUTUBE_CLIENT_SECRET: "SECRET-YT-CLIENT-12345",
  YOUTUBE_REFRESH_TOKEN: "SECRET-YT-REFRESH-12345",
};

const YT_CLIENT_ENV = {
  YOUTUBE_CLIENT_ID: "client-id.apps.googleusercontent.com",
  YOUTUBE_CLIENT_SECRET: "SECRET-YT-CLIENT-12345",
};

function deviceCodeRoute(overrides: Record<string, unknown> = {}): Route {
  return route("POST", /^https:\/\/oauth2\.googleapis\.com\/device\/code$/, () => json({
    device_code: "device-code-123",
    user_code: "ABCD-EFGH",
    verification_url: "https://www.google.com/device",
    expires_in: 1800,
    interval: 5,
    ...overrides,
  }));
}

/** Answer successive token polls from a fixed list (the last one repeats). */
function tokenSequence(responses: Array<{ body: unknown; status?: number }>): Route {
  let index = 0;
  return route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => {
    const item = responses[Math.min(index, responses.length - 1)];
    index += 1;
    return json(item.body, item.status ?? 200);
  });
}

function channelRoute(title = "Demo Channel", status = 200): Route {
  return route("GET", /^https:\/\/www\.googleapis\.com\/youtube\/v3\/channels\?part=snippet&mine=true$/, () => (
    status === 200 ? json({ items: [{ snippet: { title } }] }) : json({ error: "channel unavailable" }, status)
  ));
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the loopback authorization URL");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Keep a pending flow from stalling the whole run if a test assertion fails. */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function instagramRoutes(opts: {
  quota?: { usage: number; total: number };
  poll?: "FINISHED" | "ERROR";
  permalink?: "ok" | "fail";
  rupload?: unknown;
  extra?: Route[];
} = {}) {
  const quota = opts.quota ?? { usage: 2, total: 50 };
  let polls = 0;
  return [
    route("GET", /\/content_publishing_limit\?fields=quota_usage,config$/, () => json({
      data: [{ quota_usage: quota.usage, config: { quota_total: quota.total } }],
    })),
    route("POST", /\/media_publish$/, () => json({ id: "media-1" })),
    route("POST", /\/media$/, () => json({ id: "container-1" })),
    route("POST", /^https:\/\/rupload\.facebook\.com\/ig-api-upload\/v23\.0\/container-1$/, () => json(
      opts.rupload ?? { success: true },
    )),
    route("GET", /\/container-1\?fields=status_code,status$/, () => {
      polls += 1;
      if (opts.poll === "ERROR") {
        return json({ status_code: "ERROR", status: "upstream said SECRET-IG-TOKEN-12345" });
      }
      return json({ status_code: polls === 1 ? "PROCESSING" : "FINISHED", status: "ok" });
    }),
    route("GET", /\/media-1\?fields=permalink$/, () => (
      opts.permalink === "fail"
        ? json({ error: "permalink unavailable" }, 500)
        : json({ permalink: "https://www.instagram.com/reel/abc/" })
    )),
    ...(opts.extra ?? []),
  ];
}

async function runCli(f: Fixture, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      "--experimental-strip-types", cliPath, ...args,
      "--content-root", f.contentRoot, "--project-root", f.root,
    ]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number; stdout?: string; stderr?: string };
    return {
      code: typeof failure.code === "number" ? failure.code : 1,
      stdout: failure.stdout ?? "",
      stderr: failure.stderr ?? "",
    };
  }
}

test("Instagram: container -> rupload -> poll -> publish records a published reel", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const code = await runner(f, fetchImpl).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);

  const quota = calls.find((call) => call.url.includes("/content_publishing_limit"));
  assert.ok(quota, "quota pre-flight call exists");
  assert.equal(quota.headers.authorization, "Bearer SECRET-IG-TOKEN-12345");

  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.ok(container, "container create call exists");
  const form = new URLSearchParams(bodyText(container.body));
  assert.equal(form.get("media_type"), "REELS");
  assert.equal(form.get("upload_type"), "resumable");
  assert.equal(form.get("caption"), "A caption for the reel");
  assert.equal(form.get("share_to_feed"), "true");
  assert.equal(form.get("thumb_offset"), "0");

  const upload = calls.find((call) => call.url.includes("rupload.facebook.com"));
  assert.ok(upload, "resumable upload call exists");
  assert.equal(upload.headers.authorization, "OAuth SECRET-IG-TOKEN-12345");
  assert.equal(upload.headers.offset, "0");
  assert.equal(upload.headers.file_size, String(Buffer.byteLength("FAKE-MP4-BYTES")));

  const publish = calls.find((call) => call.url.endsWith("/media_publish"));
  assert.ok(publish, "media_publish call exists");
  assert.equal(new URLSearchParams(bodyText(publish.body)).get("creation_id"), "container-1");

  const polls = calls.filter((call) => call.url.includes("/container-1?fields=status_code,status"));
  assert.equal(polls.length, 2);
  for (const poll of polls) assert.equal(poll.headers.authorization, "Bearer SECRET-IG-TOKEN-12345");

  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.ok(record);
  assert.equal(record.targets.instagram.status, "published");
  assert.equal(record.targets.instagram.remote_id, "media-1");
  assert.equal(record.targets.instagram.url, "https://www.instagram.com/reel/abc/");
  assert.equal(record.targets.instagram.published_at, FIXED_NOW.toISOString());
  assert.equal(record.targets.instagram.attempts, 1);
  assert.equal(record.targets.instagram.dry_run, false);
  assert.equal(auditLines(f).at(-1)?.result, "published");
});

test("Instagram: caption.instagram.txt wins over caption.txt", async (t) => {
  const f = fixture({
    approved: true,
    env: IG_ENV,
    caption: "A generic caption",
    captionInstagram: "A different Instagram hook\n#FarmTips #SoilHealth #Compost",
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  assert.equal(await runner(f, fetchImpl).publish(f.reelId, { target: "instagram" }), 0);
  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.ok(container);
  assert.equal(
    new URLSearchParams(bodyText(container.body)).get("caption"),
    "A different Instagram hook\n#FarmTips #SoilHealth #Compost",
  );
});

test("YouTube: caption.youtube.txt wins over caption.txt", async (t) => {
  const f = fixture({
    approved: true,
    env: YT_ENV,
    title: "A short demo title",
    caption: "A generic caption",
    captionYoutube: "The YouTube hook in the first hundred characters\n#Shorts #FarmTips #SoilHealth",
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => new Response("", {
      status: 200,
      headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc" },
    })),
    route("PUT", /upload_id=abc$/, () => json({ id: "vid-1" }, 201)),
  ]);
  const code = await runner(f, fetchImpl, { publish: { youtube: { set_thumbnail: false } } })
    .publish(f.reelId, { target: "youtube" });
  assert.equal(code, 0);
  const init = calls.find((call) => call.method === "POST" && call.url.includes("/upload/youtube/v3/videos?"));
  assert.ok(init);
  const payload = JSON.parse(bodyText(init.body)) as { snippet: { title: string; description: string } };
  assert.equal(payload.snippet.title, "A short demo title #Shorts");
  assert.equal(
    payload.snippet.description,
    "The YouTube hook in the first hundred characters\n#Shorts #FarmTips #SoilHealth",
  );
});

test("Instagram: a poll ERROR marks the target failed and redacts the token", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl } = fakeHttp(instagramRoutes({ poll: "ERROR" }));
  const code = await runner(f, fetchImpl, { log: logs }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 1);

  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.ok(record);
  assert.equal(record.targets.instagram.status, "failed");
  assert.equal(record.targets.instagram.attempts, 1);
  assert.ok(record.targets.instagram.error?.includes("[REDACTED]"));
  assert.ok(!record.targets.instagram.error?.includes("SECRET-IG-TOKEN-12345"));

  const audit = readFileSync(auditPathOf(f.contentRoot), "utf8");
  assert.ok(audit.includes('"result":"failed"'));
  assert.ok(!audit.includes("SECRET-IG-TOKEN-12345"));
  assert.ok(!logs.join("\n").includes("SECRET-IG-TOKEN-12345"));
});

test("Instagram: an exhausted publishing limit refuses before any container is created", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const before = readFileSync(join(f.reelDir, "publish.json"), "utf8");
  const { fetchImpl, calls } = fakeHttp(instagramRoutes({ quota: { usage: 50, total: 50 } }));
  const code = await runner(f, fetchImpl).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 3);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].url.includes("/content_publishing_limit"));

  assert.equal(readFileSync(join(f.reelDir, "publish.json"), "utf8"), before);
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.ok(record);
  assert.equal(record.targets.instagram.status, "not_published");
  assert.equal(record.targets.instagram.attempts, 0);
  assert.equal(record.targets.instagram.error, null);
  assert.equal(record.targets.instagram.dry_run, false);
  assert.equal(auditLines(f).at(-1)?.result, "refused");
});

test("Instagram: a quota refusal leaves an already-published outcome untouched", async (t) => {
  const publishedAt = "2026-12-02T10:00:00.000Z";
  const f = fixture({
    approved: true,
    env: IG_ENV,
    record: (record) => {
      record.targets.instagram = {
        status: "published",
        remote_id: "old-media",
        url: "https://www.instagram.com/reel/old/",
        published_at: publishedAt,
        error: null,
        attempts: 1,
        dry_run: false,
      };
    },
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const before = readFileSync(join(f.reelDir, "publish.json"), "utf8");
  const { fetchImpl } = fakeHttp(instagramRoutes({ quota: { usage: 50, total: 50 } }));
  const code = await runner(f, fetchImpl).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 3);
  assert.equal(readFileSync(join(f.reelDir, "publish.json"), "utf8"), before);
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.deepEqual(record?.targets.instagram, {
    status: "published",
    remote_id: "old-media",
    url: "https://www.instagram.com/reel/old/",
    published_at: publishedAt,
    error: null,
    attempts: 1,
    dry_run: false,
    scheduled_for: null,
    history: [],
  });
});

test("Instagram: a failed permalink read still records the publish with url null", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl } = fakeHttp(instagramRoutes({ permalink: "fail" }));
  const code = await runner(f, fetchImpl, { log: logs }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "published");
  assert.equal(record?.targets.instagram.remote_id, "media-1");
  assert.equal(record?.targets.instagram.url, null);
  assert.ok(logs.join("\n").includes("could not read the Instagram permalink"));
});

test("Instagram: rupload debug_info is a warning, not a failure", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl } = fakeHttp(instagramRoutes({
    rupload: { debug_info: { retriable: false, message: "upload warning" } },
  }));
  const code = await runner(f, fetchImpl, { log: logs }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.instagram.status, "published");
  assert.ok(logs.join("\n").includes("debug_info"));
});

// ---- cover_mode "cover_url": the cover through a short-lived public tunnel ----

const COVER_URL_PUBLISH = {
  instagram: {
    cover_mode: "cover_url",
    cover_tunnel: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
  },
};

const VIDEO_URL_PUBLISH = {
  instagram: {
    upload_mode: "video_url",
    cover_mode: "cover_url",
    cover_tunnel: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
    cover_tunnel_warmup_ms: 0,
  },
};

/** Instagram routes for video_url mode: container -> poll -> publish (no rupload). */
function videoUrlRoutes(opts: { poll?: "FINISHED" | "ERROR"; pollStatus?: string; stuck?: boolean } = {}): Route[] {
  let polls = 0;
  return [
    route("GET", /\/content_publishing_limit\?fields=quota_usage,config$/, () => json({
      data: [{ quota_usage: 2, config: { quota_total: 50 } }],
    })),
    route("POST", /\/media$/, () => json({ id: "container-1" })),
    route("GET", /\/container-1\?fields=status_code,status$/, () => {
      polls += 1;
      if (opts.poll === "ERROR") {
        return json({ status_code: "ERROR", status: opts.pollStatus ?? "upstream said SECRET-IG-TOKEN-12345" });
      }
      if (opts.stuck) return json({ status_code: "PROCESSING", status: "ok" });
      return json({ status_code: polls === 1 ? "PROCESSING" : "FINISHED", status: "ok" });
    }),
    route("POST", /\/media_publish$/, () => json({ id: "media-1" })),
    route("GET", /\/media-1\?fields=permalink$/, () => json({ permalink: "https://www.instagram.com/reel/abc/" })),
  ];
}

const SUBCODE_2207052 = {
  error: {
    message: "Media download has failed. The media URI doesn't meet our requirements",
    type: "OAuthException",
    code: 9004,
    error_subcode: 2207052,
  },
};

/** A probe fetch that always reports the public URL ready. */
function okProbe(contentType = "image/png"): typeof fetch {
  return (async () => new Response("image", { status: 200, headers: { "content-type": contentType } })) as typeof fetch;
}

/** A probe fetch that answers with the content-type matching the probed file. */
function multiProbe(): typeof fetch {
  return (async (input: string | URL | Request) => {
    const type = String(input).endsWith(".mp4") ? "video/mp4" : "image/png";
    return new Response("media", { status: 200, headers: { "content-type": type } });
  }) as typeof fetch;
}

/** A transcode-style process double: writes nothing, exits with `code`. */
function fakeExitChild(code: number, stderr = ""): ChildProcess {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    signalCode: null;
    kill(): boolean;
  };
  const stdout = new PassThrough();
  const stderrStream = new PassThrough();
  Object.assign(child, {
    stdout,
    stderr: stderrStream,
    killed: false,
    exitCode: code,
    signalCode: null,
    kill: () => {
      child.killed = true;
      return true;
    },
  });
  queueMicrotask(() => {
    if (stderr) stderrStream.write(stderr);
    child.emit("exit", code, null);
  });
  return child;
}

/** Instagram routes with a stateful POST /media (for cover retry tests). */
function coverRetryRoutes(mediaPost: Route): Route[] {
  return [
    route("GET", /\/content_publishing_limit\?fields=quota_usage,config$/, () => json({
      data: [{ quota_usage: 2, config: { quota_total: 50 } }],
    })),
    route("POST", /\/media$/, mediaPost),
    route("POST", /^https:\/\/rupload\.facebook\.com\/ig-api-upload\/v23\.0\/container-1$/, () => json({ success: true })),
    route("GET", /\/container-1\?fields=status_code,status$/, () => json({ status_code: "FINISHED", status: "ok" })),
    route("POST", /\/media_publish$/, () => json({ id: "media-1" })),
    route("GET", /\/media-1\?fields=permalink$/, () => json({ permalink: "https://www.instagram.com/reel/abc/" })),
  ];
}

interface FakeTunnelChildOptions {
  url?: string;
  /** Emit an exit event with this code instead of printing a URL. */
  exitCode?: number | null;
  stream?: "stdout" | "stderr";
  onKill?: () => void;
}

/** A tunnel process double: emits the URL asynchronously, never really runs. */
function fakeTunnelChild(opts: FakeTunnelChildOptions = {}): { child: ChildProcess; wasKilled: () => boolean } {
  const child = new EventEmitter() as unknown as ChildProcess & {
    stdout: PassThrough;
    stderr: PassThrough;
    killed: boolean;
    exitCode: number | null;
    signalCode: null;
    kill(): boolean;
  };
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let killed = false;
  Object.assign(child, {
    stdout,
    stderr,
    killed: false,
    exitCode: null,
    signalCode: null,
    kill: () => {
      killed = true;
      child.killed = true;
      opts.onKill?.();
      return true;
    },
  });
  queueMicrotask(() => {
    if (opts.exitCode !== undefined) {
      child.emit("exit", opts.exitCode, null);
      return;
    }
    if (opts.url) {
      (opts.stream === "stderr" ? stderr : stdout).write(`${opts.url}\n`);
      stdout.end();
      stderr.end();
    }
  });
  return { child, wasKilled: () => killed };
}

test("Instagram: cover_mode cover_url sends cover_url in the container body and cleans up", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: COVER_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const events: string[] = [];
  const logs: string[] = [];
  const sleeps: number[] = [];
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com", onKill: () => events.push("kill") });
  const spawnCalls: string[][] = [];
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const wrapped = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await fetchImpl(input, init);
    if (String(input).endsWith("/media_publish")) events.push("media_publish");
    return response;
  }) as typeof fetch;
  const code = await runner(f, wrapped, {
    log: logs,
    publish: COVER_URL_PUBLISH,
    spawnTunnel: (argv) => {
      spawnCalls.push(argv);
      return fake.child;
    },
    probeFetch: okProbe(),
    sleep: async (ms) => { sleeps.push(ms); },
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);
  assert.equal(sleeps[0], 10_000, "the warmup wait comes before the container create");

  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.ok(container, "container create call exists");
  const form = new URLSearchParams(bodyText(container.body));
  assert.match(
    String(form.get("cover_url")),
    /^https:\/\/quick-tunnel-demo\.trycloudflare\.com\/[0-9a-f]{32}\/cover\.png$/,
  );
  assert.equal(form.get("thumb_offset"), null);

  assert.equal(spawnCalls.length, 1);
  const lastArg = spawnCalls[0]!.at(-1) ?? "";
  assert.match(lastArg, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(!spawnCalls[0]!.some((arg) => arg.includes("{port}")), "the {port} placeholder is substituted");

  assert.ok(fake.wasKilled(), "the tunnel is killed once the container is processed");
  assert.ok(events.includes("kill") && events.includes("media_publish"));
  assert.ok(events.indexOf("kill") < events.indexOf("media_publish"), "the tunnel dies before media_publish");

  const last = auditLines(f).at(-1);
  assert.equal(last?.result, "published");
  assert.equal(last?.cover, "cover_url");
});

test("Instagram: the cover tunnel is killed even when the container poll fails", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: COVER_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com" });
  const { fetchImpl } = fakeHttp(instagramRoutes({ poll: "ERROR" }));
  const code = await runner(f, fetchImpl, {
    publish: COVER_URL_PUBLISH,
    spawnTunnel: () => fake.child,
    probeFetch: okProbe(),
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 1);
  assert.ok(fake.wasKilled(), "the tunnel is killed on the failure path too");
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "failed");
  const last = auditLines(f).at(-1);
  assert.equal(last?.result, "failed");
  assert.equal(last?.cover, "cover_url");
});

test("Instagram: a cover tunnel that does not start falls back to thumb_offset", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: COVER_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish: COVER_URL_PUBLISH,
    spawnTunnel: () => {
      throw new Error("spawn failed");
    },
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0, "a cover problem never fails the publish");

  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.ok(container);
  const form = new URLSearchParams(bodyText(container.body));
  assert.equal(form.get("cover_url"), null);
  assert.equal(form.get("thumb_offset"), "0");
  assert.ok(logs.join("\n").includes("the cover tunnel did not start"));
  const last = auditLines(f).at(-1);
  assert.equal(last?.result, "published");
  assert.equal(last?.cover, "fallback_thumb_offset");
});

test("Instagram: a tunnel that exits before printing a URL falls back to thumb_offset", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: COVER_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const fake = fakeTunnelChild({ exitCode: 1 });
  const code = await runner(f, fetchImpl, { log: logs, publish: COVER_URL_PUBLISH, spawnTunnel: () => fake.child })
    .publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);
  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  const form = new URLSearchParams(bodyText(container?.body));
  assert.equal(form.get("cover_url"), null);
  assert.equal(form.get("thumb_offset"), "0");
  assert.ok(logs.join("\n").includes("the cover tunnel did not start"));
  assert.equal(auditLines(f).at(-1)?.cover, "fallback_thumb_offset");
});

test("dry run with cover_mode cover_url prints the planned cover_url and starts nothing", async (t) => {
  const f = fixture({ approved: true, publish: COVER_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  let spawned = 0;
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish: COVER_URL_PUBLISH,
    spawnTunnel: () => {
      spawned += 1;
      throw new Error("a dry run must not start the tunnel");
    },
  }).publish(f.reelId, { target: "instagram", dryRun: true });
  assert.equal(code, 0);
  assert.equal(spawned, 0);
  assert.equal(calls.length, 0);
  assert.match(logs.join("\n"), /cover_url=<tunnel>\/[0-9a-f]{32}\/cover\.png/);
});

test("config: cover_url mode validates cover_tunnel and cover_tunnel_url_regex", () => {
  const tunnel = ["fake-tunnel", "--url", "http://127.0.0.1:{port}"];
  const ok = normalizePublishConfig({
    instagram: { cover_mode: "cover_url", cover_tunnel: tunnel, cover_tunnel_url_regex: "https://tunnel\\.example/\\S+" },
  });
  assert.equal(ok.instagram.cover_mode, "cover_url");
  assert.deepEqual(ok.instagram.cover_tunnel, tunnel);
  assert.equal(ok.instagram.cover_tunnel_url_regex, "https://tunnel\\.example/\\S+");

  const defaults = normalizePublishConfig({});
  assert.equal(defaults.instagram.cover_mode, "thumb_offset");
  assert.deepEqual(defaults.instagram.cover_tunnel, []);
  assert.equal(defaults.instagram.cover_tunnel_url_regex, DEFAULT_COVER_TUNNEL_URL_REGEX);
  assert.equal(defaults.instagram.cover_tunnel_warmup_ms, 10_000);
  assert.equal(defaults.instagram.cover_tunnel_ready_timeout_ms, 60_000);

  const tuned = normalizePublishConfig({
    instagram: { cover_mode: "cover_url", cover_tunnel: tunnel, cover_tunnel_warmup_ms: 0, cover_tunnel_ready_timeout_ms: 1000 },
  });
  assert.equal(tuned.instagram.cover_tunnel_warmup_ms, 0);
  assert.equal(tuned.instagram.cover_tunnel_ready_timeout_ms, 1000);
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_tunnel_warmup_ms: -1 } }),
    /cover_tunnel_warmup_ms must be zero or a positive number/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_tunnel_ready_timeout_ms: 0 } }),
    /cover_tunnel_ready_timeout_ms must be a positive number/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_tunnel_warmup_ms: "soon" } }),
    /cover_tunnel_warmup_ms/,
  );

  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_mode: "cover_url" } }),
    /cover_mode "cover_url" requires publish\.instagram\.cover_tunnel/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_mode: "cover_url", cover_tunnel: [] } }),
    /cover_tunnel must be a non-empty array/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_mode: "cover_url", cover_tunnel: "fake-tunnel" } }),
    /cover_tunnel must be a non-empty array/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_mode: "cover_url", cover_tunnel: ["run-tunnel"] } }),
    /\{port\}/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_mode: "cover_url", cover_tunnel: [42] } }),
    /cover_tunnel must be a non-empty array/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_mode: "cover_url", cover_tunnel: tunnel, cover_tunnel_url_regex: "https://([" } }),
    /cover_tunnel_url_regex is not a valid regular expression/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { cover_mode: "maybe" } }),
    /cover_mode must be "thumb_offset", "none" or "cover_url"/,
  );
});

test("cover tunnel: serves the cover file, rejects other paths, and stops after close", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-cover-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const coverPath = join(root, "cover.png");
  writeFileSync(coverPath, PNG_BYTES);
  const fake = fakeTunnelChild({ url: "https://unit-tunnel.trycloudflare.com" });
  const tunnel = await startPublishTunnel({
    files: [{ name: "cover.png", filePath: coverPath, contentType: "image/png" }],
    argv: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
    urlPattern: DEFAULT_COVER_TUNNEL_URL_REGEX,
    warmupMs: 0,
    readyTimeoutMs: 100,
    probeFetch: okProbe(),
    spawner: () => fake.child,
  });
  assert.equal(tunnel.url, "https://unit-tunnel.trycloudflare.com");
  assert.match(tunnel.paths["cover.png"]!, /^\/[0-9a-f]{32}\/cover\.png$/);
  try {
    const ok = await fetch(`http://127.0.0.1:${tunnel.localPort}${tunnel.paths["cover.png"]}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await ok.arrayBuffer()), PNG_BYTES);
    const other = await fetch(`http://127.0.0.1:${tunnel.localPort}/nope.png`);
    assert.equal(other.status, 404);
    const denied = await fetch(`http://127.0.0.1:${tunnel.localPort}${tunnel.paths["cover.png"]}`, { method: "POST" });
    assert.equal(denied.status, 405);
  } finally {
    await tunnel.close();
  }
  assert.ok(fake.wasKilled(), "close kills the tunnel");
  await assert.rejects(() => fetch(`http://127.0.0.1:${tunnel.localPort}${tunnel.paths["cover.png"]}`), /fetch failed/);
});

test("cover tunnel: parses a configurable URL regex from stderr", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-cover-regex-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const coverPath = join(root, "cover.png");
  writeFileSync(coverPath, PNG_BYTES);
  const fake = fakeTunnelChild({ url: "tunnel ready at https://cover.internal.example/t/xyz", stream: "stderr" });
  const tunnel = await startPublishTunnel({
    files: [{ name: "cover.png", filePath: coverPath, contentType: "image/png" }],
    argv: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
    urlPattern: "https://cover\\.internal\\.example/t/[^\\s]+",
    warmupMs: 0,
    readyTimeoutMs: 100,
    probeFetch: okProbe(),
    spawner: () => fake.child,
  });
  try {
    assert.equal(tunnel.url, "https://cover.internal.example/t/xyz");
  } finally {
    await tunnel.close();
  }
});

test("cover tunnel: times out when the tunnel never prints a URL and cleans up", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-cover-timeout-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const coverPath = join(root, "cover.png");
  writeFileSync(coverPath, PNG_BYTES);
  const fake = fakeTunnelChild({});
  await assert.rejects(
    () => startPublishTunnel({
      files: [{ name: "cover.png", filePath: coverPath, contentType: "image/png" }],
      argv: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
      urlPattern: DEFAULT_COVER_TUNNEL_URL_REGEX,
      timeoutMs: 50,
      spawner: () => fake.child,
    }),
    /did not print a public https URL within 50 ms/,
  );
  assert.ok(fake.wasKilled(), "the silent tunnel is killed on timeout");
});

test("cover tunnel: waits out the warmup, then probes until the URL serves the image", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-cover-warmup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const coverPath = join(root, "cover.png");
  writeFileSync(coverPath, PNG_BYTES);
  const fake = fakeTunnelChild({ url: "https://warm-tunnel.trycloudflare.com" });
  const sleeps: number[] = [];
  let clock = 0;
  let probes = 0;
  const tunnel = await startPublishTunnel({
    files: [{ name: "cover.png", filePath: coverPath, contentType: "image/png" }],
    argv: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
    urlPattern: DEFAULT_COVER_TUNNEL_URL_REGEX,
    warmupMs: 10_000,
    readyTimeoutMs: 60_000,
    spawner: () => fake.child,
    sleep: async (ms) => { sleeps.push(ms); },
    now: () => (clock += 5000),
    probeFetch: (async () => {
      probes += 1;
      if (probes === 1) return new Response("not yet", { status: 503 });
      if (probes === 2) return new Response("<html>", { status: 200, headers: { "content-type": "text/html" } });
      return new Response("image", { status: 200, headers: { "content-type": "image/png" } });
    }) as typeof fetch,
  });
  try {
    assert.equal(tunnel.url, "https://warm-tunnel.trycloudflare.com");
    assert.equal(probes, 3, "probed until HTTP 200 with an image content-type");
    assert.equal(sleeps[0], 10_000, "the warmup wait comes before the first probe");
    assert.deepEqual(sleeps.slice(1), [3_000, 3_000], "failed probes retry every 3 s");
  } finally {
    await tunnel.close();
  }
  assert.ok(fake.wasKilled());
});

test("cover tunnel: a URL that never becomes ready throws and cleans up", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-cover-notready-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const coverPath = join(root, "cover.png");
  writeFileSync(coverPath, PNG_BYTES);
  const fake = fakeTunnelChild({ url: "https://stuck-tunnel.trycloudflare.com" });
  let probes = 0;
  await assert.rejects(
    () => startPublishTunnel({
      files: [{ name: "cover.png", filePath: coverPath, contentType: "image/png" }],
      argv: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
      urlPattern: DEFAULT_COVER_TUNNEL_URL_REGEX,
      warmupMs: 0,
      readyTimeoutMs: 50,
      spawner: () => fake.child,
      sleep: async () => {},
      probeFetch: (async () => {
        probes += 1;
        return new Response("nope", { status: 503 });
      }) as typeof fetch,
    }),
    /did not serve the file\(s\) within 50 ms/,
  );
  assert.ok(probes >= 1 && probes <= 3, `bounded the probe loop (${probes} probes)`);
  assert.ok(fake.wasKilled(), "the unusable tunnel is killed");
});

test("Instagram: a cover_url Meta cannot fetch yet is retried on the container create", async (t) => {
  const f = fixture({
    approved: true,
    env: IG_ENV,
    publish: { instagram: { ...COVER_URL_PUBLISH.instagram, cover_tunnel_warmup_ms: 0 } },
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const sleeps: number[] = [];
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com" });
  let mediaPosts = 0;
  const { fetchImpl, calls } = fakeHttp(coverRetryRoutes(() => {
    mediaPosts += 1;
    return mediaPosts <= 2 ? json(SUBCODE_2207052, 400) : json({ id: "container-1" });
  }));
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish: { instagram: { ...COVER_URL_PUBLISH.instagram, cover_tunnel_warmup_ms: 0 } },
    spawnTunnel: () => fake.child,
    probeFetch: okProbe(),
    sleep: async (ms) => { sleeps.push(ms); },
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);

  const mediaCalls = calls.filter((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.equal(mediaCalls.length, 3, "the container was created on the third attempt");
  for (const call of mediaCalls) {
    assert.match(
      String(new URLSearchParams(bodyText(call.body)).get("cover_url")),
      /^https:\/\/quick-tunnel-demo\.trycloudflare\.com\/[0-9a-f]{32}\/cover\.png$/,
    );
  }
  assert.deepEqual(sleeps, [10_000, 10_000], "two 10 s waits before the retries");
  assert.ok(logs.join("\n").includes("could not fetch the cover image"));
  assert.equal(auditLines(f).at(-1)?.result, "published");
  assert.equal(auditLines(f).at(-1)?.cover, "cover_url");
  assert.ok(fake.wasKilled());
});

test("Instagram: after the retries still fail, the container is re-posted without cover_url", async (t) => {
  const f = fixture({
    approved: true,
    env: IG_ENV,
    publish: { instagram: { ...COVER_URL_PUBLISH.instagram, cover_tunnel_warmup_ms: 0 } },
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const sleeps: number[] = [];
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com" });
  let mediaPosts = 0;
  const { fetchImpl, calls } = fakeHttp(coverRetryRoutes(() => {
    mediaPosts += 1;
    return mediaPosts <= 3 ? json(SUBCODE_2207052, 400) : json({ id: "container-1" });
  }));
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish: { instagram: { ...COVER_URL_PUBLISH.instagram, cover_tunnel_warmup_ms: 0 } },
    spawnTunnel: () => fake.child,
    probeFetch: okProbe(),
    sleep: async (ms) => { sleeps.push(ms); },
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0, "a cover problem never fails the publish");

  const mediaCalls = calls.filter((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.equal(mediaCalls.length, 4, "three attempts with cover_url, then one without");
  const forms = mediaCalls.map((call) => new URLSearchParams(bodyText(call.body)));
  for (const form of forms.slice(0, 3)) {
    assert.match(String(form.get("cover_url")), /^https:\/\/quick-tunnel-demo\.trycloudflare\.com\//);
    assert.equal(form.get("thumb_offset"), null);
  }
  assert.equal(forms[3]!.get("cover_url"), null);
  assert.equal(forms[3]!.get("thumb_offset"), "0");
  assert.deepEqual(sleeps, [10_000, 10_000], "two 10 s waits before the fallback re-post");
  assert.ok(logs.join("\n").includes("re-posting the container with thumb_offset"));
  assert.equal(auditLines(f).at(-1)?.result, "published");
  assert.equal(auditLines(f).at(-1)?.cover, "fallback_thumb_offset");
  assert.ok(fake.wasKilled());
});

test("Instagram: a cover URL that never becomes reachable falls back to thumb_offset", async (t) => {
  const publish = {
    instagram: { ...COVER_URL_PUBLISH.instagram, cover_tunnel_warmup_ms: 0, cover_tunnel_ready_timeout_ms: 50 },
  };
  const f = fixture({ approved: true, env: IG_ENV, publish });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const fake = fakeTunnelChild({ url: "https://stuck-tunnel.trycloudflare.com" });
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish,
    spawnTunnel: () => fake.child,
    probeFetch: (async () => new Response("nope", { status: 503 })) as typeof fetch,
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);

  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.ok(container);
  const form = new URLSearchParams(bodyText(container.body));
  assert.equal(form.get("cover_url"), null);
  assert.equal(form.get("thumb_offset"), "0");
  assert.ok(logs.join("\n").includes("did not serve the file(s)"));
  assert.equal(auditLines(f).at(-1)?.cover, "fallback_thumb_offset");
  assert.ok(fake.wasKilled());
});

test("a dry run on an already-published target refuses and keeps the published outcome fields", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp(instagramRoutes());
  const publishRunner = runner(f, fetchImpl, { publish: { enabled: ["instagram"] } });
  assert.equal(await publishRunner.publish(f.reelId, { target: "instagram" }), 0);
  const before = readFileSync(join(f.reelDir, "publish.json"), "utf8");

  assert.equal(await publishRunner.publish(f.reelId, { target: "instagram", dryRun: true }), 3);
  assert.equal(readFileSync(join(f.reelDir, "publish.json"), "utf8"), before);
  assert.equal(auditLines(f).at(-1)?.result, "refused");
  assert.match(String(auditLines(f).at(-1)?.reason), /already published/);
});

test("--target all continues after the first target refuses and aggregates the exit code", async (t) => {
  const f = fixture({ approved: true, env: { ...IG_ENV, ...YT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    ...instagramRoutes({ quota: { usage: 50, total: 50 } }),
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => new Response("", {
      status: 200,
      headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=all" },
    })),
    route("PUT", /upload_id=all$/, () => json({ id: "vid-all" }, 201)),
  ]);
  const code = await runner(f, fetchImpl, {
    publish: { enabled: ["instagram", "youtube"], youtube: { set_thumbnail: false } },
  }).publish(f.reelId, { target: "all" });
  assert.equal(code, 3);
  assert.ok(calls[0].url.includes("/content_publishing_limit"));
  assert.ok(calls.some((call) => call.url.includes("oauth2.googleapis.com/token")));
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "not_published");
  assert.equal(record?.targets.youtube.status, "published");
  assert.equal(record?.targets.youtube.remote_id, "vid-all");
});

test("publishing again without --replace refuses and makes no HTTP call", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const first = fakeHttp(instagramRoutes());
  assert.equal(
    await runner(f, first.fetchImpl, { publish: { enabled: ["instagram"] } })
      .publish(f.reelId, { target: "instagram" }),
    0,
  );
  const second = fakeHttp(instagramRoutes({ poll: "ERROR" }));
  assert.equal(
    await runner(f, second.fetchImpl, { publish: { enabled: ["instagram"] } })
      .publish(f.reelId, { target: "instagram" }),
    3,
  );
  assert.equal(second.calls.length, 0);
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "published");
  assert.equal(record?.targets.instagram.attempts, 1);
  assert.equal(record?.targets.instagram.remote_id, "media-1");
});

test("YouTube: resumable upload publishes a Short with title, caption, category and privacy", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, title: "A short demo title" });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => new Response("", {
      status: 200,
      headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=abc" },
    })),
    route("PUT", /upload_id=abc$/, () => json({ id: "vid-1" }, 201)),
    route("POST", /\/upload\/youtube\/v3\/thumbnails\/set\?/, () => json({})),
  ]);
  const code = await runner(f, fetchImpl, {
    publish: { enabled: ["youtube"], youtube: { synthetic_media: true } },
  }).publish(f.reelId, { target: "youtube" });
  assert.equal(code, 0);

  const init = calls.find((call) => call.method === "POST" && call.url.includes("/upload/youtube/v3/videos?"));
  assert.ok(init, "resumable init call exists");
  assert.ok(init.url.includes("part=snippet,status"));
  assert.ok(init.url.includes("notifySubscribers=false"));
  assert.equal(init.headers["x-upload-content-type"], "video/mp4");
  assert.equal(init.headers["x-upload-content-length"], String(Buffer.byteLength("FAKE-MP4-BYTES")));

  const payload = JSON.parse(bodyText(init.body)) as {
    snippet: { title: string; description: string; categoryId: string };
    status: Record<string, unknown>;
  };
  assert.equal(payload.snippet.title, "A short demo title #Shorts");
  assert.ok(Array.from(payload.snippet.title).length <= 100);
  assert.equal(payload.snippet.description, "A caption for the reel");
  assert.equal(payload.snippet.categoryId, "22");
  assert.equal(payload.status.privacyStatus, "private");
  assert.equal(payload.status.selfDeclaredMadeForKids, false);
  assert.equal(payload.status.containsSyntheticMedia, true);

  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.ok(record);
  assert.equal(record.targets.youtube.status, "published");
  assert.equal(record.targets.youtube.remote_id, "vid-1");
  assert.equal(record.targets.youtube.url, "https://youtube.com/shorts/vid-1");
  assert.equal(record.targets.youtube.attempts, 1);
});

test("YouTube: a 308 response resumes from the reported byte offset", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  let puts = 0;
  const { fetchImpl, calls } = fakeHttp([
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => new Response("", {
      status: 200,
      headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=resume" },
    })),
    route("PUT", /upload_id=resume$/, () => {
      puts += 1;
      return puts === 1
        ? new Response(null, { status: 308, headers: { range: "bytes=0-4" } })
        : json({ id: "vid-2" }, 201);
    }),
  ]);
  const code = await runner(f, fetchImpl, {
    publish: { enabled: ["youtube"], youtube: { set_thumbnail: false } },
  }).publish(f.reelId, { target: "youtube" });
  assert.equal(code, 0);
  const putCalls = calls.filter((call) => call.method === "PUT");
  assert.equal(putCalls.length, 2);
  assert.equal(putCalls[1].headers["content-range"], "bytes 5-13/14");
  assert.equal(bodyText(putCalls[1].body).length, 9);
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube.remote_id, "vid-2");
});

test("YouTube: a thumbnail failure is non-fatal and audited", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl } = fakeHttp([
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => new Response("", {
      status: 200,
      headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=thumb" },
    })),
    route("PUT", /upload_id=thumb$/, () => json({ id: "vid-3" }, 201)),
    route("POST", /\/upload\/youtube\/v3\/thumbnails\/set\?/, () => json({ error: "too large" }, 500)),
  ]);
  const code = await runner(f, fetchImpl, { log: logs }).publish(f.reelId, { target: "youtube" });
  assert.equal(code, 0);
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube.status, "published");
  const thumbnail = auditLines(f).find((line) => line.action === "thumbnail");
  assert.equal(thumbnail?.result, "failed");
  assert.ok(logs.join("\n").includes("thumbnail was not set"));
});

test("YouTube: a non-allowlisted Location host is rejected before any PUT", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => new Response("", {
      status: 200,
      headers: { location: "https://evil.example/upload/youtube/v3/videos?upload_id=bad" },
    })),
  ]);
  const code = await runner(f, fetchImpl, {
    publish: { enabled: ["youtube"], youtube: { set_thumbnail: false } },
  }).publish(f.reelId, { target: "youtube" });
  assert.equal(code, 1);
  assert.equal(calls.filter((call) => call.method === "PUT").length, 0);
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.youtube.status, "failed");
  assert.ok(record?.targets.youtube.error?.includes("host not allowed"));
});

test("YouTube: a failed resumable init records a failure and sends no PUT", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => json({ error: { message: "invalid request" } }, 500)),
  ]);
  const code = await runner(f, fetchImpl, {
    publish: { enabled: ["youtube"], youtube: { set_thumbnail: false } },
  }).publish(f.reelId, { target: "youtube" });
  assert.equal(code, 1);
  assert.equal(calls.filter((call) => call.method === "PUT").length, 0);
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.youtube.status, "failed");
  assert.equal(record?.targets.youtube.attempts, 1);
  assert.ok(record?.targets.youtube.error?.includes("YouTube resumable init failed"));
  assert.ok(record?.targets.youtube.error?.includes("HTTP 500"));
});

test("publish refuses an unapproved reel without touching the record", async (t) => {
  const f = fixture({ approved: false, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const before = readFileSync(join(f.reelDir, "publish.json"), "utf8");
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { log: [] }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 3);
  assert.equal(calls.length, 0);
  assert.equal(readFileSync(join(f.reelDir, "publish.json"), "utf8"), before);
  assert.equal(auditLines(f).at(-1)?.result, "refused");
});

test("publish refuses a reel whose pipeline has not passed", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, pipeline: "running" });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 3);
  assert.equal(calls.length, 0);
  assert.equal(auditLines(f).at(-1)?.reason, "pipeline overall is running");
});

test("the kill switch returns 4 with zero HTTP calls", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { publish: { kill_switch: true } })
    .publish(f.reelId, { target: "instagram" });
  assert.equal(code, 4);
  assert.equal(calls.length, 0);
});

test("publish refuses a target that is not enabled", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { publish: { enabled: ["youtube"] } })
    .publish(f.reelId, { target: "instagram" });
  assert.equal(code, 3);
  assert.equal(calls.length, 0);
});

test("publish refuses when the render mp4 is missing", async (t) => {
  const f = fixture({ approved: true, render: false, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 3);
  assert.equal(calls.length, 0);
  assert.equal(auditLines(f).at(-1)?.reason, "render mp4 missing");
});

test("publish returns 5 when credentials are missing", async (t) => {
  const f = fixture({ approved: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 5);
  assert.equal(calls.length, 0);
  assert.equal(auditLines(f).at(-1)?.result, "refused");
});

test("dry run writes queued state and one audit line with zero HTTP calls", async (t) => {
  const f = fixture({ approved: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { log: logs, publish: { enabled: ["instagram"] } })
    .publish(f.reelId, { target: "instagram", dryRun: true });
  assert.equal(code, 0);
  assert.equal(calls.length, 0);

  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.ok(record);
  assert.equal(record.targets.instagram.status, "queued");
  assert.equal(record.targets.instagram.dry_run, true);
  assert.equal(record.targets.instagram.attempts, 1);
  assert.equal(record.targets.instagram.remote_id, null);
  assert.equal(record.targets.instagram.url, null);
  assert.equal(record.targets.instagram.published_at, null);
  assert.equal(auditLines(f).at(-1)?.result, "dry_run");
  assert.ok(logs.join("\n").includes("https://graph.instagram.com/v23.0/<IG_USER_ID>/media"));
});

test("dry_run in the config alone also simulates, even without the flag", async (t) => {
  const f = fixture({ approved: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { publish: { enabled: ["instagram"], dry_run: true } })
    .publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.instagram.dry_run, true);
});

test("dry run with --target all writes one audit line per target", async (t) => {
  const f = fixture({ approved: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { publish: { enabled: ["instagram", "youtube"] } })
    .publish(f.reelId, { target: "all", dryRun: true });
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "queued");
  assert.equal(record?.targets.youtube.status, "queued");
  assert.equal(record?.targets.instagram.attempts, 1);
  assert.equal(record?.targets.youtube.attempts, 1);
  const dryRuns = auditLines(f).filter((line) => line.result === "dry_run");
  assert.equal(dryRuns.length, 2);
  assert.deepEqual(dryRuns.map((line) => line.target).sort(), ["instagram", "youtube"]);
});

test("redact removes literal secrets, Bearer tokens, OAuth tokens and field values", () => {
  const secret = "SUPER-SECRET-TOKEN-123";
  const text = `access_token=${secret}&client_secret=${secret} Authorization: Bearer ${secret} OAuth ${secret}`;
  const out = redact(text, [secret]);
  assert.ok(!out.includes(secret));
  assert.ok(out.includes("[REDACTED]"));
});

test("HttpClient.json redacts a secret echoed in a non-2xx body", async () => {
  const secret = "LEAK-ME-12345";
  const client = new HttpClient({
    allowedHosts: INSTAGRAM_HOSTS,
    secrets: [secret],
    fetchImpl: (async () => new Response(`bad access_token=${secret}`, { status: 400 })) as typeof fetch,
  });
  await assert.rejects(
    () => client.json("https://graph.instagram.com/v23.0/me"),
    (error: Error) => {
      assert.ok(!error.message.includes(secret));
      assert.ok(error.message.includes("[REDACTED]"));
      return true;
    },
  );
});

test("the HTTP client rejects a host outside the allowlist without fetching", async () => {
  const seen: string[] = [];
  const client = new HttpClient({
    allowedHosts: INSTAGRAM_HOSTS,
    fetchImpl: (async (url: string | URL | Request) => {
      seen.push(String(url));
      return json({});
    }) as typeof fetch,
  });
  await assert.rejects(() => client.request("https://example.com/steal"), /host not allowed/);
  await assert.rejects(() => client.request("http://graph.instagram.com/x"), /must use https/);
  assert.deepEqual(seen, []);
});

test("an invalid URL is not echoed and scrubError removes paths", () => {
  const client = new HttpClient({ allowedHosts: INSTAGRAM_HOSTS, fetchImpl: (async () => json({})) as typeof fetch });
  assert.throws(
    () => client.checkUrl("not a url?access_token=SECRET-TOKEN"),
    (error: Error) => {
      assert.ok(!error.message.includes("SECRET-TOKEN"));
      assert.ok(!error.message.includes("not a url"));
      return true;
    },
  );
  const scrubbed = scrubError(new Error("open /home/person/.env failed"), []);
  assert.ok(scrubbed.includes("[path]"));
  assert.ok(!scrubbed.includes("/home/person"));
});

test("the HTTP client follows a same-host redirect and re-checks the allowlist", async () => {
  const { fetchImpl, calls } = fakeHttp([
    route("GET", /^https:\/\/graph\.instagram\.com\/start$/, () => new Response(null, {
      status: 302,
      headers: { location: "/next" },
    })),
    route("GET", /^https:\/\/graph\.instagram\.com\/next$/, () => json({ ok: true })),
  ]);
  const client = new HttpClient({ allowedHosts: INSTAGRAM_HOSTS, fetchImpl });
  const response = await client.request("https://graph.instagram.com/start");
  assert.equal(response.status, 200);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "https://graph.instagram.com/next");
});

test("the HTTP client rejects a redirect to a non-allowlisted host before following it", async () => {
  const { fetchImpl, calls } = fakeHttp([
    route("GET", /^https:\/\/graph\.instagram\.com\/start$/, () => new Response(null, {
      status: 302,
      headers: { location: "https://evil.example/next" },
    })),
  ]);
  const client = new HttpClient({ allowedHosts: INSTAGRAM_HOSTS, fetchImpl });
  await assert.rejects(() => client.request("https://graph.instagram.com/start"), /host not allowed/);
  assert.equal(calls.length, 1);
});

test("the HTTP client strips Authorization on an allowed cross-host redirect", async () => {
  const { fetchImpl, calls } = fakeHttp([
    route("GET", /^https:\/\/a\.example\/start$/, () => new Response(null, {
      status: 302,
      headers: { location: "https://b.example/next" },
    })),
    route("GET", /^https:\/\/b\.example\/next$/, () => json({ ok: true })),
  ]);
  const client = new HttpClient({ allowedHosts: ["a.example", "b.example"], fetchImpl });
  await client.request("https://a.example/start", { headers: { authorization: "Bearer SECRET" } });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.authorization, "Bearer SECRET");
  assert.equal(calls[1].headers.authorization, undefined);
});

test("YouTube titles stay within 100 characters including the #Shorts suffix", () => {
  const title = youtubeTitle("A very long title ".repeat(20));
  assert.ok(Array.from(title).length <= 100);
  assert.ok(title.endsWith(" #Shorts"));
});

test("buildYouTubeAuthUrl carries the scopes and the state", () => {
  const url = buildYouTubeAuthUrl("client-id.apps.googleusercontent.com", "http://127.0.0.1:4321", "state-123");
  assert.ok(url.includes("scope=https://www.googleapis.com/auth/youtube.upload%20https://www.googleapis.com/auth/youtube.readonly"));
  assert.ok(url.includes("state=state-123"));
  assert.ok(url.includes("access_type=offline"));
  assert.ok(url.includes("prompt=consent"));
});

test("the OAuth callback classifier ignores a state mismatch but accepts the right state", () => {
  assert.equal(classifyYouTubeCallback("/?state=wrong&code=abc", "right").action, "ignore");
  assert.equal(classifyYouTubeCallback("/favicon.ico?state=right", "right").action, "ignore");
  assert.equal(classifyYouTubeCallback("/?state=right", "right").action, "ignore");
  const error = classifyYouTubeCallback("/?state=right&error=access_denied", "right");
  assert.deepEqual(error, { action: "error", error: "access_denied" });
  const code = classifyYouTubeCallback("/?state=right&code=abc", "right");
  assert.deepEqual(code, { action: "code", code: "abc" });
});

test("YouTube device flow polls pending, writes the refresh token and confirms the channel", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    deviceCodeRoute(),
    tokenSequence([
      { body: { error: "authorization_pending" }, status: 428 },
      {
        body: {
          access_token: "SECRET-YT-ACCESS-999",
          refresh_token: "SECRET-YT-REFRESH-NEW-999",
          expires_in: 3600,
          token_type: "Bearer",
        },
      },
    ]),
    channelRoute("Demo Channel"),
  ]);
  const logs: string[] = [];
  const sleeps: number[] = [];
  const code = await runner(f, fetchImpl, {
    log: logs,
    sleep: async (ms) => { sleeps.push(ms); },
  }).auth("youtube", { device: true });

  assert.equal(code, 0);
  const printed = logs.join("\n");
  assert.ok(printed.includes("https://www.google.com/device"));
  assert.ok(printed.includes("ABCD-EFGH"));
  assert.ok(printed.includes("signed in to YouTube channel: Demo Channel"));

  const deviceCall = calls.find((call) => call.url === "https://oauth2.googleapis.com/device/code");
  assert.ok(deviceCall);
  const deviceForm = new URLSearchParams(bodyText(deviceCall.body));
  assert.equal(deviceForm.get("client_id"), YT_CLIENT_ENV.YOUTUBE_CLIENT_ID);
  assert.equal(deviceForm.get("scope"), YOUTUBE_DEVICE_SCOPE);

  const tokenCalls = calls.filter((call) => call.url === "https://oauth2.googleapis.com/token");
  assert.equal(tokenCalls.length, 2);
  for (const call of tokenCalls) {
    const form = new URLSearchParams(bodyText(call.body));
    assert.equal(form.get("grant_type"), YOUTUBE_DEVICE_GRANT_TYPE);
    assert.equal(form.get("device_code"), "device-code-123");
  }
  assert.deepEqual(sleeps, [5000, 5000]);

  const env = readFileSync(join(f.root, ".env"), "utf8");
  assert.ok(env.includes("YOUTUBE_REFRESH_TOKEN=SECRET-YT-REFRESH-NEW-999"));
  for (const line of logs) {
    assert.ok(!line.includes("SECRET-YT-ACCESS-999"), `token leaked into a log line: ${line}`);
    assert.ok(!line.includes("SECRET-YT-REFRESH-NEW-999"), `refresh token leaked into a log line: ${line}`);
    assert.ok(!line.includes("SECRET-YT-CLIENT-12345"), `client secret leaked into a log line: ${line}`);
  }
});

test("YouTube device flow adds five seconds to the interval after slow_down", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    deviceCodeRoute({ interval: 5 }),
    tokenSequence([
      { body: { error: "slow_down" }, status: 403 },
      { body: { error: "authorization_pending" }, status: 428 },
      { body: { access_token: "SECRET-YT-ACCESS-999", refresh_token: "SECRET-YT-REFRESH-NEW-999" } },
    ]),
    channelRoute(),
  ]);
  const sleeps: number[] = [];
  const code = await runner(f, fetchImpl, {
    sleep: async (ms) => { sleeps.push(ms); },
  }).auth("youtube", { device: true });

  assert.equal(code, 0);
  assert.equal(sleeps[0], 5000);
  assert.equal(sleeps[1], 10000);
  assert.equal(sleeps[2], 10000);
});

test("YouTube device flow defaults a missing interval to five seconds", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    deviceCodeRoute({ interval: undefined }),
    tokenSequence([{ body: { access_token: "SECRET-YT-ACCESS-999", refresh_token: "SECRET-YT-REFRESH-NEW-999" } }]),
    channelRoute(),
  ]);
  const sleeps: number[] = [];
  const code = await runner(f, fetchImpl, {
    sleep: async (ms) => { sleeps.push(ms); },
  }).auth("youtube", { device: true });

  assert.equal(code, 0);
  assert.equal(sleeps[0], 5000);
});

test("YouTube device flow stops polling at the expires_in deadline", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    deviceCodeRoute({ expires_in: 60, interval: 5 }),
    tokenSequence([{ body: { error: "authorization_pending" }, status: 428 }]),
  ]);
  const logs: string[] = [];
  let clock = 0;
  const code = await runner(f, fetchImpl, {
    log: logs,
    now: () => {
      const current = clock;
      clock += 10_000;
      return new Date(current);
    },
  }).auth("youtube", { device: true });

  assert.equal(code, 1);
  const printed = logs.join("\n");
  assert.ok(printed.includes("expired"));
  assert.ok(printed.includes("re-run auth youtube --device"));
  const tokenCalls = calls.filter((call) => call.url === "https://oauth2.googleapis.com/token");
  assert.ok(tokenCalls.length >= 1);
  assert.ok(tokenCalls.length <= 7, `polled ${tokenCalls.length} times past the deadline`);
  assert.ok(!readFileSync(join(f.root, ".env"), "utf8").includes("YOUTUBE_REFRESH_TOKEN"));
});

test("YouTube device flow fails on expired_token and writes no refresh token", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    deviceCodeRoute(),
    tokenSequence([{ body: { error: "expired_token" }, status: 400 }]),
    channelRoute(),
  ]);
  const logs: string[] = [];
  const code = await runner(f, fetchImpl, { log: logs }).auth("youtube", { device: true });

  assert.notEqual(code, 0);
  assert.equal(code, 1);
  const printed = logs.join("\n");
  assert.ok(printed.includes("expired"));
  assert.ok(printed.includes("re-run auth youtube --device"));
  assert.ok(!readFileSync(join(f.root, ".env"), "utf8").includes("YOUTUBE_REFRESH_TOKEN"));
});

test("YouTube device flow fails on access_denied without writing .env", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    deviceCodeRoute(),
    tokenSequence([{ body: { error: "access_denied" }, status: 403 }]),
    channelRoute(),
  ]);
  const logs: string[] = [];
  const code = await runner(f, fetchImpl, { log: logs }).auth("youtube", { device: true });

  assert.notEqual(code, 0);
  const printed = logs.join("\n");
  assert.ok(printed.includes("denied"));
  assert.ok(!readFileSync(join(f.root, ".env"), "utf8").includes("YOUTUBE_REFRESH_TOKEN"));
});

test("a non-JSON device token error body never reaches the logs or the audit log", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    deviceCodeRoute(),
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => new Response(
      "upstream said SECRET-YT-REFRESH-NEW-999 for device-code-123",
      { status: 400, headers: { "content-type": "text/plain" } },
    )),
  ]);
  const logs: string[] = [];
  const code = await runner(f, fetchImpl, { log: logs }).auth("youtube", { device: true });

  assert.equal(code, 1);
  const printed = logs.join("\n");
  const audited = JSON.stringify(auditLines(f));
  assert.ok(printed.includes("non-JSON response"));
  for (const secret of ["device-code-123", "SECRET-YT-REFRESH-NEW-999"]) {
    assert.ok(!printed.includes(secret), `${secret} leaked into a log line`);
    assert.ok(!audited.includes(secret), `${secret} leaked into the audit log`);
  }
});

test("YouTube device flow warns but succeeds when the channel cannot be confirmed", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    deviceCodeRoute(),
    tokenSequence([{ body: { access_token: "SECRET-YT-ACCESS-999", refresh_token: "SECRET-YT-REFRESH-NEW-999" } }]),
    channelRoute("Demo Channel", 500),
  ]);
  const logs: string[] = [];
  const code = await runner(f, fetchImpl, { log: logs }).auth("youtube", { device: true });

  assert.equal(code, 0);
  assert.ok(logs.join("\n").includes("warning: could not confirm the YouTube channel"));
  assert.ok(readFileSync(join(f.root, ".env"), "utf8").includes("YOUTUBE_REFRESH_TOKEN=SECRET-YT-REFRESH-NEW-999"));
});

test("YouTube device flow updates only YOUTUBE_REFRESH_TOKEN in an existing .env", async (t) => {
  const f = fixture({
    env: {
      ...YT_CLIENT_ENV,
      YOUTUBE_REFRESH_TOKEN: "SECRET-YT-REFRESH-OLD-999",
      UNRELATED_KEY: "keep-me",
    },
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    deviceCodeRoute(),
    tokenSequence([{ body: { access_token: "SECRET-YT-ACCESS-999", refresh_token: "SECRET-YT-REFRESH-NEW-999" } }]),
    channelRoute(),
  ]);
  const code = await runner(f, fetchImpl).auth("youtube", { device: true });

  assert.equal(code, 0);
  const text = readFileSync(join(f.root, ".env"), "utf8");
  const lines = text.split("\n").filter(Boolean);
  assert.ok(lines.includes("UNRELATED_KEY=keep-me"));
  assert.ok(lines.includes(`YOUTUBE_CLIENT_ID=${YT_CLIENT_ENV.YOUTUBE_CLIENT_ID}`));
  assert.ok(lines.includes(`YOUTUBE_CLIENT_SECRET=${YT_CLIENT_ENV.YOUTUBE_CLIENT_SECRET}`));
  assert.ok(lines.includes("YOUTUBE_REFRESH_TOKEN=SECRET-YT-REFRESH-NEW-999"));
  assert.equal(lines.filter((line) => line.startsWith("YOUTUBE_REFRESH_TOKEN=")).length, 1);
});

test("YouTube loopback flow confirms the channel after the 127.0.0.1 callback", async (t) => {
  const f = fixture({ env: { ...YT_CLIENT_ENV } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({
      access_token: "SECRET-YT-ACCESS-LOOP",
      refresh_token: "SECRET-YT-REFRESH-LOOP",
      expires_in: 3600,
      token_type: "Bearer",
    })),
    channelRoute("Demo Channel"),
  ]);
  const logs: string[] = [];
  const pending = Promise.resolve(runner(f, fetchImpl, { log: logs }).auth("youtube"));
  const isAuthUrl = (line: string) => line.startsWith("https://accounts.google.com/o/oauth2/v2/auth?");
  let state: string | null = null;
  let redirectUri: string | null = null;

  // If an assertion fails before the flow finishes, a valid callback releases
  // the code promise so the loopback server closes instead of waiting 10 min.
  const release = async (): Promise<void> => {
    if (!state || !redirectUri) return;
    await fetch(`${redirectUri}/?code=test-code&state=${encodeURIComponent(state)}`).catch(() => {});
    await withTimeout(pending, 10_000, "the loopback flow did not stop").catch(() => {});
  };

  try {
    await waitFor(() => logs.some(isAuthUrl));
    const authUrl = new URL(logs.find(isAuthUrl)!);
    state = authUrl.searchParams.get("state");
    redirectUri = authUrl.searchParams.get("redirect_uri");
    assert.ok(state);
    assert.ok(redirectUri);
    assert.equal(authUrl.searchParams.get("access_type"), "offline");

    const callback = await fetch(`${redirectUri}/?code=test-code&state=${encodeURIComponent(state)}`);
    assert.equal(callback.status, 200);
    const code = await withTimeout(pending, 10_000, "the loopback flow did not finish");

    assert.equal(code, 0);
    const printed = logs.join("\n");
    assert.ok(printed.includes("signed in to YouTube channel: Demo Channel"));
    assert.ok(printed.includes("re-run with: auth youtube --device"));
    assert.ok(readFileSync(join(f.root, ".env"), "utf8").includes("YOUTUBE_REFRESH_TOKEN=SECRET-YT-REFRESH-LOOP"));
  } finally {
    await release();
  }
});

test("auth instagram --device is a usage error and --device must be a bare flag", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const code = await runner(f, undefined, { log: logs }).auth("instagram", { device: true });
  assert.equal(code, 2);
  assert.ok(logs.join("\n").includes("--device"));

  const cli = await runCli(f, ["auth", "instagram", "--device"]);
  assert.equal(cli.code, 2);
  assert.ok(cli.stdout.includes("--device"));

  for (const args of [
    ["auth", "youtube", "--device=true"],
    ["auth", "youtube", "--device", "foo"],
  ]) {
    const result = await runCli(f, args);
    assert.equal(result.code, 2, `expected usage for: ${args.join(" ")}`);
    assert.ok(result.stderr.includes("usage:"), `expected the usage text for: ${args.join(" ")}`);
  }
});

test("unknown publish config keys fail loudly with the offending key", () => {
  assert.throws(() => normalizePublishConfig({ nope: true }), /unknown publish config key "nope"/);
  assert.throws(
    () => normalizePublishConfig({ instagram: { nope: true } }),
    /unknown publish\.instagram config key "nope"/,
  );
  assert.throws(() => normalizePublishConfig({ youtube: { privacy: "friends" } }), /publish\.youtube\.privacy/);
});

test("upsertEnvFile makes an existing .env owner-only", () => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-env-"));
  const path = join(root, ".env");
  writeFileSync(path, "A=1\n");
  chmodSync(path, 0o644);
  upsertEnvFile(path, { B: "2" });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(readFileSync(path, "utf8"), "A=1\nB=2\n");
  rmSync(root, { recursive: true, force: true });
});

test("upsertEnvFile rejects newline values", () => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-env-"));
  const path = join(root, ".env");
  assert.throws(() => upsertEnvFile(path, { TOKEN: "a\nb" }), /contains a newline/);
  assert.throws(() => upsertEnvFile(path, { TOKEN: "a\rb" }), /contains a newline/);
  assert.throws(() => readFileSync(path, "utf8"));
  rmSync(root, { recursive: true, force: true });
});

test("refreshInstagramToken calls the refresh endpoint and returns the new token", async () => {
  const { fetchImpl, calls } = fakeHttp([
    route("GET", /^https:\/\/graph\.instagram\.com\/refresh_access_token\?/, () => json({
      access_token: "new-token-value",
      expires_in: 5183944,
    })),
  ]);
  const client = new HttpClient({
    allowedHosts: INSTAGRAM_HOSTS,
    fetchImpl,
    secrets: ["old-token-value"],
  });
  const result = await refreshInstagramToken(client, "old-token-value");
  assert.equal(result.accessToken, "new-token-value");
  assert.equal(result.expiresIn, 5183944);
  assert.ok(calls[0].url.includes("grant_type=ig_refresh_token"));
  assert.ok(calls[0].url.includes("access_token=old-token-value"));
});

test("status --json prints a skeleton with found:false and creates nothing", async (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const missingReel = "no-such-reel";
  const { stdout } = await execFileAsync(process.execPath, [
    "--experimental-strip-types", cliPath, "status", missingReel, "--json",
    "--content-root", f.contentRoot, "--project-root", f.root,
  ]);
  const parsed = JSON.parse(stdout) as { found: boolean; reel_id: string };
  assert.equal(parsed.found, false);
  assert.equal(parsed.reel_id, missingReel);
  assert.throws(() => readFileSync(join(f.contentRoot, "reels", missingReel, "publish.json"), "utf8"));
});

test("CLI approve then status --json round-trips the approval", async (t) => {
  const f = fixture({ approved: false });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  await execFileAsync(process.execPath, [
    "--experimental-strip-types", cliPath, "approve", f.reelId, "--note", "looks good",
    "--content-root", f.contentRoot, "--project-root", f.root,
  ]);
  const { stdout } = await execFileAsync(process.execPath, [
    "--experimental-strip-types", cliPath, "status", f.reelId, "--json",
    "--content-root", f.contentRoot, "--project-root", f.root,
  ]);
  const parsed = JSON.parse(stdout) as { approval: { approved: boolean; note: string } };
  assert.equal(parsed.approval.approved, true);
  assert.equal(parsed.approval.note, "looks good");
  assert.equal(auditLines(f).at(-1)?.action, "approve");

  const human = await execFileAsync(process.execPath, [
    "--experimental-strip-types", cliPath, "status", f.reelId,
    "--content-root", f.contentRoot, "--project-root", f.root,
  ]);
  assert.ok(human.stdout.includes("approval: approved"));
  assert.ok(human.stdout.includes("pipeline overall: passed"));
  assert.ok(human.stdout.includes("render: present"));
});

test("CLI publish --dry-run works against a temp content root", async (t) => {
  const f = fixture({ approved: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { stdout } = await execFileAsync(process.execPath, [
    "--experimental-strip-types", cliPath, "publish", f.reelId, "--target", "instagram", "--dry-run",
    "--content-root", f.contentRoot, "--project-root", f.root,
  ]);
  assert.ok(stdout.includes("dry run: instagram"));
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.instagram.status, "queued");
});

test("CLI resolves dirs.rendersDir when reel.mp4 is absent", async (t) => {
  const f = fixture({
    approved: true,
    render: false,
    config: { dirs: { rendersDir: "renders" } },
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  mkdirSync(join(f.root, "renders"), { recursive: true });
  writeFileSync(join(f.root, "renders", `${f.reelId}.mp4`), Buffer.from("FAKE-MP4-BYTES"));
  const result = await runCli(f, ["publish", f.reelId, "--target", "instagram", "--dry-run"]);
  assert.equal(result.code, 0);
  assert.ok(result.stdout.includes("dry run: instagram"));
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.instagram.status, "queued");
});

test("CLI publish exits 3 for an unapproved reel", async (t) => {
  const f = fixture({ approved: false });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await runCli(f, ["publish", f.reelId, "--target", "instagram"]);
  assert.equal(result.code, 3);
  assert.ok(result.stdout.includes("not approved"));
});

test("CLI publish exits 4 when the kill switch is on", async (t) => {
  const f = fixture({ approved: true, publish: { kill_switch: true } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const result = await runCli(f, ["publish", f.reelId, "--target", "instagram"]);
  assert.equal(result.code, 4);
  assert.ok(result.stdout.includes("kill_switch"));
});

test("status --json goes through the runner logger", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const code = runner(f, undefined, { log: logs }).status(f.reelId, { json: true });
  assert.equal(code, 0);
  assert.equal(logs.length, 1);
  const parsed = JSON.parse(logs[0]) as { reel_id: string };
  assert.equal(parsed.reel_id, f.reelId);
});

test("approve warns when the reel directory does not exist but still records approval", (t) => {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  rmSync(f.reelDir, { recursive: true, force: true });
  const logs: string[] = [];
  const code = runner(f, undefined, { log: logs }).approve(f.reelId);
  assert.equal(code, 0);
  assert.ok(logs.join("\n").includes("reel directory does not exist"));
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.approval.approved, true);
});

// ---- require gate, update and replace -------------------------------------

function ytPublished(record: ReturnType<typeof emptyPublishRecord>): void {
  record.targets.youtube = {
    status: "published",
    remote_id: "old-vid",
    url: "https://youtube.com/shorts/old-vid",
    published_at: "2026-12-02T10:00:00.000Z",
    error: null,
    attempts: 1,
    dry_run: false,
    history: [],
  };
}

const ytAuthRoute = route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" }));

for (const [item, opts] of [
  ["title", { title: "" }],
  ["caption", { caption: "   " }],
  ["cover", { cover: false }],
] as const) {
  test(`require gate: a missing ${item} refuses with exit 3, audited, before any HTTP call`, async (t) => {
    const f = fixture({ approved: true, env: YT_ENV, ...opts });
    t.after(() => rmSync(f.root, { recursive: true, force: true }));
    const logs: string[] = [];
    const { fetchImpl, calls } = fakeHttp([]);
    const code = await runner(f, fetchImpl, { log: logs }).publish(f.reelId, { target: "youtube" });
    assert.equal(code, 3);
    assert.equal(calls.length, 0);
    assert.ok(logs.join("\n").includes(`missing required: ${item}`));
    const last = auditLines(f).at(-1);
    assert.equal(last?.result, "refused");
    assert.deepEqual(last?.missing, [item]);
    assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube.status, "not_published");
  });
}

test("require gate: an invalid PNG header counts as a missing cover", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  writeFileSync(join(f.reelDir, "cover.png"), Buffer.from("not a png"));
  const logs: string[] = [];
  assert.equal(await runner(f, undefined, { log: logs }).publish(f.reelId, { target: "youtube" }), 3);
  assert.ok(logs.join("\n").includes("missing required: cover"));
});

test("require gate: a dry run refuses too but still prints the plan", async (t) => {
  const f = fixture({ approved: true, cover: false });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const code = await runner(f, undefined, { log: logs }).publish(f.reelId, { target: "youtube", dryRun: true });
  assert.equal(code, 3);
  const text = logs.join("\n");
  assert.ok(text.includes("upload/youtube/v3/videos"));
  assert.ok(text.includes("missing required: cover"));
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube.status, "not_published");
});

test("require gate: a platform caption file satisfies the caption requirement", async (t) => {
  const f = fixture({
    approved: true,
    env: YT_ENV,
    caption: "   ",
    captionYoutube: "YouTube-only caption\n#Shorts #FarmTips #SoilHealth",
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const code = await runner(f, undefined, { log: logs }).publish(f.reelId, { target: "youtube", dryRun: true });
  assert.equal(code, 0);
  assert.ok(!logs.join("\n").includes("missing required: caption"));
});

test("require gate: publish.require can relax or extend the list", async (t) => {
  const f = fixture({ approved: true, cover: false });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const relaxed = runner(f, undefined, { publish: { require: ["title", "caption"] }, log: [] });
  assert.equal(await relaxed.publish(f.reelId, { target: "youtube", dryRun: true }), 0);
  assert.throws(() => normalizePublishConfig({ require: ["thumbnail"] }), /publish.require/);
  assert.deepEqual(normalizePublishConfig({}).require, ["title", "caption", "cover"]);
});

test("status lists the missing items, in text and json", (t) => {
  const f = fixture({ title: "", cover: false });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  runner(f, undefined, { log: logs }).status(f.reelId);
  assert.ok(logs.includes("missing: title, cover"));
  const jsonLogs: string[] = [];
  runner(f, undefined, { log: jsonLogs }).status(f.reelId, { json: true });
  assert.deepEqual((JSON.parse(jsonLogs[0]) as { missing: string[] }).missing, ["title", "cover"]);
});

test("update: videos.update(part=snippet) then thumbnails.set, audited", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, title: "A short demo title", record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    ytAuthRoute,
    route("PUT", /\/youtube\/v3\/videos\?part=snippet$/, () => json({ id: "old-vid" })),
    route("POST", /\/upload\/youtube\/v3\/thumbnails\/set\?videoId=old-vid&uploadType=media$/, () => json({})),
  ]);
  const code = await runner(f, fetchImpl).update(f.reelId, { target: "youtube" });
  assert.equal(code, 0);
  const put = calls.find((call) => call.method === "PUT");
  assert.ok(put);
  assert.equal(put.headers.authorization, "Bearer yt-access-token-123");
  assert.deepEqual(JSON.parse(bodyText(put.body)), {
    id: "old-vid",
    snippet: { title: "A short demo title #Shorts", description: "A caption for the reel", categoryId: "22" },
  });
  const thumb = calls.find((call) => call.url.includes("thumbnails/set"));
  assert.ok(thumb);
  assert.equal(thumb.headers["content-type"], "image/png");
  assert.equal(calls.some((call) => call.url.includes("upload/youtube/v3/videos")), false);
  assert.equal(auditLines(f).at(-1)?.action, "update");
  assert.equal(auditLines(f).at(-1)?.result, "updated");
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube.remote_id, "old-vid");
});

test("update: a failed thumbnail is a warning, the snippet update still succeeds", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, title: "A short demo title", record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([
    ytAuthRoute,
    route("PUT", /\/youtube\/v3\/videos\?part=snippet$/, () => json({ id: "old-vid" })),
    route("POST", /\/upload\/youtube\/v3\/thumbnails\/set\?/, () => json({ error: "forbidden" }, 403)),
  ]);
  const logs: string[] = [];
  const code = await runner(f, fetchImpl, { log: logs }).update(f.reelId, { target: "youtube" });
  assert.equal(code, 0);
  assert.ok(calls.some((call) => call.method === "PUT"));
  assert.ok(logs.join("\n").includes("thumbnail was not set"));
  const update = auditLines(f).findLast((line) => line.action === "update");
  assert.equal(update?.result, "updated");
  assert.equal(update?.thumbnail, "failed");
  const thumbnail = auditLines(f).findLast((line) => line.action === "thumbnail");
  assert.equal(thumbnail?.result, "failed");
});

test("update: --dry-run prints the plan with no HTTP call", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp([]);
  assert.equal(await runner(f, fetchImpl, { log: logs }).update(f.reelId, { target: "youtube", dryRun: true }), 0);
  assert.equal(calls.length, 0);
  assert.ok(logs.join("\n").includes("part=snippet"));
  assert.ok(logs.join("\n").includes("thumbnails/set"));
  assert.equal(auditLines(f).at(-1)?.result, "dry_run");
});

test("update: refuses when a required item is missing, when unpublished, and for instagram", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, cover: false, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const logs: string[] = [];
  const r = runner(f, fetchImpl, { log: logs });
  assert.equal(await r.update(f.reelId, { target: "youtube" }), 3);
  assert.ok(logs.join("\n").includes("missing required: cover"));
  assert.equal(await r.update(f.reelId, { target: "instagram" }), 2);
  assert.ok(logs.join("\n").includes("unsupported: Instagram API cannot edit a published reel's media"));
  const g = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(g.root, { recursive: true, force: true }));
  assert.equal(await runner(g, fetchImpl, { log: [] }).update(g.reelId, { target: "youtube" }), 3);
  assert.equal(calls.length, 0);
});

test("update: a failing videos.update is exit 1, audited and redacted", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp([
    ytAuthRoute,
    route("PUT", /part=snippet$/, () => json({ error: "forbidden yt-access-token-123" }, 403)),
  ]);
  assert.equal(await runner(f, fetchImpl).update(f.reelId, { target: "youtube" }), 1);
  const last = auditLines(f).at(-1);
  assert.equal(last?.result, "failed");
  assert.ok(!JSON.stringify(last).includes("yt-access-token-123"));
});

function replaceRoutes(opts: { upload?: "ok" | "fail"; del?: "ok" | "fail" } = {}): Route[] {
  return [
    ytAuthRoute,
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => opts.upload === "fail"
      ? json({ error: "boom" }, 500)
      : new Response("", {
        status: 200,
        headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=new" },
      })),
    route("PUT", /upload_id=new$/, () => json({ id: "new-vid" }, 201)),
    route("POST", /\/thumbnails\/set\?/, () => json({})),
    route("DELETE", /\/youtube\/v3\/videos\?id=old-vid$/, () => opts.del === "fail"
      ? json({ error: "nope" }, 403)
      : new Response(null, { status: 204 })),
  ];
}

test("replace: uploads first, then deletes the previous video and records history", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp(replaceRoutes());
  const code = await runner(f, fetchImpl, { publish: { enabled: ["youtube"] } })
    .publish(f.reelId, { target: "youtube", replace: true });
  assert.equal(code, 0);
  const upload = calls.findIndex((call) => call.method === "PUT" && call.url.includes("upload_id=new"));
  const del = calls.findIndex((call) => call.method === "DELETE");
  assert.ok(upload >= 0 && del > upload, "delete happens after the upload");
  const state = readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube;
  assert.equal(state?.remote_id, "new-vid");
  assert.equal(state?.status, "published");
  assert.deepEqual(state?.history, [{
    remote_id: "old-vid",
    url: "https://youtube.com/shorts/old-vid",
    replaced_at: FIXED_NOW.toISOString(),
  }]);
  assert.ok(auditLines(f).some((line) => line.action === "delete_previous" && line.result === "deleted"));
});

test("replace: no delete when the upload fails, and the live video stays recorded", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp(replaceRoutes({ upload: "fail" }));
  const code = await runner(f, fetchImpl, { publish: { enabled: ["youtube"] } })
    .publish(f.reelId, { target: "youtube", replace: true });
  assert.equal(code, 1);
  assert.equal(calls.some((call) => call.method === "DELETE"), false);
  const state = readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube;
  assert.equal(state?.status, "published");
  assert.equal(state?.remote_id, "old-vid");
  assert.deepEqual(state?.history, []);
  assert.ok(state?.error);
});

test("replace: a delete failure is a warning and does not fail the publish", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp(replaceRoutes({ del: "fail" }));
  const code = await runner(f, fetchImpl, { publish: { enabled: ["youtube"] } })
    .publish(f.reelId, { target: "youtube", replace: true });
  assert.equal(code, 0);
  const state = readPublishRecord(f.contentRoot, f.reelId)?.targets.youtube;
  assert.equal(state?.remote_id, "new-vid");
  assert.equal(state?.history.length, 1);
  assert.ok(auditLines(f).some((line) => line.action === "delete_previous" && line.result === "warning"));
});

test("replace: without --replace an already-published youtube target refuses; --replace is youtube only", async (t) => {
  const f = fixture({ approved: true, env: { ...YT_ENV, ...IG_ENV }, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp(replaceRoutes());
  const logs: string[] = [];
  const r = runner(f, fetchImpl, { publish: { enabled: ["youtube", "instagram"] }, log: logs });
  assert.equal(await r.publish(f.reelId, { target: "youtube" }), 3);
  assert.ok(logs.join("\n").includes("--replace"));
  assert.equal(await r.publish(f.reelId, { target: "instagram", replace: true }), 3);
  assert.equal(calls.length, 0);
});

test("replace: a dry run plans the delete and keeps the published record", async (t) => {
  const f = fixture({ approved: true, record: ytPublished });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const before = readFileSync(join(f.reelDir, "publish.json"), "utf8");
  const code = await runner(f, undefined, { log: logs }).publish(f.reelId, { target: "youtube", replace: true, dryRun: true });
  assert.equal(code, 0);
  assert.ok(logs.join("\n").includes("DELETE https://www.googleapis.com/youtube/v3/videos?id=old-vid"));
  assert.equal(readFileSync(join(f.reelDir, "publish.json"), "utf8"), before);
});

test("CLI update and replace parse their flags", async (t) => {
  const f = fixture({ approved: true, record: ytPublished, publish: { dry_run: true } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const update = await runCli(f, ["update", f.reelId, "--target", "youtube", "--dry-run"]);
  assert.equal(update.code, 0);
  assert.ok(update.stdout.includes("part=snippet"));
  const replace = await runCli(f, ["publish", f.reelId, "--target", "youtube", "--replace", "--dry-run"]);
  assert.equal(replace.code, 0);
  assert.ok(replace.stdout.includes("DELETE"));
  const ig = await runCli(f, ["update", f.reelId, "--target", "instagram"]);
  assert.equal(ig.code, 2);
});

// ------------------------------------------------------------------ scheduling + post features

function youtubeUploadRoutes(videoId = "vid-s"): Route[] {
  return [
    route("POST", /^https:\/\/oauth2\.googleapis\.com\/token$/, () => json({ access_token: "yt-access-token-123" })),
    route("POST", /\/upload\/youtube\/v3\/videos\?/, () => new Response("", {
      status: 200,
      headers: { location: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=sch" },
    })),
    route("PUT", /upload_id=sch$/, () => json({ id: videoId }, 201)),
    route("POST", /\/upload\/youtube\/v3\/thumbnails\/set\?/, () => json({})),
  ];
}

function readFeaturesFile(f: Fixture): Record<string, any> {
  return JSON.parse(readFileSync(join(f.reelDir, "insights", "features.json"), "utf8"));
}

test("publish --at youtube: uploads private with status.publishAt and records scheduled_for", async (t) => {
  const f = fixture({
    approved: true, env: YT_ENV, caption: "Why does this work?\nSave this for later\n#garden #tips",
    config: { insights: { timezone: "Asia/Tokyo" } },
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp(youtubeUploadRoutes());
  const code = await runner(f, fetchImpl, { publish: { enabled: ["youtube"], youtube: { privacy: "public" } } })
    .publish(f.reelId, { target: "youtube", at: "2026-12-12T09:30:00+09:00" });
  assert.equal(code, 0);
  const init = calls.find((call) => call.method === "POST" && call.url.includes("/upload/youtube/v3/videos?"))!;
  const payload = JSON.parse(bodyText(init.body)) as { status: Record<string, unknown> };
  assert.equal(payload.status.privacyStatus, "private", "publishAt requires private, even when the config says public");
  assert.equal(payload.status.publishAt, "2026-12-12T00:30:00.000Z");

  const record = readPublishRecord(f.contentRoot, f.reelId)!;
  assert.equal(record.targets.youtube.status, "scheduled");
  assert.equal(record.targets.youtube.scheduled_for, "2026-12-12T00:30:00.000Z");
  assert.equal(record.targets.youtube.published_at, null);
  assert.equal(record.targets.youtube.remote_id, "vid-s");
  assert.ok(auditLines(f).some((a) => a.action === "publish" && a.result === "scheduled" && a.scheduled_for === "2026-12-12T00:30:00.000Z"));

  // The post-feature snapshot uses the go-public time in the configured zone.
  const features = readFeaturesFile(f);
  assert.equal(features.targets.youtube.time.source, "scheduled_for");
  assert.equal(features.targets.youtube.time.hour, 9);
  assert.equal(features.targets.youtube.time.weekday, "Sat");
  assert.equal(features.targets.youtube.time.time_bucket, "morning");
  assert.equal(features.caption.first_line_style, "question");
  assert.equal(features.caption.ask_type, "save");
  assert.deepEqual(features.hashtags, { list: ["garden", "tips"], count: 2 });

  // A scheduled video counts as live: publishing it again is refused without HTTP.
  const again = fakeHttp([]);
  const refused = await runner(f, again.fetchImpl, { publish: { enabled: ["youtube"] } }).publish(f.reelId, { target: "youtube" });
  assert.equal(refused, 3);
  assert.equal(again.calls.length, 0);

  // Once publishAt has passed, run-scheduled records it as published (no API call).
  const later = fakeHttp([]);
  const ran = await runner(f, later.fetchImpl, { publish: { enabled: ["youtube"] }, now: () => new Date("2026-12-12T01:00:00.000Z") })
    .runScheduled();
  assert.equal(ran, 0);
  assert.equal(later.calls.length, 0);
  const live = readPublishRecord(f.contentRoot, f.reelId)!;
  assert.equal(live.targets.youtube.status, "published");
  assert.equal(live.targets.youtube.published_at, "2026-12-12T00:30:00.000Z");
});

test("publish --at refuses a time without a zone, in the past, or with --replace (exit 2, no HTTP)", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp([]);
  const logs: string[] = [];
  const r = runner(f, fetchImpl, { log: logs });
  assert.equal(await r.publish(f.reelId, { target: "youtube", at: "2026-12-20T18:30:00" }), 2);
  assert.equal(await r.publish(f.reelId, { target: "youtube", at: "2026-12-01T18:30:00Z" }), 2);
  assert.equal(await r.publish(f.reelId, { target: "youtube", at: "2026-12-20T18:30:00Z", replace: true }), 2);
  assert.equal(calls.length, 0);
  assert.ok(logs.some((l) => /time zone/.test(l)));
  assert.ok(logs.some((l) => /future/.test(l)));
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)!.targets.youtube.status, "not_published");
});

test("publish --at instagram stores a pending entry; run-scheduled publishes it only when due", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const none = fakeHttp([]);
  const logs: string[] = [];
  const code = await runner(f, none.fetchImpl, { publish: { enabled: ["instagram"] }, log: logs })
    .publish(f.reelId, { target: "instagram", at: "2026-12-11T18:00:00Z" });
  assert.equal(code, 0);
  assert.equal(none.calls.length, 0, "Instagram has no scheduling API: nothing is sent at schedule time");
  let record = readPublishRecord(f.contentRoot, f.reelId)!;
  assert.equal(record.targets.instagram.status, "scheduled");
  assert.equal(record.targets.instagram.scheduled_for, "2026-12-11T18:00:00.000Z");
  assert.equal(record.targets.instagram.remote_id, null);
  assert.ok(logs.some((l) => l.includes("run-scheduled")));

  // Not due yet: nothing happens.
  const early = fakeHttp([]);
  const earlyLogs: string[] = [];
  assert.equal(await runner(f, early.fetchImpl, { publish: { enabled: ["instagram"] }, log: earlyLogs }).runScheduled(), 0);
  assert.equal(early.calls.length, 0);
  assert.ok(earlyLogs.some((l) => l.includes("nothing due")));

  // A dry run of a due entry changes nothing.
  const dueAt = () => new Date("2026-12-11T18:05:00.000Z");
  const dry = fakeHttp([]);
  assert.equal(await runner(f, dry.fetchImpl, { publish: { enabled: ["instagram"] }, now: dueAt }).runScheduled({ dryRun: true }), 0);
  assert.equal(dry.calls.length, 0);
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)!.targets.instagram.status, "scheduled");

  // Due: published through the normal gated path.
  const ig = fakeHttp(instagramRoutes());
  assert.equal(await runner(f, ig.fetchImpl, { publish: { enabled: ["instagram"] }, now: dueAt }).runScheduled(), 0);
  record = readPublishRecord(f.contentRoot, f.reelId)!;
  assert.equal(record.targets.instagram.status, "published");
  assert.equal(record.targets.instagram.remote_id, "media-1");
  assert.equal(readFeaturesFile(f).targets.instagram.time.source, "published_at");
});

test("a scheduled dry run prints the plan and stores nothing", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const before = readFileSync(join(f.reelDir, "publish.json"), "utf8");
  const { fetchImpl, calls } = fakeHttp([]);
  const logs: string[] = [];
  const code = await runner(f, fetchImpl, { log: logs })
    .publish(f.reelId, { target: "all", at: "2026-12-20T13:00:00Z", dryRun: true });
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  assert.equal(readFileSync(join(f.reelDir, "publish.json"), "utf8"), before);
  assert.ok(logs.some((l) => l.includes("privacyStatus=private, publishAt=2026-12-20T13:00:00.000Z")));
  assert.ok(logs.some((l) => l.includes("would store a pending entry")));
});

test("a successful publish records features.json; a features problem never fails the publish", async (t) => {
  const f = fixture({ approved: true, env: YT_ENV, config: { insights: { timezone: "UTC" } } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl } = fakeHttp(youtubeUploadRoutes("vid-now"));
  assert.equal(await runner(f, fetchImpl, { publish: { enabled: ["youtube"] } }).publish(f.reelId, { target: "youtube" }), 0);
  const features = readFeaturesFile(f);
  assert.equal(features.targets.youtube.time.at, FIXED_NOW.toISOString());
  assert.equal(features.targets.youtube.time.hour, 12);
  assert.equal(features.title.text, "A demo reel title");

  // A broken insights config only produces a warning.
  const g = fixture({ approved: true, env: YT_ENV, config: { insights: { timezone: "Not/AZone" } } });
  t.after(() => rmSync(g.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const http = fakeHttp(youtubeUploadRoutes("vid-2"));
  assert.equal(await runner(g, http.fetchImpl, { publish: { enabled: ["youtube"] }, log: logs }).publish(g.reelId, { target: "youtube" }), 0);
  assert.ok(logs.some((l) => l.startsWith("warning: post features were not recorded")));
  assert.equal(readPublishRecord(g.contentRoot, g.reelId)!.targets.youtube.status, "published");
});

// ---- Instagram API with Facebook Login (publish.instagram.login = "facebook") ----

const FB_LOGIN = { enabled: ["instagram"], dry_run: false, instagram: { login: "facebook" } };

test("config: publish.instagram.login defaults to instagram and accepts facebook only", () => {
  assert.equal(normalizePublishConfig({}).instagram.login, "instagram");
  assert.equal(normalizePublishConfig({ instagram: { login: "instagram" } }).instagram.login, "instagram");
  assert.equal(normalizePublishConfig({ instagram: { login: "facebook" } }).instagram.login, "facebook");
  for (const bad of ["Facebook", "fb", "", 1, true, null]) {
    assert.throws(
      () => normalizePublishConfig({ instagram: { login: bad } }),
      /publish\.instagram\.login must be "instagram" or "facebook"/,
    );
  }
});

test("host allowlist and Graph base follow the login mode", async () => {
  assert.deepEqual(instagramHosts("instagram"), ["graph.instagram.com", "rupload.facebook.com"]);
  assert.deepEqual(instagramHosts(), INSTAGRAM_HOSTS);
  assert.deepEqual(instagramHosts("facebook"), ["graph.facebook.com", "rupload.facebook.com"]);
  assert.deepEqual(INSTAGRAM_FACEBOOK_LOGIN_HOSTS, ["graph.facebook.com", "rupload.facebook.com"]);
  assert.equal(instagramGraphBase("v23.0"), "https://graph.instagram.com/v23.0");
  assert.equal(instagramGraphBase("v23.0", "facebook"), "https://graph.facebook.com/v23.0");

  const fetchImpl = (async () => json({})) as typeof fetch;
  const ig = new HttpClient({ allowedHosts: instagramHosts("instagram"), fetchImpl });
  await assert.rejects(() => ig.json("https://graph.facebook.com/v23.0/me"), /host not allowed: graph\.facebook\.com/);
  const fb = new HttpClient({ allowedHosts: instagramHosts("facebook"), fetchImpl });
  await assert.rejects(() => fb.json("https://graph.instagram.com/v23.0/me"), /host not allowed: graph\.instagram\.com/);
  await fb.json("https://graph.facebook.com/v23.0/me");
  await fb.request("https://rupload.facebook.com/ig-api-upload/v23.0/c1", { method: "POST" });
});

test("Facebook Login: container, rupload, poll, publish and permalink use graph.facebook.com", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: FB_LOGIN });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const code = await runner(f, fetchImpl, { publish: FB_LOGIN }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);

  for (const call of calls) {
    assert.ok(
      call.url.startsWith("https://graph.facebook.com/v23.0/") || call.url.startsWith("https://rupload.facebook.com/"),
      `unexpected host in ${call.method} ${call.url}`,
    );
  }
  const quota = calls.find((call) => call.url.includes("/content_publishing_limit"));
  assert.equal(quota?.url, "https://graph.facebook.com/v23.0/17841400000000000/content_publishing_limit?fields=quota_usage,config");
  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.equal(container?.url, "https://graph.facebook.com/v23.0/17841400000000000/media");
  assert.equal(container?.headers.authorization, "Bearer SECRET-IG-TOKEN-12345");
  const form = new URLSearchParams(bodyText(container?.body));
  assert.equal(form.get("media_type"), "REELS");
  assert.equal(form.get("upload_type"), "resumable");
  const upload = calls.find((call) => call.url.includes("rupload.facebook.com"));
  assert.equal(upload?.url, "https://rupload.facebook.com/ig-api-upload/v23.0/container-1");
  assert.equal(upload?.headers.authorization, "OAuth SECRET-IG-TOKEN-12345");
  const poll = calls.find((call) => call.url.includes("?fields=status_code"));
  assert.equal(poll?.url, "https://graph.facebook.com/v23.0/container-1?fields=status_code,status");
  const publish = calls.find((call) => call.url.endsWith("/media_publish"));
  assert.equal(publish?.url, "https://graph.facebook.com/v23.0/17841400000000000/media_publish");
  const permalink = calls.find((call) => call.url.includes("fields=permalink"));
  assert.equal(permalink?.url, "https://graph.facebook.com/v23.0/media-1?fields=permalink");

  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "published");
  assert.equal(record?.targets.instagram.url, "https://www.instagram.com/reel/abc/");
});

test("Facebook Login: dry run plans graph.facebook.com calls with zero HTTP calls", async (t) => {
  const f = fixture({ approved: true });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { log: logs, publish: FB_LOGIN })
    .publish(f.reelId, { target: "instagram", dryRun: true });
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  const text = logs.join("\n");
  assert.ok(text.includes("https://graph.facebook.com/v23.0/<IG_USER_ID>/media"));
  assert.ok(text.includes("https://graph.facebook.com/v23.0/<media-id>?fields=permalink"));
  assert.ok(!text.includes("graph.instagram.com"));
});

test("Facebook Login: refresh-token makes no HTTP call, keeps .env and exits 0", async (t) => {
  const f = fixture({ env: IG_ENV, publish: FB_LOGIN });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const before = readFileSync(join(f.root, ".env"), "utf8");
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, { log: logs, publish: FB_LOGIN }).refreshToken("instagram");
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  assert.equal(readFileSync(join(f.root, ".env"), "utf8"), before);
  const text = logs.join("\n");
  assert.match(text, /does not expire/);
  assert.ok(!text.includes("SECRET-IG-TOKEN-12345"));
});

test("Facebook Login: auth help explains the Page token steps without a business portfolio", (t) => {
  const f = fixture({ publish: FB_LOGIN });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const code = runner(f, undefined, { log: logs, publish: FB_LOGIN }).auth("instagram");
  assert.equal(code, 5);
  const text = logs.join("\n");
  assert.match(text, /Graph API Explorer/);
  assert.match(text, /fb_exchange_token/);
  assert.match(text, /fields=access_token/);
  assert.match(text, /no business portfolio/);
});

// ---- upload_mode "video_url" and publish.instagram.transcode ----------------

test("Instagram video_url: the container carries video_url and cover_url, and no rupload call is made", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: VIDEO_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com" });
  const { fetchImpl, calls } = fakeHttp(videoUrlRoutes());
  const code = await runner(f, fetchImpl, {
    publish: VIDEO_URL_PUBLISH,
    spawnTunnel: () => fake.child,
    probeFetch: multiProbe(),
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);

  const container = calls.find((call) => call.method === "POST" && /\/media$/.test(call.url));
  assert.ok(container, "container create call exists");
  const form = new URLSearchParams(bodyText(container.body));
  assert.match(
    String(form.get("video_url")),
    /^https:\/\/quick-tunnel-demo\.trycloudflare\.com\/[0-9a-f]{32}\/reel\.mp4$/,
  );
  assert.match(
    String(form.get("cover_url")),
    /^https:\/\/quick-tunnel-demo\.trycloudflare\.com\/[0-9a-f]{32}\/cover\.png$/,
  );
  assert.equal(form.get("upload_type"), null, "video_url mode sends no upload_type");
  assert.equal(form.get("thumb_offset"), null);
  assert.equal(
    calls.some((call) => call.url.includes("rupload.facebook.com")),
    false,
    "video_url mode makes no resumable upload call",
  );
  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "published");
  assert.equal(auditLines(f).at(-1)?.cover, "cover_url");
  assert.ok(fake.wasKilled(), "the tunnel is killed once the container is processed");
});

test("Instagram video_url: a container ERROR includes the status text in the error and the audit", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: VIDEO_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com" });
  const { fetchImpl } = fakeHttp(videoUrlRoutes({
    poll: "ERROR",
    pollStatus: "Media upload has failed with error code 2207077",
  }));
  const code = await runner(f, fetchImpl, {
    publish: VIDEO_URL_PUBLISH,
    spawnTunnel: () => fake.child,
    probeFetch: multiProbe(),
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 1);

  const record = readPublishRecord(f.contentRoot, f.reelId);
  assert.equal(record?.targets.instagram.status, "failed");
  assert.ok(record?.targets.instagram.error?.includes("ERROR"));
  assert.ok(record?.targets.instagram.error?.includes("Media upload has failed with error code 2207077"));
  const last = auditLines(f).at(-1);
  assert.equal(last?.result, "failed");
  assert.ok(JSON.stringify(last).includes("2207077"), "the audit carries the status text");
  assert.ok(fake.wasKilled());
});

test("Instagram video_url: the poll uses the video_url poll timeout", async (t) => {
  const f = fixture({
    approved: true,
    env: IG_ENV,
    publish: { instagram: VIDEO_URL_PUBLISH.instagram, http: { video_url_poll_timeout_ms: 100 } },
  });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com" });
  const { fetchImpl } = fakeHttp(videoUrlRoutes({ stuck: true }));
  const code = await runner(f, fetchImpl, {
    publish: { instagram: VIDEO_URL_PUBLISH.instagram, http: { video_url_poll_timeout_ms: 100 } },
    spawnTunnel: () => fake.child,
    probeFetch: multiProbe(),
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 1);
  assert.ok(readPublishRecord(f.contentRoot, f.reelId)?.targets.instagram.error?.includes("within 100 ms"));
  assert.ok(fake.wasKilled());
});

test("Instagram video_url: a publish tunnel that does not start fails the publish", async (t) => {
  const f = fixture({ approved: true, env: IG_ENV, publish: VIDEO_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp(videoUrlRoutes());
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish: VIDEO_URL_PUBLISH,
    spawnTunnel: () => {
      throw new Error("spawn failed");
    },
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 1, "in video_url mode the video itself needs the tunnel");
  assert.ok(logs.join("\n").includes("the publish tunnel did not start"));
  assert.equal(
    calls.some((call) => call.method === "POST" && /\/media$/.test(call.url)),
    false,
    "no container is created without the tunnel",
  );
  assert.equal(auditLines(f).at(-1)?.result, "failed");
});

test("Instagram transcode: the transcode output is what the resumable upload sends, and the temp file is removed", async (t) => {
  const transcode = ["ffmpeg", "-i", "{in}", "-c:v", "libx264", "{out}"];
  const f = fixture({ approved: true, env: IG_ENV, publish: { instagram: { transcode } } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const spawnCalls: string[][] = [];
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const code = await runner(f, fetchImpl, {
    publish: { instagram: { transcode } },
    spawnTranscode: (argv) => {
      spawnCalls.push(argv);
      writeFileSync(argv.at(-1)!, Buffer.from("TRANSCODED-BYTES"));
      return fakeExitChild(0);
    },
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0]![0], "ffmpeg");
  assert.equal(spawnCalls[0]![2], join(f.reelDir, "reel.mp4"), "{in} became the render path");
  assert.notEqual(spawnCalls[0]!.at(-1), join(f.reelDir, "reel.mp4"), "{out} is a temp file");
  assert.throws(() => statSync(spawnCalls[0]!.at(-1)!), undefined, "the temp file is deleted afterwards");

  const upload = calls.find((call) => call.url.includes("rupload.facebook.com"));
  assert.ok(upload, "the resumable upload still happens");
  assert.equal(bodyText(upload.body), "TRANSCODED-BYTES");
  assert.equal(upload.headers.file_size, String(Buffer.byteLength("TRANSCODED-BYTES")));
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.instagram.status, "published");
});

test("Instagram transcode: a failing transcode fails the publish with the tool's message", async (t) => {
  const transcode = ["ffmpeg", "-i", "{in}", "{out}"];
  const f = fixture({ approved: true, env: IG_ENV, publish: { instagram: { transcode } } });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp(instagramRoutes());
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish: { instagram: { transcode } },
    spawnTranscode: () => fakeExitChild(1, "encoder exploded"),
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 1);
  assert.ok(logs.join("\n").includes("the transcode command failed with exit code 1"));
  assert.ok(logs.join("\n").includes("encoder exploded"));
  assert.equal(
    calls.some((call) => call.method === "POST" && /\/media$/.test(call.url)),
    false,
    "no container is created when the transcode failed",
  );
  assert.equal(auditLines(f).at(-1)?.result, "failed");
});

test("Instagram transcode: video_url mode serves the transcode output and removes the temp file", async (t) => {
  const transcode = ["ffmpeg", "-i", "{in}", "{out}"];
  const publish = { instagram: { ...VIDEO_URL_PUBLISH.instagram, transcode } };
  const f = fixture({ approved: true, env: IG_ENV, publish });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const spawnCalls: string[][] = [];
  const fake = fakeTunnelChild({ url: "https://quick-tunnel-demo.trycloudflare.com" });
  const { fetchImpl } = fakeHttp(videoUrlRoutes());
  const code = await runner(f, fetchImpl, {
    publish,
    spawnTunnel: () => fake.child,
    spawnTranscode: (argv) => {
      spawnCalls.push(argv);
      writeFileSync(argv.at(-1)!, Buffer.from("TRANSCODED-BYTES"));
      return fakeExitChild(0);
    },
    probeFetch: multiProbe(),
  }).publish(f.reelId, { target: "instagram" });
  assert.equal(code, 0);
  assert.equal(spawnCalls.length, 1);
  assert.throws(() => statSync(spawnCalls[0]!.at(-1)!), undefined, "the temp file is deleted afterwards");
  assert.equal(readPublishRecord(f.contentRoot, f.reelId)?.targets.instagram.status, "published");
});

test("publish tunnel: serves the video with HTTP Range support", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "reel-it-range-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const videoPath = join(root, "reel.mp4");
  const videoBytes = Buffer.from("0123456789abcdefghij");
  writeFileSync(videoPath, videoBytes);
  const fake = fakeTunnelChild({ url: "https://range-tunnel.trycloudflare.com" });
  const tunnel = await startPublishTunnel({
    files: [{ name: "reel.mp4", filePath: videoPath, contentType: "video/mp4" }],
    argv: ["fake-tunnel", "--url", "http://127.0.0.1:{port}"],
    urlPattern: DEFAULT_COVER_TUNNEL_URL_REGEX,
    warmupMs: 0,
    readyTimeoutMs: 100,
    probeFetch: okProbe("video/mp4"),
    spawner: () => fake.child,
  });
  try {
    const base = `http://127.0.0.1:${tunnel.localPort}${tunnel.paths["reel.mp4"]}`;
    const full = await fetch(base);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-length"), "20");
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), videoBytes);

    const part = await fetch(base, { headers: { range: "bytes=2-5" } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get("content-range"), "bytes 2-5/20");
    assert.equal(part.headers.get("content-length"), "4");
    assert.equal(Buffer.from(await part.arrayBuffer()).toString(), "2345");

    const tail = await fetch(base, { headers: { range: "bytes=-4" } });
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get("content-range"), "bytes 16-19/20");
    assert.equal(Buffer.from(await tail.arrayBuffer()).toString(), "ghij");

    const open = await fetch(base, { headers: { range: "bytes=18-" } });
    assert.equal(open.status, 206);
    assert.equal(open.headers.get("content-range"), "bytes 18-19/20");
    assert.equal(Buffer.from(await open.arrayBuffer()).toString(), "ij");

    const bad = await fetch(base, { headers: { range: "bytes=50-60" } });
    assert.equal(bad.status, 416);
    assert.equal(bad.headers.get("content-range"), "bytes */20");

    const head = await fetch(base, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get("content-length"), "20");
  } finally {
    await tunnel.close();
  }
  assert.ok(fake.wasKilled());
});

test("dry run with upload_mode video_url prints video_url and no rupload line", async (t) => {
  const f = fixture({ approved: true, publish: VIDEO_URL_PUBLISH });
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const logs: string[] = [];
  const { fetchImpl, calls } = fakeHttp([]);
  const code = await runner(f, fetchImpl, {
    log: logs,
    publish: VIDEO_URL_PUBLISH,
    spawnTunnel: () => {
      throw new Error("a dry run must not start the tunnel");
    },
  }).publish(f.reelId, { target: "instagram", dryRun: true });
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  const text = logs.join("\n");
  assert.match(text, /video_url=<tunnel>\/[0-9a-f]{32}\/reel\.mp4/);
  assert.match(text, /cover_url=<tunnel>\/[0-9a-f]{32}\/cover\.png/);
  assert.ok(!text.includes("rupload.facebook.com"));
});

test("config: upload_mode, transcode and video_url_poll_timeout_ms validate", () => {
  const defaults = normalizePublishConfig({});
  assert.equal(defaults.instagram.upload_mode, "resumable");
  assert.deepEqual(defaults.instagram.transcode, []);
  assert.equal(defaults.http.video_url_poll_timeout_ms, 900000);

  const transcode = ["ffmpeg", "-i", "{in}", "-c:v", "libx264", "{out}"];
  const tuned = normalizePublishConfig({
    instagram: { upload_mode: "video_url", transcode },
    http: { video_url_poll_timeout_ms: 1500000 },
  });
  assert.equal(tuned.instagram.upload_mode, "video_url");
  assert.deepEqual(tuned.instagram.transcode, transcode);
  assert.equal(tuned.http.video_url_poll_timeout_ms, 1500000);

  assert.throws(
    () => normalizePublishConfig({ instagram: { upload_mode: "chunked" } }),
    /upload_mode must be "resumable" or "video_url"/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { transcode: ["ffmpeg"] } }),
    /transcode must contain an "\{in\}" and an "\{out\}" placeholder/,
  );
  assert.throws(
    () => normalizePublishConfig({ instagram: { transcode: "ffmpeg" } }),
    /transcode must be a non-empty array/,
  );
  assert.throws(
    () => normalizePublishConfig({ http: { video_url_poll_timeout_ms: 0 } }),
    /video_url_poll_timeout_ms must be a positive number/,
  );
});
