// YouTube Shorts publishing through the Data API v3.
//
// OAuth: an installed-app loopback flow (`auth youtube`) writes a refresh token
// to .env. Upload: a resumable videos.insert session (init, then PUT bytes,
// resuming on HTTP 308), followed by a non-fatal thumbnail set.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { authHeader, formEncode, HttpError, HttpClient, type Log } from "./http.ts";
import { loadProjectEnv, readSecret, upsertEnvFile, envFilePath } from "./env.ts";
import type { ReelInputs } from "./reel.ts";
import { EXIT, PublishRefusal, type PublishStatus, type YouTubeConfig } from "./types.ts";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";
const THUMBNAIL_URL = "https://www.googleapis.com/upload/youtube/v3/thumbnails/set";

export const YOUTUBE_SCOPES = [
  "https://www.googleapis.com/auth/youtube.upload",
  "https://www.googleapis.com/auth/youtube.readonly",
];

export interface YouTubeCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface YouTubeAuthResult {
  written: string[];
}

export interface YouTubePublishOptions {
  inputs: ReelInputs;
  config: YouTubeConfig;
  accessToken: string;
  client: HttpClient;
  log: (line: string) => void;
  onAttempt?: () => void;
  onState?: (status: PublishStatus) => void;
  onThumbnail?: (ok: boolean, error?: string) => void;
}

export interface YouTubePublishResult {
  remoteId: string;
  url: string;
}

export function buildYouTubeAuthUrl(clientId: string, redirectUri: string, state: string): string {
  const scope = YOUTUBE_SCOPES.join(" ").replace(/ /g, "%20");
  return `${AUTH_URL}?client_id=${encodeURIComponent(clientId)}`
    + `&redirect_uri=${redirectUri}`
    + `&response_type=code`
    + `&scope=${scope}`
    + `&access_type=offline`
    + `&prompt=consent`
    + `&state=${encodeURIComponent(state)}`;
}

export type YouTubeCallback =
  | { action: "ignore"; reason: string }
  | { action: "error"; error: string }
  | { action: "code"; code: string };

/**
 * Classify a loopback callback. Anything other than the root path with the
 * expected state is ignored (the server answers 400 and keeps waiting).
 */
