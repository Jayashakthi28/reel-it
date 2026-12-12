// YouTube insights: Data API v3 statistics + comment threads, and the optional
// YouTube Analytics API (watch-time metrics) through a second OAuth token.
//
// Tokens:
//   - YOUTUBE_CLIENT_ID / _SECRET / _REFRESH_TOKEN: the publisher's token
//     (device or loopback flow). Scope `youtube` (or upload+readonly) is
//     enough for videos.list?part=statistics.
//   - YOUTUBE_API_KEY (optional): public comment threads; sent in the
//     x-goog-api-key header, never in a URL.
//   - YT_ANALYTICS_CLIENT_ID / _SECRET / _REFRESH_TOKEN (optional): a Desktop
//     OAuth client with `yt-analytics.readonly` + `youtube.force-ssl`, obtained
//     with `insights auth youtube-analytics` (loopback + PKCE). Device-flow
//     clients cannot request those scopes, which is why this is a separate
//     token. One sign-in gives watch-time analytics AND comment threads.
//
// commentThreads token order: the analytics token (force-ssl), then the API
// key, then the publisher token. A 401/403 moves to the next one. A
// device-flow publisher token (scope `youtube`) answers 403
// insufficientPermissions on commentThreads.
// All HTTP goes through the publisher's HttpClient (allowlist + redaction).
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { envFilePath, readSecret, upsertEnvFile } from "../publish/env.ts";
import {
  authHeader, formEncode, HttpClient, HttpError, YOUTUBE_HOSTS, type Log,
} from "../publish/http.ts";
import {
  classifyYouTubeCallback, refreshYouTubeAccessToken, youtubeCredentials, type YouTubeCredentials,
} from "../publish/youtube.ts";
import { cleanForStorage } from "./sanitize.ts";
import { emptyMetrics, type Metrics, type StoredComment } from "./types.ts";

export const YOUTUBE_ANALYTICS_HOST = "youtubeanalytics.googleapis.com";
export const INSIGHTS_YOUTUBE_HOSTS = [...YOUTUBE_HOSTS, YOUTUBE_ANALYTICS_HOST];
export const YT_ANALYTICS_SCOPE = "https://www.googleapis.com/auth/yt-analytics.readonly";
/** Lets the same Desktop token read comment threads (commentThreads.list). */
export const YT_FORCE_SSL_SCOPE = "https://www.googleapis.com/auth/youtube.force-ssl";
export const YT_ANALYTICS_SCOPES = [YT_ANALYTICS_SCOPE, YT_FORCE_SSL_SCOPE];

const VIDEOS_URL = "https://www.googleapis.com/youtube/v3/videos";
const THREADS_URL = "https://www.googleapis.com/youtube/v3/commentThreads";
const REPORTS_URL = `https://${YOUTUBE_ANALYTICS_HOST}/v2/reports`;
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export const YT_ANALYTICS_KEYS = ["YT_ANALYTICS_CLIENT_ID", "YT_ANALYTICS_CLIENT_SECRET", "YT_ANALYTICS_REFRESH_TOKEN"];

export interface YouTubeAuth {
  accessToken?: string | null;
  apiKey?: string | null;
}

function headersFor(auth: YouTubeAuth, prefer: "token" | "key"): Record<string, string> {
  if (prefer === "key" && auth.apiKey) return { "x-goog-api-key": auth.apiKey };
  if (auth.accessToken) return authHeader(auth.accessToken);
  if (auth.apiKey) return { "x-goog-api-key": auth.apiKey };
  return {};
}

function num(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** ISO-8601 duration (PT1M5S) to seconds; null when unparsable. */
export function parseIsoDuration(value: unknown): number | null {
  const m = String(value ?? "").match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/);
  if (!m || value === "P" || value === "PT") return null;
  const [, d, h, mi, s] = m;
  return Number(d ?? 0) * 86400 + Number(h ?? 0) * 3600 + Number(mi ?? 0) * 60 + Number(s ?? 0);
}

export interface YouTubeStats { views: number | null; likes: number | null; comments: number | null; duration_sec: number | null }

