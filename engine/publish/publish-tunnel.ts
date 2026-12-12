// The public media URLs for `cover_mode: "cover_url"` and
// `upload_mode: "video_url"`.
//
// The Instagram Graph API takes a reel cover only as `cover_url` and (in
// video_url upload mode) the video itself only as `video_url`: public https
// URLs that Instagram fetches while it processes the container. The publisher
// has no hosted storage, so for the length of the publish call it serves those
// files from a loopback HTTP server on 127.0.0.1 at unguessable random paths,
// and exposes that server through a short-lived tunnel command from the config
// (`publish.instagram.cover_tunnel`). One tunnel serves everything a publish
// needs — the cover and, in video_url mode, the mp4 (with HTTP Range support).
// The public URL is parsed from the tunnel's output, the URLs are probed until
// they are actually reachable (Meta fetches them immediately, and a fresh
// tunnel hostname is usually not resolvable publicly yet), and the tunnel is
// always killed and the server closed once the container is FINISHED —
// including on errors and SIGINT. The access token never goes near the tunnel:
// only the media files are served, and only while the publish call runs.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { createServer, type Server } from "node:http";

/** How long to wait for the tunnel to print a public https URL. */
export const TUNNEL_URL_TIMEOUT_MS = 30_000;

/** Wait between reachability probes of the public media URLs. */
export const TUNNEL_PROBE_INTERVAL_MS = 3_000;

/** Per-probe timeout: a probe must never outlive the ready window alone. */
export const TUNNEL_PROBE_TIMEOUT_MS = 10_000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Starts a tunnel process for one publish. Injectable in tests. */
export type TunnelSpawner = (argv: string[]) => ChildProcess;

export function defaultTunnelSpawner(argv: string[]): ChildProcess {
  return spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
}

/** Content-Type for a served cover image, from the file extension. */
export function coverContentType(coverPath: string): string {
  return /\.jpe?g$/i.test(coverPath) ? "image/jpeg" : "image/png";
}

/** One media file the tunnel serves during a publish. */
export interface PublishTunnelFile {
  /** Public file name under the random token path, e.g. "cover.png" or "reel.mp4". */
  name: string;
  /** Absolute local path of the file to serve. */
  filePath: string;
  /** Content-Type served for this file. */
  contentType: string;
}

export interface PublishTunnelHandle {
  /** Public https base URL parsed from the tunnel output, without a trailing slash. */
  url: string;
  /** Public path per file name, e.g. paths["cover.png"] === "/<token>/cover.png". */
  paths: Record<string, string>;
  /** Loopback port the file server listens on. */
  localPort: number;
  /** Kill the tunnel and close the server; idempotent. */
  close(): Promise<void>;
}

export interface StartPublishTunnelOptions {
  /** The files to serve; at least one. */
  files: PublishTunnelFile[];
  /** Tunnel argv; every `{port}` in every argument becomes the local port. */
  argv: string[];
  /** Matches the public https URL in the tunnel's stdout/stderr. */
  urlPattern: string | RegExp;
  timeoutMs?: number;
  /**
   * Wait after the URL is parsed before the first probe: a fresh tunnel
   * hostname needs a moment to resolve publicly. Default 10_000.
   */
  warmupMs?: number;
  /** Probe until every public URL serves its file, at most this long. Default 60_000. */
  readyTimeoutMs?: number;
  /** Injectable fetch for the reachability probes (tests; default global fetch). */
  probeFetch?: typeof fetch;
  spawner?: TunnelSpawner;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** `bytes=start-end`, `bytes=start-` or `bytes=-suffix`; null when absent. */
function parseRange(
  header: string | undefined,
  total: number,
): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return "invalid";
  const [, startText, endText] = match;
  if (startText === "" && endText === "") return "invalid";
  if (startText === "") {
    if (total === 0) return "invalid";
    const suffix = Number(endText);
    if (suffix === 0) return "invalid";
    return { start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(startText);
  if (start >= total) return "invalid";
  const end = endText === "" ? total - 1 : Math.min(Number(endText), total - 1);
  if (end < start) return "invalid";
  return { start, end };
}

/**
 * True when the public URL answers HTTP 200 with the expected content-type —
 * the check Meta's fetch must pass before the container is created.
 */
async function tunnelFileReady(
  fetchFn: typeof fetch,
  base: string,
  path: string,
  typePrefix: string,
): Promise<boolean> {
  try {
    const response = await fetchFn(`${base}${path}`, {
      redirect: "follow",
      signal: AbortSignal.timeout(TUNNEL_PROBE_TIMEOUT_MS),
    });
    const type = String(response.headers.get("content-type") ?? "");
    const ok = response.status === 200 && type.startsWith(typePrefix);
    await response.arrayBuffer().catch(() => {});
    return ok;
  } catch {
    return false;
  }
}

/**
 * Serve one or more files locally and expose them through a tunnel. Resolves
 * once the tunnel printed a public URL that is actually reachable for every
 * file: after a warmup wait, each URL is probed until it serves its file,
 * because Meta fetches the URLs immediately when the container is created and
 * a fresh tunnel hostname may not resolve publicly yet. On any failure the
 * server and tunnel are cleaned up before the error is rethrown, so a failed
 * start leaves nothing behind. The caller must call `close()` when the
 * container is processed.
 */
export async function startPublishTunnel(opts: StartPublishTunnelOptions): Promise<PublishTunnelHandle> {
  const files = opts.files;
  if (files.length === 0) throw new Error("the publish tunnel needs at least one file to serve");
  const argv = opts.argv.map((part) => part.trim()).filter(Boolean);
  if (argv.length === 0 || !argv.some((part) => part.includes("{port}"))) {
    throw new Error('the cover tunnel command is not configured (expected an argv array with a "{port}" placeholder)');
  }
  const pattern = typeof opts.urlPattern === "string" ? new RegExp(opts.urlPattern) : opts.urlPattern;
  const timeoutMs = opts.timeoutMs ?? TUNNEL_URL_TIMEOUT_MS;
  const token = randomBytes(16).toString("hex");

  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0]!;
    const file = files.find((candidate) => pathname === `/${token}/${candidate.name}`);
    if (!file) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    let total = 0;
    try {
      total = statSync(file.filePath).size;
    } catch {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    const baseHeaders = {
      "content-type": file.contentType,
      "accept-ranges": "bytes",
    };
    if (req.method === "HEAD") {
      res.writeHead(200, { ...baseHeaders, "content-length": String(total) });
      res.end();
      return;
    }
    const range = parseRange(req.headers.range, total);
    if (range === "invalid") {
      res.writeHead(416, { ...baseHeaders, "content-range": `bytes */${total}` });
      res.end();
      return;
    }
    if (range) {
      res.writeHead(206, {
        ...baseHeaders,
        "content-range": `bytes ${range.start}-${range.end}/${total}`,
        "content-length": String(range.end - range.start + 1),
      });
      createReadStream(file.filePath, { start: range.start, end: range.end })
        .on("error", () => res.destroy())
        .pipe(res);
      return;
    }
    res.writeHead(200, { ...baseHeaders, "content-length": String(total) });
    createReadStream(file.filePath).on("error", () => res.destroy()).pipe(res);
  });
  // After listen, an unexpected server error must not crash the process.
  server.on("error", () => {});

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  const paths: Record<string, string> = {};
  for (const file of files) paths[file.name] = `/${token}/${file.name}`;