export function classifyYouTubeCallback(rawUrl: string, expectedState: string): YouTubeCallback {
  let url: URL;
  try {
    url = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return { action: "ignore", reason: "invalid callback URL" };
  }
  if (url.pathname !== "/") return { action: "ignore", reason: "not the callback path" };
  const state = url.searchParams.get("state");
  if (!state || state !== expectedState) return { action: "ignore", reason: "state mismatch" };
  const error = url.searchParams.get("error");
  if (error) return { action: "error", error };
  const code = url.searchParams.get("code");
  if (!code) return { action: "ignore", reason: "missing code" };
  return { action: "code", code };
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function truncateCodePoints(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length <= max ? value : chars.slice(0, max).join("");
}

/** Keep ` #Shorts` and stay within YouTube's 100-character title limit. */
export function youtubeTitle(rawTitle: string): string {
  const suffix = " #Shorts";
  const base = (rawTitle || "Short")
    .replace(/\s*#Shorts\s*$/i, "")
    .replace(/[<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim() || "Short";
  const room = 100 - codePointLength(suffix);
  return `${truncateCodePoints(base, room).trimEnd()}${suffix}`;
}

export function buildYouTubeVideoPayload(inputs: ReelInputs, config: YouTubeConfig): Record<string, unknown> {
  const status: Record<string, unknown> = {
    privacyStatus: config.privacy,
    selfDeclaredMadeForKids: config.made_for_kids,
  };
  if (config.synthetic_media !== null) status.containsSyntheticMedia = config.synthetic_media;
  return {
    snippet: {
      title: youtubeTitle(inputs.title || inputs.reelId),
      description: truncateCodePoints(inputs.caption, 5000),
      categoryId: config.category_id,
    },
    status,
  };
}

export interface RefreshYouTubeOptions {
  client: HttpClient;
  credentials: YouTubeCredentials;
}

export async function refreshYouTubeAccessToken(opts: RefreshYouTubeOptions): Promise<string> {
  const body = await opts.client.json<{ access_token?: string }>(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: formEncode({
      grant_type: "refresh_token",
      client_id: opts.credentials.clientId,
      client_secret: opts.credentials.clientSecret,
      refresh_token: opts.credentials.refreshToken,
    }),
  });
  if (!body?.access_token) throw new Error("YouTube token refresh returned no access_token");
  return String(body.access_token);
}

function parseRangeEnd(range: string | null): number | null {
  if (!range) return null;
  const match = range.match(/bytes=(\d+)-(\d+)/);
  if (!match) return null;
  const end = Number(match[2]);
  return Number.isFinite(end) ? end : null;
}

function parseVideoId(text: string): string {
  if (!text.trim()) return "";
  try {
    const parsed = JSON.parse(text) as { id?: string };
    return parsed?.id ? String(parsed.id) : "";
  } catch {
    return "";
  }
}

function readBytes(path: string, label: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new Error(`could not read ${label}`);
  }
}

export async function uploadToYouTube(opts: YouTubePublishOptions): Promise<YouTubePublishResult> {
  const { client, config, inputs, accessToken } = opts;
  const renderPath = inputs.renderPath;
  if (!renderPath) throw new Error("render mp4 missing");
  const bytes = readBytes(renderPath, "the render mp4");
  opts.onState?.("uploading");
  opts.onAttempt?.();

  const initUrl = `${UPLOAD_URL}?uploadType=resumable&part=snippet,status`
    + `&notifySubscribers=${config.notify_subscribers ? "true" : "false"}`;
  const init = await client.request(initUrl, {
    method: "POST",
    headers: {
      ...authHeader(accessToken),
      "content-type": "application/json; charset=UTF-8",
      "x-upload-content-type": "video/mp4",
      "x-upload-content-length": String(bytes.length),
    },
    body: JSON.stringify(buildYouTubeVideoPayload(inputs, config)),
  });
  const initText = await init.text();
  if (!init.ok) {
    throw new HttpError(
      init.status,
      client.redact(`YouTube resumable init failed (HTTP ${init.status}): ${initText.slice(0, 1000)}`),
    );
  }
  const location = init.headers.get("location");
  if (!location) throw new Error("YouTube resumable init returned no Location header");

  opts.onState?.("processing");
  let offset = 0;
  let resumes = 0;
  let videoId = "";
  for (;;) {
    const chunk = bytes.subarray(offset);
    const headers: Record<string, string> = {
      ...authHeader(accessToken),
      "content-type": "video/mp4",
    };
    if (offset > 0) headers["content-range"] = `bytes ${offset}-${bytes.length - 1}/${bytes.length}`;
    const response = await client.request(location, { method: "PUT", headers, body: chunk });
    const text = await response.text();
    if (response.status === 200 || response.status === 201) {
      videoId = parseVideoId(text);
      if (!videoId) throw new Error("YouTube upload returned no video id");
      break;
    }
    if (response.status === 308) {
      const end = parseRangeEnd(response.headers.get("range"));
      if (end !== null) offset = end + 1;
      resumes += 1;
      if (resumes > 5) throw new Error("YouTube resumable upload did not complete after 5 resume attempts");
      if (offset >= bytes.length) throw new Error("YouTube resumable upload reported all bytes received without a video id");
      continue;
    }
    throw new HttpError(
      response.status,
      client.redact(`YouTube upload failed (HTTP ${response.status}): ${text.slice(0, 1000)}`),
    );
  }

  if (config.set_thumbnail && inputs.coverPath) {
    try {
      const cover = readBytes(inputs.coverPath, "cover.png");
      const response = await client.request(
        `${THUMBNAIL_URL}?videoId=${encodeURIComponent(videoId)}&uploadType=media`,
        {
          method: "POST",
          headers: {
            ...authHeader(accessToken),
            "content-type": "image/png",
          },
          body: cover,
        },
      );
      if (!response.ok) {
        const text = await response.text();
        throw new HttpError(
          response.status,
          client.redact(`YouTube thumbnail set failed (HTTP ${response.status}): ${text.slice(0, 500)}`),
        );
      }
      opts.onThumbnail?.(true);
    } catch (error) {
      const message = client.redact(error instanceof Error ? error.message : String(error));
      opts.log(`warning: video published, but the thumbnail was not set: ${message}`);
      opts.onThumbnail?.(false, message);
    }
  }

  return { remoteId: videoId, url: `https://youtube.com/shorts/${videoId}` };
}

export interface AuthYouTubeOptions {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log: Log;
  timeoutMs?: number;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const map: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return map[char];
  });
}