/** videos.list?part=statistics,contentDetails for one video. */
export async function fetchYouTubeStats(client: HttpClient, videoId: string, auth: YouTubeAuth): Promise<YouTubeStats | null> {
  const url = `${VIDEOS_URL}?part=statistics,contentDetails&id=${encodeURIComponent(videoId)}`;
  const body = await client.json<{ items?: Array<{ statistics?: Record<string, unknown>; contentDetails?: { duration?: string } }> }>(
    url, { headers: headersFor(auth, "token") },
  );
  const item = Array.isArray(body?.items) ? body.items[0] : undefined;
  if (!item) return null;
  const st = item.statistics ?? {};
  return {
    views: num(st.viewCount),
    // likeCount is absent when the owner hides likes; that is "missing", not 0.
    likes: num(st.likeCount),
    comments: num(st.commentCount),
    duration_sec: parseIsoDuration(item.contentDetails?.duration),
  };
}

export interface CommentFetch { comments: StoredComment[]; note: string | null; via: string | null }

/** One way to authorise commentThreads.list, tried in order. */
export interface CommentAuth { label: string; headers: Record<string, string> }

/** The commentThreads auth order: analytics token (force-ssl), API key, publisher token. */
export function commentAuthOrder(auth: YouTubeAuth & { analyticsToken?: string | null }): CommentAuth[] {
  const out: CommentAuth[] = [];
  if (auth.analyticsToken) out.push({ label: "analytics token", headers: authHeader(auth.analyticsToken) });
  if (auth.apiKey) out.push({ label: "API key", headers: { "x-goog-api-key": auth.apiKey } });
  if (auth.accessToken) out.push({ label: "publisher token", headers: authHeader(auth.accessToken) });
  return out;
}

/**
 * Top-level comment threads, by relevance, up to `max`. Each auth in `auths`
 * is tried in order; a 401/403 moves to the next. When every auth is refused
 * the result is "no comments" with a note instead of a failed collect.
 */
export async function fetchYouTubeComments(
  client: HttpClient, videoId: string, auths: CommentAuth[] | YouTubeAuth, max: number, capturedAt: string,
): Promise<CommentFetch> {
  const order = Array.isArray(auths) ? auths : commentAuthOrder(auths);
  const refused: string[] = [];
  for (const a of order) {
    try {
      const comments = await fetchThreads(client, videoId, a.headers, max, capturedAt);
      return { comments, note: refused.length ? `youtube comments read with the ${a.label} (refused: ${refused.join(", ")})` : null, via: a.label };
    } catch (error) {
      if (error instanceof HttpError && (error.status === 403 || error.status === 401)) {
        const reason = /insufficientPermissions|insufficient authentication scopes/i.test(error.message) ? " insufficientPermissions" : "";
        refused.push(`${a.label} HTTP ${error.status}${reason}`);
        continue;
      }
      throw error;
    }
  }
  const status = refused.length ? refused[refused.length - 1].match(/HTTP (\d+)/)?.[1] ?? "403" : "none";
  return {
    comments: [],
    note: `youtube comments unavailable (HTTP ${status}): refused by ${refused.join(", ") || "no credential"}; run insights auth youtube-analytics (adds youtube.force-ssl) or set YOUTUBE_API_KEY, and check comments are enabled`,
    via: null,
  };
}

