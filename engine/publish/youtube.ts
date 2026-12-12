// YouTube Shorts publishing through the Data API v3.
//
// OAuth: an installed-app loopback flow (`auth youtube`) or the device
// authorization flow for TV / limited-input clients (`auth youtube --device`)
// writes a refresh token to .env. Upload: a resumable videos.insert session
// (init, then PUT bytes, resuming on HTTP 308), followed by a non-fatal
// thumbnail set.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { authHeader, formEncode, HttpError, HttpClient, YOUTUBE_AUTH_HOSTS, type Log } from "./http.ts";
import { loadProjectEnv, readSecret, upsertEnvFile, envFilePath } from "./env.ts";
import type { ReelInputs } from "./reel.ts";
import { captionFor } from "./reel.ts";
import { EXIT, PublishRefusal, type PublishStatus, type YouTubeConfig } from "./types.ts";

const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DEVICE_CODE_URL = "https://oauth2.googleapis.com/device/code";
const CHANNELS_URL = "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true";
const UPLOAD_URL = "https://www.googleapis.com/upload/youtube/v3/videos";
const THUMBNAIL_URL = "https://www.googleapis.com/upload/youtube/v3/thumbnails/set";

/** The broad scope the device flow requests; it also covers upload and refresh. */
export const YOUTUBE_DEVICE_SCOPE = "https://www.googleapis.com/auth/youtube";
export const YOUTUBE_DEVICE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
const DEVICE_DEFAULT_INTERVAL_S = 5;
const DEVICE_DEFAULT_EXPIRY_S = 1800;
const DEVICE_SLOW_DOWN_INCREMENT_MS = 5000;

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
  /** Schedule: upload private with status.publishAt (ISO 8601). */
  publishAt?: string | null;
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

/** The title, description and category exactly as publish and update send them. */
export function buildYouTubeSnippet(
  inputs: ReelInputs,
  config: YouTubeConfig,
): { title: string; description: string; categoryId: string } {
  return {
    title: youtubeTitle(inputs.title || inputs.reelId),
    description: truncateCodePoints(captionFor(inputs, "youtube"), 5000),
    categoryId: config.category_id,
  };
}

/**
 * videos.insert body. With `publishAt`, the video is uploaded private and
 * YouTube makes it public at that time (status.publishAt requires
 * privacyStatus "private").
 */