function htmlResponse(title: string, body: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>`
    + `<body style="font-family:system-ui,sans-serif;max-width:38rem;margin:3rem auto;padding:0 1rem">`
    + `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body></html>`;
}

/**
 * Installed-app OAuth loopback flow. Starts a server on 127.0.0.1, prints the
 * consent URL, waits for the code, exchanges it, then writes the three
 * YOUTUBE_* keys to .env. It never prints a token or secret value.
 */
export async function authYouTube(opts: AuthYouTubeOptions): Promise<YouTubeAuthResult> {
  const env = opts.env ?? process.env;
  const clientId = readSecret("YOUTUBE_CLIENT_ID", opts.projectRoot, env);
  const clientSecret = readSecret("YOUTUBE_CLIENT_SECRET", opts.projectRoot, env);
  if (!clientId || !clientSecret) {
    throw new PublishRefusal(
      "set YOUTUBE_CLIENT_ID and YOUTUBE_CLIENT_SECRET in .env (or the environment) before auth youtube",
      EXIT.credentials,
    );
  }

  const server = createServer();
  const state = randomUUID();
  let resolveCode: ((code: string) => void) | null = null;
  let rejectCode: ((error: Error) => void) | null = null;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  const timer = setTimeout(() => {
    rejectCode?.(new Error("timed out waiting for the YouTube authorization code (10 minutes)"));
  }, 10 * 60 * 1000);

  server.on("request", (request, response) => {
    const callback = classifyYouTubeCallback(request.url ?? "/", state);
    if (callback.action === "ignore") {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(htmlResponse("Invalid callback", "This is not the expected OAuth callback."));
      return;
    }
    if (callback.action === "error") {
      response.writeHead(400, { "content-type": "text/html; charset=utf-8" });
      response.end(htmlResponse("Authorization failed", `Google returned: ${callback.error}`));
      rejectCode?.(new Error(`YouTube authorization failed: ${callback.error}`));
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end(htmlResponse("Authorized", "You can close this window and return to the terminal."));
    resolveCode?.(callback.code);
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo | string | null;
    if (!address || typeof address === "string") throw new Error("could not determine the loopback OAuth port");
    const redirectUri = `http://127.0.0.1:${address.port}`;
    opts.log("Open this URL in a browser and approve access:");
    opts.log(buildYouTubeAuthUrl(clientId, redirectUri, state));
    opts.log("Waiting for the callback on 127.0.0.1 ...");

    const code = await codePromise;
    const client = new HttpClient({
      fetchImpl: opts.fetchImpl,
      allowedHosts: ["oauth2.googleapis.com"],
      timeoutMs: opts.timeoutMs ?? 120000,
      secrets: [clientSecret, code],
    });
    const token = await client.json<{ refresh_token?: string; access_token?: string }>(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
      }),
    });
    if (!token?.refresh_token) {
      throw new Error("YouTube did not return a refresh token; re-run auth youtube and approve offline access");
    }
    const written = upsertEnvFile(envFilePath(opts.projectRoot), {
      YOUTUBE_CLIENT_ID: clientId,
      YOUTUBE_CLIENT_SECRET: clientSecret,
      YOUTUBE_REFRESH_TOKEN: String(token.refresh_token),
    });
    return { written };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/** Read credentials from the environment/.env and report which keys are missing. */
export function youtubeCredentials(projectRoot: string, env: NodeJS.ProcessEnv = process.env): {
  credentials: YouTubeCredentials | null;
  missing: string[];
} {
  const fileEnv = loadProjectEnv(projectRoot);
  const pick = (name: string): string | null => {
    const direct = env[name];
    if (typeof direct === "string" && direct.trim()) return direct.trim();
    const file = fileEnv[name];
    return typeof file === "string" && file.trim() ? file.trim() : null;
  };
  const clientId = pick("YOUTUBE_CLIENT_ID");
  const clientSecret = pick("YOUTUBE_CLIENT_SECRET");
  const refreshToken = pick("YOUTUBE_REFRESH_TOKEN");
  const missing: string[] = [];
  if (!clientId) missing.push("YOUTUBE_CLIENT_ID");
  if (!clientSecret) missing.push("YOUTUBE_CLIENT_SECRET");
  if (!refreshToken) missing.push("YOUTUBE_REFRESH_TOKEN");
  if (missing.length) return { credentials: null, missing };
  return { credentials: { clientId: clientId!, clientSecret: clientSecret!, refreshToken: refreshToken! }, missing: [] };
}