async function fetchThreads(
  client: HttpClient, videoId: string, headers: Record<string, string>, max: number, capturedAt: string,
): Promise<StoredComment[]> {
  const out: StoredComment[] = [];
  let pageToken = "";
  for (let page = 0; page < 20 && out.length < max; page++) {
    const url = `${THREADS_URL}?part=snippet&videoId=${encodeURIComponent(videoId)}`
      + `&maxResults=${Math.min(100, max)}&order=relevance&textFormat=plainText`
      + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
    const body = await client.json<{ items?: Array<Record<string, unknown>>; nextPageToken?: string }>(url, { headers });
    for (const item of body.items ?? []) {
      const top = ((item.snippet as Record<string, unknown> | undefined)?.topLevelComment ?? {}) as Record<string, unknown>;
      const sn = (top.snippet ?? {}) as Record<string, unknown>;
      const id = typeof top.id === "string" ? top.id : typeof item.id === "string" ? item.id : "";
      if (!id) continue;
      out.push({
        id,
        text: cleanForStorage(sn.textOriginal ?? sn.textDisplay ?? ""),
        author: typeof sn.authorDisplayName === "string" ? sn.authorDisplayName : null,
        like_count: num(sn.likeCount),
        published_at: typeof sn.publishedAt === "string" ? sn.publishedAt : null,
        captured_at: capturedAt,
      });
      if (out.length >= max) break;
    }
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return out;
}

export interface YouTubeAnalytics {
  avg_view_pct: number | null;
  avg_watch_sec: number | null;
  shares: number | null;
  minutes_watched: number | null;
  subscribers_gained: number | null;
}

export const YT_ANALYTICS_METRICS = [
  "views", "estimatedMinutesWatched", "averageViewDuration", "averageViewPercentage", "shares", "subscribersGained",
];

/** One Analytics report row for one video, from publish date to capture date. Null = no rows yet. */
export async function fetchYouTubeAnalytics(
  client: HttpClient, videoId: string, accessToken: string, startDate: string, endDate: string,
): Promise<YouTubeAnalytics | null> {
  const url = `${REPORTS_URL}?ids=channel%3D%3DMINE&startDate=${startDate}&endDate=${endDate}`
    + `&metrics=${YT_ANALYTICS_METRICS.join(",")}&filters=video%3D%3D${encodeURIComponent(videoId)}`;
  const body = await client.json<{ columnHeaders?: Array<{ name?: string }>; rows?: unknown[][] }>(
    url, { headers: authHeader(accessToken) },
  );
  const row = Array.isArray(body?.rows) ? body.rows[0] : undefined;
  if (!row || !Array.isArray(body.columnHeaders)) return null;
  const at = (name: string): number | null => {
    const i = body.columnHeaders!.findIndex((h) => h?.name === name);
    return i >= 0 ? num(row[i]) : null;
  };
  return {
    avg_view_pct: at("averageViewPercentage"),
    avg_watch_sec: at("averageViewDuration"),
    shares: at("shares"),
    minutes_watched: at("estimatedMinutesWatched"),
    subscribers_gained: at("subscribersGained"),
  };
}

function analyticsCredentials(projectRoot: string, env: NodeJS.ProcessEnv): YouTubeCredentials | null {
  const clientId = readSecret("YT_ANALYTICS_CLIENT_ID", projectRoot, env);
  const clientSecret = readSecret("YT_ANALYTICS_CLIENT_SECRET", projectRoot, env);
  const refreshToken = readSecret("YT_ANALYTICS_REFRESH_TOKEN", projectRoot, env);
  return clientId && clientSecret && refreshToken ? { clientId, clientSecret, refreshToken } : null;
}

export interface YouTubeCollectOptions {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs: number;
  videoId: string;
  publishedAt: string;
  capturedAt: string;
  analytics: boolean;
  commentsEnabled: boolean;
  maxComments: number;
}

export interface PlatformCollectResult {
  metrics: Metrics;
  missing: string[];
  source: string;
  notes: string[];
  comments: StoredComment[];
}

/** Which YouTube credentials are configured (names only, never values). */
export function youtubeInsightsStatus(projectRoot: string, env: NodeJS.ProcessEnv = process.env): {
  ready: boolean; missing: string[]; apiKey: boolean; analytics: boolean;
} {
  const { missing } = youtubeCredentials(projectRoot, env);
  const apiKey = !!readSecret("YOUTUBE_API_KEY", projectRoot, env);
  return {
    ready: missing.length === 0 || apiKey,
    missing: apiKey ? [] : missing,
    apiKey,
    analytics: !!analyticsCredentials(projectRoot, env),
  };
}

/** Collect one YouTube snapshot. Throws a redacted error only when statistics fail. */
export async function collectYouTube(opts: YouTubeCollectOptions): Promise<PlatformCollectResult> {
  const env = opts.env ?? process.env;
  const { credentials } = youtubeCredentials(opts.projectRoot, env);
  const apiKey = readSecret("YOUTUBE_API_KEY", opts.projectRoot, env);
  // The Desktop token is used for analytics metrics (when enabled) and, with
  // youtube.force-ssl, for comment threads.
  const analyticsCreds = analyticsCredentials(opts.projectRoot, env);
  const secrets = [
    credentials?.clientSecret, credentials?.refreshToken, apiKey,
    analyticsCreds?.clientSecret, analyticsCreds?.refreshToken,
  ].filter((s): s is string => !!s);
  const client = new HttpClient({
    fetchImpl: opts.fetchImpl, allowedHosts: INSIGHTS_YOUTUBE_HOSTS, timeoutMs: opts.timeoutMs, secrets,
  });
  const notes: string[] = [];
  const auth: YouTubeAuth & { analyticsToken?: string | null } = { apiKey };
  if (credentials) {
    auth.accessToken = await refreshYouTubeAccessToken({ client, credentials });
    client.secrets.push(auth.accessToken);
  }
  if (analyticsCreds && (opts.analytics || opts.commentsEnabled)) {
    try {
      auth.analyticsToken = await refreshYouTubeAccessToken({ client, credentials: analyticsCreds });
      client.secrets.push(auth.analyticsToken);
    } catch (error) {
      notes.push(`youtube analytics token refresh failed: ${client.redact(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
    }
  }

  const metrics = emptyMetrics();
  const sources = ["youtube-data-api"];
  const stats = await fetchYouTubeStats(client, opts.videoId, auth);
  if (!stats) notes.push("youtube videos.list returned no item for this video id");
  metrics.views = stats?.views ?? null;
  metrics.likes = stats?.likes ?? null;
  metrics.comments = stats?.comments ?? null;
  metrics.duration_sec = stats?.duration_sec ?? null;

  if (opts.analytics && auth.analyticsToken) {
    try {
      const a = await fetchYouTubeAnalytics(
        client, opts.videoId, auth.analyticsToken, opts.publishedAt.slice(0, 10), opts.capturedAt.slice(0, 10),
      );
      if (a) {
        sources.push("youtube-analytics");
        metrics.avg_view_pct = a.avg_view_pct;
        metrics.avg_watch_sec = a.avg_watch_sec;
        metrics.shares = a.shares;
        metrics.minutes_watched = a.minutes_watched;
        metrics.subscribers_gained = a.subscribers_gained;
      } else {
        notes.push("youtube analytics returned no rows yet (data can lag 2-3 days)");
      }
    } catch (error) {
      notes.push(`youtube analytics skipped: ${client.redact(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
    }
  } else if (opts.analytics && !analyticsCreds) {
    notes.push("youtube analytics not configured (YT_ANALYTICS_* keys absent); watch-time metrics skipped");
  }

  let comments: StoredComment[] = [];
  const order = commentAuthOrder(auth);
  if (opts.commentsEnabled && order.length) {
    try {
      const r = await fetchYouTubeComments(client, opts.videoId, order, opts.maxComments, opts.capturedAt);
      comments = r.comments;
      if (r.note) notes.push(r.note);
    } catch (error) {
      notes.push(`youtube comments skipped: ${client.redact(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
    }
  }

  // YouTube has no saves, reach or skip rate; they are always missing here.
  const missing = Object.entries(metrics).filter(([, v]) => v === null).map(([k]) => k).sort();
  return { metrics, missing, source: sources.join("+"), notes, comments };
}

// ---------------------------------------------------------------- analytics OAuth (loopback + PKCE)

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function buildAnalyticsAuthUrl(clientId: string, redirectUri: string, state: string, challenge: string): string {
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: YT_ANALYTICS_SCOPES.join(" "),
    access_type: "offline",
    prompt: "consent",
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  return `${AUTH_URL}?${params.toString()}`;
}

export interface AuthAnalyticsOptions {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  log: Log;
  timeoutMs?: number;
  /** Called with the consent URL (tests use it to drive the callback). */
  onAuthUrl?: (url: string) => void;
  /** How long to wait for the browser callback. Default 10 minutes. */
  waitMs?: number;
}

/**
 * Desktop-client loopback flow with PKCE for the yt-analytics.readonly and
 * youtube.force-ssl scopes (watch-time analytics + comment threads).
 * Reuses the publisher's callback classifier (path + state checks) and .env
 * writer. Writes only the YT_ANALYTICS_* keys; never prints a token.
 */
export async function authYouTubeAnalytics(opts: AuthAnalyticsOptions): Promise<{ written: string[] }> {
  const env = opts.env ?? process.env;
  const clientId = readSecret("YT_ANALYTICS_CLIENT_ID", opts.projectRoot, env);
  const clientSecret = readSecret("YT_ANALYTICS_CLIENT_SECRET", opts.projectRoot, env);
  if (!clientId || !clientSecret) {
    throw new Error("set YT_ANALYTICS_CLIENT_ID and YT_ANALYTICS_CLIENT_SECRET (a Desktop app OAuth client) in .env first");
  }
  const state = randomUUID();
  const { verifier, challenge } = pkcePair();
  const server = createServer();
  let resolveCode: ((code: string) => void) | null = null;
  let rejectCode: ((error: Error) => void) | null = null;
  const codePromise = new Promise<string>((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
  const timer = setTimeout(
    () => rejectCode?.(new Error("timed out waiting for the YouTube Analytics authorization code")),
    opts.waitMs ?? 10 * 60 * 1000,
  );
  server.on("request", (request, response) => {
    const cb = classifyYouTubeCallback(request.url ?? "/", state);
    response.setHeader("content-type", "text/plain; charset=utf-8");
    if (cb.action === "ignore") { response.writeHead(400); response.end("Not the expected OAuth callback."); return; }
    if (cb.action === "error") {
      response.writeHead(400); response.end("Authorization failed. Return to the terminal.");
      rejectCode?.(new Error(`YouTube Analytics authorization failed: ${cb.error.replace(/[^\w .-]/g, "").slice(0, 80)}`));
      return;
    }
    response.writeHead(200); response.end("Authorized. You can close this window and return to the terminal.");
    resolveCode?.(cb.code);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo | string | null;
    if (!address || typeof address === "string") throw new Error("could not determine the loopback OAuth port");
    const redirectUri = `http://127.0.0.1:${address.port}`;
    const url = buildAnalyticsAuthUrl(clientId, redirectUri, state, challenge);
    opts.log("Open this URL in a browser and approve YouTube Analytics (read-only) and comment access (youtube.force-ssl):");
    opts.log(url);
    opts.log("Waiting for the callback on 127.0.0.1 ... (a TV / Limited Input client cannot use this flow; use a Desktop app client)");
    opts.onAuthUrl?.(url);
    const code = await codePromise;
    const client = new HttpClient({
      fetchImpl: opts.fetchImpl, allowedHosts: ["oauth2.googleapis.com"],
      timeoutMs: opts.timeoutMs ?? 120000, secrets: [clientSecret, code, verifier],
    });
    const token = await client.json<{ refresh_token?: string; access_token?: string }>(TOKEN_URL, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: formEncode({
        grant_type: "authorization_code", code, client_id: clientId, client_secret: clientSecret,
        redirect_uri: redirectUri, code_verifier: verifier,
      }),
    });
    if (!token?.refresh_token) {
      throw new Error("Google returned no refresh token; re-run insights auth youtube-analytics and approve offline access");
    }
    const written = upsertEnvFile(envFilePath(opts.projectRoot), {
      YT_ANALYTICS_CLIENT_ID: clientId,
      YT_ANALYTICS_CLIENT_SECRET: clientSecret,
      YT_ANALYTICS_REFRESH_TOKEN: String(token.refresh_token),
    });
    return { written };
  } finally {
    clearTimeout(timer);
    server.close();
  }
}