export function buildYouTubeVideoPayload(
  inputs: ReelInputs,
  config: YouTubeConfig,
  publishAt: string | null = null,
): Record<string, unknown> {
  const status: Record<string, unknown> = {
    privacyStatus: publishAt ? "private" : config.privacy,
    selfDeclaredMadeForKids: config.made_for_kids,
  };
  if (publishAt) status.publishAt = new Date(publishAt).toISOString();
  if (config.synthetic_media !== null) status.containsSyntheticMedia = config.synthetic_media;
  return {
    snippet: buildYouTubeSnippet(inputs, config),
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

const VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";

/** thumbnails.set with the reel's cover.png; throws on a non-2xx response. */
export async function setYouTubeThumbnail(
  client: HttpClient,
  accessToken: string,
  videoId: string,
  coverPath: string,
): Promise<void> {
  const cover = readBytes(coverPath, "cover.png");
  const response = await client.request(
    `${THUMBNAIL_URL}?videoId=${encodeURIComponent(videoId)}&uploadType=media`,
    {
      method: "POST",
      headers: { ...authHeader(accessToken), "content-type": "image/png" },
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
}

/** videos.update with part=snippet: title, description and categoryId. */
export async function updateYouTubeSnippet(
  client: HttpClient,
  accessToken: string,
  videoId: string,
  snippet: { title: string; description: string; categoryId: string },
): Promise<void> {
  const response = await client.request(`${VIDEOS_URL}?part=snippet`, {
    method: "PUT",
    headers: { ...authHeader(accessToken), "content-type": "application/json; charset=UTF-8" },
    body: JSON.stringify({ id: videoId, snippet }),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new HttpError(
      response.status,
      client.redact(`YouTube videos.update failed (HTTP ${response.status}): ${text.slice(0, 500)}`),
    );
  }
  await response.text();
}

/** videos.delete; YouTube answers 204 on success. */
export async function deleteYouTubeVideo(
  client: HttpClient,
  accessToken: string,
  videoId: string,
): Promise<void> {
  const response = await client.request(`${VIDEOS_URL}?id=${encodeURIComponent(videoId)}`, {
    method: "DELETE",
    headers: authHeader(accessToken),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new HttpError(
      response.status,
      client.redact(`YouTube videos.delete failed (HTTP ${response.status}): ${text.slice(0, 500)}`),
    );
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
    body: JSON.stringify(buildYouTubeVideoPayload(inputs, config, opts.publishAt ?? null)),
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
      await setYouTubeThumbnail(client, accessToken, videoId, inputs.coverPath);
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
  /** Use the OAuth device authorization flow (TV / limited-input clients). */
  device?: boolean;
  /** Injected delay; tests pass a no-op. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Injected clock (milliseconds); tests advance it to exercise the deadline. */
  now?: () => number;
}

export interface YouTubeDeviceCode {
  device_code?: string;
  user_code?: string;
  verification_url?: string;
  expires_in?: number;
  interval?: number;
}

export interface YouTubeDeviceToken {
  accessToken: string;
  refreshToken: string;
}

/**
 * Read the signed-in channel's display title. Returns null when the API answers
 * without a usable title; a transport, HTTP or parse failure throws a redacted
 * error so the caller can log a warning and carry on.
 */
export async function fetchYouTubeChannelTitle(client: HttpClient, accessToken: string): Promise<string | null> {
  const response = await client.request(CHANNELS_URL, { headers: authHeader(accessToken) });
  const text = await response.text();
  if (!response.ok) {
    throw new HttpError(
      response.status,
      client.redact(`YouTube channels.list failed (HTTP ${response.status}): ${text.slice(0, 500)}`),
    );
  }
  let body: { items?: Array<{ snippet?: { title?: unknown } }> } | null;
  try {
    body = JSON.parse(text || "{}") as { items?: Array<{ snippet?: { title?: unknown } }> };
  } catch {
    throw new HttpError(
      response.status,
      client.redact(`non-JSON response from YouTube channels.list: ${text.slice(0, 500)}`),
    );
  }
  const title = body?.items?.[0]?.snippet?.title;
  return typeof title === "string" && title.trim() ? title.trim() : null;
}

/** Non-fatal channel confirmation shared by both OAuth flows. */
async function confirmYouTubeChannel(client: HttpClient, accessToken: string, log: Log): Promise<void> {
  try {
    const title = await fetchYouTubeChannelTitle(client, accessToken);
    if (title) {
      log(`signed in to YouTube channel: ${title}`);
      return;
    }
    log("warning: could not confirm the YouTube channel: the API response had no channel title");
  } catch (error) {
    const message = client.redact(error instanceof Error ? error.message : String(error));
    log(`warning: could not confirm the YouTube channel: ${message}`);
  }
}

function positiveSeconds(value: unknown, fallbackSeconds: number): number {
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : fallbackSeconds;
}

export interface PollYouTubeDeviceOptions {
  client: HttpClient;
  clientId: string;
  clientSecret: string;
  log: Log;
  sleep: (ms: number) => Promise<void>;
  now?: () => number;
}

interface DeviceTokenReply {
  status: number;
  text: string;
  body: Record<string, unknown>;
}

/**
 * The token endpoint answers HTTP 4xx with a JSON `error` field for pending
 * states, so the poll reads the raw text and branches on the body, never on
 * the HTTP status. A body that is not JSON is never echoed: it can carry
 * credentials (e.g. the device code).
 */
async function requestDeviceToken(
  client: HttpClient,
  form: Record<string, string>,
): Promise<DeviceTokenReply> {
  const response = await client.request(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: formEncode(form),
  });
  const text = await response.text();
  if (!text.trim()) {
    throw new HttpError(
      response.status,
      client.redact(`empty response from the YouTube device token endpoint (HTTP ${response.status})`),
    );
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new HttpError(
      response.status,
      client.redact(`non-JSON response from the YouTube device token endpoint (HTTP ${response.status})`),
    );
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      response.status,
      client.redact(`unexpected YouTube device token response (HTTP ${response.status})`),
    );
  }
  return { status: response.status, text, body: body as Record<string, unknown> };
}

/**
 * OAuth 2.0 device authorization flow: request a device code, print the
 * verification URL and user code, then poll until the user approves. Every
 * wait and clock read goes through an injectable option, so tests run
 * instantly and can exercise the expiry deadline.
 */
export async function pollYouTubeDeviceToken(opts: PollYouTubeDeviceOptions): Promise<YouTubeDeviceToken> {
  const now = opts.now ?? (() => Date.now());
  const code = await opts.client.json<YouTubeDeviceCode>(DEVICE_CODE_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: formEncode({ client_id: opts.clientId, scope: YOUTUBE_DEVICE_SCOPE }),
  });
  const deviceCode = typeof code?.device_code === "string" ? code.device_code : "";
  const userCode = typeof code?.user_code === "string" ? code.user_code : "";
  const verificationUrl = typeof code?.verification_url === "string" ? code.verification_url : "";
  if (!deviceCode || !userCode || !verificationUrl) {
    throw new Error("the Google device authorization response had no device code, user code or verification URL");
  }
  opts.client.secrets.push(deviceCode);

  opts.log("Open this URL in a browser and enter the code below:");
  opts.log(verificationUrl);
  opts.log(`code: ${userCode}`);

  let intervalMs = positiveSeconds(code?.interval, DEVICE_DEFAULT_INTERVAL_S) * 1000;
  const expiresInMs = positiveSeconds(code?.expires_in, DEVICE_DEFAULT_EXPIRY_S) * 1000;
  const deadline = now() + expiresInMs;

  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error("the YouTube device code expired before it was approved; re-run auth youtube --device");
    }
    await opts.sleep(Math.min(intervalMs, remaining));

    const reply = await requestDeviceToken(opts.client, {
      client_id: opts.clientId,
      client_secret: opts.clientSecret,
      device_code: deviceCode,
      grant_type: YOUTUBE_DEVICE_GRANT_TYPE,
    });
    const error = typeof reply.body.error === "string" ? reply.body.error : "";
    if (!error) {
      const accessToken = typeof reply.body.access_token === "string" ? reply.body.access_token : "";
      if (!accessToken) {
        throw new HttpError(
          reply.status,
          opts.client.redact(
            `YouTube device token response had no access_token (HTTP ${reply.status}): ${reply.text.slice(0, 500)}`,
          ),
        );
      }
      const refreshToken = typeof reply.body.refresh_token === "string" ? reply.body.refresh_token : "";
      return { accessToken, refreshToken };
    }
    if (error === "authorization_pending") continue;
    if (error === "slow_down") {
      intervalMs += DEVICE_SLOW_DOWN_INCREMENT_MS;
      continue;
    }
    if (error === "access_denied") {
      throw new Error("YouTube authorization was denied; re-run auth youtube --device and approve access");
    }
    if (error === "expired_token") {
      throw new Error("the YouTube device code expired; re-run auth youtube --device");
    }
    const description = typeof reply.body.error_description === "string" ? reply.body.error_description : "";
    throw new Error(
      opts.client.redact(`YouTube device authorization failed: ${error}${description ? `: ${description}` : ""}`),
    );
  }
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
 * OAuth entry point: the installed-app loopback flow by default, or the device
 * authorization flow for TV / limited-input clients (`--device`). Both write
 * the three YOUTUBE_* keys to .env and never print a token or secret value.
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
  return opts.device
    ? authYouTubeDevice(opts, clientId, clientSecret)
    : authYouTubeLoopback(opts, clientId, clientSecret);
}

/** Device authorization flow for TV / limited-input OAuth clients. */
async function authYouTubeDevice(
  opts: AuthYouTubeOptions,
  clientId: string,
  clientSecret: string,
): Promise<YouTubeAuthResult> {
  const env = opts.env ?? process.env;
  const existingRefreshToken = readSecret("YOUTUBE_REFRESH_TOKEN", opts.projectRoot, env);
  const client = new HttpClient({
    fetchImpl: opts.fetchImpl,
    allowedHosts: YOUTUBE_AUTH_HOSTS,
    timeoutMs: opts.timeoutMs ?? 120000,
    secrets: [clientSecret, ...(existingRefreshToken ? [existingRefreshToken] : [])],
  });
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const token = await pollYouTubeDeviceToken({ client, clientId, clientSecret, log: opts.log, sleep, now: opts.now });
  client.secrets.push(token.accessToken, token.refreshToken);
  if (!token.refreshToken) {
    throw new Error("YouTube did not return a refresh token; re-run auth youtube --device and approve the request");
  }
  const written = upsertEnvFile(envFilePath(opts.projectRoot), {
    YOUTUBE_CLIENT_ID: clientId,
    YOUTUBE_CLIENT_SECRET: clientSecret,
    YOUTUBE_REFRESH_TOKEN: token.refreshToken,
  });
  await confirmYouTubeChannel(client, token.accessToken, opts.log);
  return { written };
}

/** Installed-app loopback flow: a 127.0.0.1 server receives the consent code. */
async function authYouTubeLoopback(
  opts: AuthYouTubeOptions,
  clientId: string,
  clientSecret: string,
): Promise<YouTubeAuthResult> {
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
    opts.log("If this is a TV / Limited Input device OAuth client, Google rejects this 127.0.0.1 redirect;"
      + " re-run with: auth youtube --device");
    opts.log("Open this URL in a browser and approve access:");
    opts.log(buildYouTubeAuthUrl(clientId, redirectUri, state));
    opts.log("Waiting for the callback on 127.0.0.1 ...");

    const code = await codePromise;
    const client = new HttpClient({
      fetchImpl: opts.fetchImpl,
      allowedHosts: YOUTUBE_AUTH_HOSTS,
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
    const accessToken = typeof token?.access_token === "string" ? token.access_token : "";
    if (accessToken) client.secrets.push(accessToken);
    if (!token?.refresh_token) {
      throw new Error("YouTube did not return a refresh token; re-run auth youtube and approve offline access");
    }
    client.secrets.push(String(token.refresh_token));
    const written = upsertEnvFile(envFilePath(opts.projectRoot), {
      YOUTUBE_CLIENT_ID: clientId,
      YOUTUBE_CLIENT_SECRET: clientSecret,
      YOUTUBE_REFRESH_TOKEN: String(token.refresh_token),
    });
    if (accessToken) {
      await confirmYouTubeChannel(client, accessToken, opts.log);
    } else {
      opts.log("warning: could not confirm the YouTube channel: the token response had no access token");
    }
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