  let child: ChildProcess | null = null;
  const closeServer = (): Promise<void> =>
    new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  const killChild = (): void => {
    try {
      child?.kill();
    } catch {
      // A dead tunnel process is already the desired state.
    }
  };
  let closed = false;
  const closeAll = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (sigintInstalled) {
      sigintInstalled = false;
      process.removeListener("SIGINT", onSigint);
    }
    killChild();
    await closeServer();
  };

  const onSigint = (): void => {
    void closeAll().then(() => process.exit(130));
  };
  let sigintInstalled = false;
  process.once("SIGINT", onSigint);
  sigintInstalled = true;

  try {
    child = (opts.spawner ?? defaultTunnelSpawner)(
      argv.map((part) => part.replaceAll("{port}", String(port))),
    );
  } catch (error) {
    await closeAll();
    throw error instanceof Error ? error : new Error(String(error));
  }

  let url: string;
  try {
    url = await new Promise<string>((resolve, reject) => {
      let settled = false;
      let text = "";
      const timer = setTimeout(() => {
        settleReject(new Error(`the cover tunnel did not print a public https URL within ${timeoutMs} ms`));
      }, timeoutMs);
      const cleanup = (): void => {
        clearTimeout(timer);
        child?.off("exit", onExit);
        child?.off("error", onError);
        for (const stream of [child?.stdout, child?.stderr]) {
          stream?.off("data", onData);
          stream?.off("end", onEnd);
        }
      };
      const settleResolve = (value: string): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };
      const settleReject = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onData = (chunk: string | Buffer): void => {
        text += chunk.toString();
        const match = pattern.exec(text);
        if (match?.[0]) settleResolve(match[0].replace(/\/+$/, ""));
      };
      const onEnd = (): void => {
        const match = pattern.exec(text);
        if (match?.[0]) settleResolve(match[0].replace(/\/+$/, ""));
        else settleReject(new Error("the cover tunnel exited before printing a public https URL"));
      };
      const onExit = (): void => onEnd();
      const onError = (error: Error): void => settleReject(error);

      child?.once("exit", onExit);
      child?.once("error", onError);
      for (const stream of [child?.stdout, child?.stderr]) {
        stream?.on("data", onData);
        stream?.on("end", onEnd);
      }
    });
  } catch (error) {
    await closeAll();
    throw error instanceof Error ? error : new Error(String(error));
  }

  // Freshly printed tunnel hostnames may not resolve publicly yet, and Meta
  // fetches the URLs the moment the container is created: warm up, then probe
  // every file until its URL serves it. Never ready -> throw, and the
  // publisher falls back (cover) or fails (video) with a clear error.
  const sleepFn = opts.sleep ?? defaultSleep;
  const nowFn = opts.now ?? Date.now;
  const probeFetch = opts.probeFetch ?? fetch;
  const warmupMs = opts.warmupMs ?? 10_000;
  const readyTimeoutMs = opts.readyTimeoutMs ?? 60_000;
  try {
    if (warmupMs > 0) await sleepFn(warmupMs);
    const deadline = nowFn() + readyTimeoutMs;
    const maxProbes = Math.max(1, Math.ceil(readyTimeoutMs / Math.max(1, TUNNEL_PROBE_INTERVAL_MS)) + 1);
    let probes = 0;
    for (;;) {
      const ready = await Promise.all(
        files.map((file) =>
          tunnelFileReady(probeFetch, url, paths[file.name]!, file.contentType.split("/")[0]!),
        ),
      );
      if (ready.every(Boolean)) break;
      probes += 1;
      if (probes >= maxProbes || nowFn() >= deadline) {
        throw new Error(
          `the cover tunnel URL did not serve the file(s) within ${readyTimeoutMs} ms `
          + `(after a ${warmupMs} ms warmup; ${probes} probe${probes === 1 ? "" : "s"} failed)`,
        );
      }
      await sleepFn(TUNNEL_PROBE_INTERVAL_MS);
    }
  } catch (error) {
    await closeAll();
    throw error instanceof Error ? error : new Error(String(error));
  }

  return { url, paths, localPort: port, close: closeAll };
}
