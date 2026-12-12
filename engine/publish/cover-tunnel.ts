// The public cover URL for `cover_mode: "cover_url"`.
//
// The Instagram Graph API accepts a reel's designed cover only as `cover_url`:
// a public https image URL that Instagram fetches while it processes the
// container. The publisher has no hosted storage, so for the length of the
// publish call it serves exactly one file — the reel's cover image — from a
// loopback HTTP server on 127.0.0.1 at an unguessable random path, and exposes
// that server through a short-lived tunnel command from the config
// (`publish.instagram.cover_tunnel`). The public URL is parsed from the
// tunnel's output, sent as `cover_url`, and the tunnel is always killed and the
// server closed once the container is FINISHED — including on errors and
// SIGINT. The access token never goes near the tunnel: only the image is
// served, and only while the publish call runs.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";

/** How long to wait for the tunnel to print a public https URL. */
export const COVER_TUNNEL_TIMEOUT_MS = 30_000;

/** Starts the tunnel process for one cover publish. Injectable in tests. */
export type TunnelSpawner = (argv: string[]) => ChildProcess;

export function defaultTunnelSpawner(argv: string[]): ChildProcess {
  return spawn(argv[0]!, argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
}

/** Content-Type for the served cover image, from the file extension. */
export function coverContentType(coverPath: string): string {
  return /\.jpe?g$/i.test(coverPath) ? "image/jpeg" : "image/png";
}

export interface CoverTunnelHandle {
  /** Public https base URL parsed from the tunnel output, without a trailing slash. */
  url: string;
  /** Random unguessable path served under the public URL. */
  path: string;
  /** Loopback port the one-file server listens on. */
  localPort: number;
  /** Kill the tunnel and close the server; idempotent. */
  close(): Promise<void>;
}

export interface StartCoverTunnelOptions {
  /** Absolute path of the single image file to serve. */
  coverPath: string;
  /** Tunnel argv; every `{port}` in every argument becomes the local port. */
  argv: string[];
  /** Matches the public https URL in the tunnel's stdout/stderr. */
  urlPattern: string | RegExp;
  timeoutMs?: number;
  spawner?: TunnelSpawner;
}

/**
 * Serve one image file locally and expose it through a tunnel. Resolves once
 * the tunnel printed a public URL. On any failure the server and tunnel are
 * cleaned up before the error is rethrown, so a failed start leaves nothing
 * behind. The caller must call `close()` when the container is processed.
 */
export async function startCoverTunnel(opts: StartCoverTunnelOptions): Promise<CoverTunnelHandle> {
  const argv = opts.argv.map((part) => part.trim()).filter(Boolean);
  if (argv.length === 0 || !argv.some((part) => part.includes("{port}"))) {
    throw new Error('the cover tunnel command is not configured (expected an argv array with a "{port}" placeholder)');
  }
  const pattern = typeof opts.urlPattern === "string" ? new RegExp(opts.urlPattern) : opts.urlPattern;
  const timeoutMs = opts.timeoutMs ?? COVER_TUNNEL_TIMEOUT_MS;
  const path = `/${randomBytes(16).toString("hex")}/cover.png`;
  const contentType = coverContentType(opts.coverPath);

  const server = createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0]!;
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "content-type": "text/plain" });
      res.end("method not allowed");
      return;
    }
    if (pathname !== path) {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("not found");
      return;
    }
    readFile(opts.coverPath).then(
      (bytes) => {
        res.writeHead(200, { "content-type": contentType, "content-length": String(bytes.length) });
        res.end(req.method === "HEAD" ? undefined : bytes);
      },
      () => {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end("not found");
      },
    );
  });
  // After listen, an unexpected server error must not crash the process.
  server.on("error", () => {});

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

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

  return { url, path, localPort: port, close: closeAll };
}
