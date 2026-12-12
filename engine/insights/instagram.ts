// Instagram insights through the Instagram API with Instagram Login
// (graph.instagram.com) or with Facebook Login (graph.facebook.com), chosen by
// `publish.instagram.login`. Metric names are the same on both hosts.
//
// GET /{version}/{media-id}/insights?metric=a,b,c for one Reel. One
// unsupported metric fails the whole call, so metrics are requested in small
// groups and a failing group is retried one metric at a time. An empty `data`
// array means "not available (yet)", never zero: data can lag up to 48 hours.
// `impressions` and `plays` are deprecated for Reels and never requested.
import { readSecret } from "../publish/env.ts";
import {
  authHeader, HttpClient, HttpError, instagramGraphBase, instagramHosts, type InstagramLogin,
} from "../publish/http.ts";
import { cleanForStorage } from "./sanitize.ts";
import { emptyMetrics, type Metrics, type StoredComment } from "./types.ts";
import type { PlatformCollectResult } from "./youtube.ts";

/** Instagram metric name -> normalised snapshot metric (with a unit conversion). */
const METRIC_MAP: Record<string, { name: string; scale?: number }> = {
  views: { name: "views" },
  reach: { name: "reach" },
  likes: { name: "likes" },
  comments: { name: "comments" },
  saved: { name: "saves" },
  shares: { name: "shares" },
  total_interactions: { name: "total_interactions" },
  // Meta documents both watch-time metrics in milliseconds.
  ig_reels_avg_watch_time: { name: "avg_watch_sec", scale: 1 / 1000 },
  ig_reels_video_view_total_time: { name: "total_watch_sec", scale: 1 / 1000 },
  reels_skip_rate: { name: "skip_rate" },
};

export function instagramMetricTarget(metric: string): string {
  return METRIC_MAP[metric]?.name ?? metric;
}

interface InsightItem {
  name?: string;
  values?: Array<{ value?: unknown }>;
  total_value?: { value?: unknown };
}

function valueOf(item: InsightItem): number | null {
  const raw = item.total_value?.value ?? item.values?.[0]?.value;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw))) return Number(raw);
  return null;
}

export interface InsightsFetchResult {
  /** Instagram metric name -> value (only metrics that came back with data). */
  values: Record<string, number>;
  /** Instagram metric names unavailable (error or empty data). */
  unavailable: string[];
  notes: string[];
  calls: number;
}

/** Request groups; retry a failing group metric by metric. Never throws on a metric error. */
export async function fetchInstagramInsights(
  client: HttpClient, apiVersion: string, mediaId: string, accessToken: string, groups: string[][],
  login: InstagramLogin = "instagram",
): Promise<InsightsFetchResult> {
  const base = instagramGraphBase(apiVersion, login);
  const result: InsightsFetchResult = { values: {}, unavailable: [], notes: [], calls: 0 };
  const call = async (metrics: string[]): Promise<InsightItem[]> => {
    result.calls++;
    const url = `${base}/${encodeURIComponent(mediaId)}/insights?metric=${metrics.join(",")}`;
    const body = await client.json<{ data?: InsightItem[] }>(url, { headers: authHeader(accessToken) });
    return Array.isArray(body?.data) ? body.data : [];
  };
  const absorb = (requested: string[], items: InsightItem[]): void => {
    for (const metric of requested) {
      const item = items.find((i) => i?.name === metric);
      const v = item ? valueOf(item) : null;
      if (v === null) result.unavailable.push(metric);
      else result.values[metric] = v;
    }
  };
  for (const group of groups) {
    try {
      absorb(group, await call(group));
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) throw error;
      if (group.length === 1) {
        result.unavailable.push(group[0]);
        result.notes.push(`instagram metric ${group[0]} unavailable: ${shortError(client, error)}`);
        continue;
      }
      result.notes.push(`instagram metric group [${group.join(",")}] failed; retrying one metric at a time`);
      for (const metric of group) {
        try {
          absorb([metric], await call([metric]));
        } catch (inner) {
          if (inner instanceof HttpError && inner.status === 401) throw inner;
          result.unavailable.push(metric);
          result.notes.push(`instagram metric ${metric} unavailable: ${shortError(client, inner)}`);
        }
      }
    }
  }
  return result;
}

function shortError(client: HttpClient, error: unknown): string {
  return client.redact(error instanceof Error ? error.message : String(error)).slice(0, 200);
}

/** Comments on one media object, following paging.next on the allowlisted host. */
export async function fetchInstagramComments(
  client: HttpClient, apiVersion: string, mediaId: string, accessToken: string, max: number, capturedAt: string,
  login: InstagramLogin = "instagram",
): Promise<StoredComment[]> {
  const out: StoredComment[] = [];
  const host = `https://${new URL(instagramGraphBase(apiVersion, login)).host}/`;
  let url: string | null = `${instagramGraphBase(apiVersion, login)}/${encodeURIComponent(mediaId)}/comments`
    + `?fields=id,text,timestamp,username,like_count&limit=${Math.min(50, max)}`;
  for (let page = 0; url && page < 20 && out.length < max; page++) {
    const body: { data?: Array<Record<string, unknown>>; paging?: { next?: string } } = await client.json(
      url, { headers: authHeader(accessToken) },
    );
    for (const c of body?.data ?? []) {
      if (typeof c.id !== "string") continue;
      out.push({
        id: c.id,
        text: cleanForStorage(c.text ?? ""),
        author: typeof c.username === "string" ? c.username : null,
        like_count: typeof c.like_count === "number" ? c.like_count : null,
        published_at: typeof c.timestamp === "string" ? c.timestamp : null,
        captured_at: capturedAt,
      });
      if (out.length >= max) break;
    }
    const next: string | undefined = body?.paging?.next;
    url = typeof next === "string" && next.startsWith(host) ? next : null;
  }
  return out;
}

export function instagramInsightsStatus(projectRoot: string, env: NodeJS.ProcessEnv = process.env): { ready: boolean; missing: string[] } {
  return readSecret("IG_ACCESS_TOKEN", projectRoot, env)
    ? { ready: true, missing: [] }
    : { ready: false, missing: ["IG_ACCESS_TOKEN"] };
}

export interface InstagramCollectOptions {
  projectRoot: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs: number;
  apiVersion: string;
  /** Which Meta Instagram API the token belongs to (default "instagram"). */
  login?: InstagramLogin;
  mediaId: string;
  capturedAt: string;
  metricGroups: string[][];
  commentsEnabled: boolean;
  maxComments: number;
}

export async function collectInstagram(opts: InstagramCollectOptions): Promise<PlatformCollectResult> {
  const token = readSecret("IG_ACCESS_TOKEN", opts.projectRoot, opts.env ?? process.env);
  if (!token) throw new Error("IG_ACCESS_TOKEN is not configured");
  const client = new HttpClient({
    fetchImpl: opts.fetchImpl, allowedHosts: instagramHosts(opts.login ?? "instagram"), timeoutMs: opts.timeoutMs, secrets: [token],
  });
  const fetched = await fetchInstagramInsights(
    client, opts.apiVersion, opts.mediaId, token, opts.metricGroups, opts.login ?? "instagram",
  );
  const metrics: Metrics = emptyMetrics();
  for (const [metric, value] of Object.entries(fetched.values)) {
    const map = METRIC_MAP[metric] ?? { name: metric };
    metrics[map.name] = map.scale ? Math.round(value * map.scale * 1000) / 1000 : value;
  }
  for (const metric of fetched.unavailable) {
    const name = instagramMetricTarget(metric);
    if (!(name in metrics)) metrics[name] = null;
  }
  const notes = [...fetched.notes];
  let comments: StoredComment[] = [];
  if (opts.commentsEnabled) {
    try {
      comments = await fetchInstagramComments(
        client, opts.apiVersion, opts.mediaId, token, opts.maxComments, opts.capturedAt, opts.login ?? "instagram",
      );
    } catch (error) {
      notes.push(`instagram comments skipped: ${shortError(client, error)}`);
    }
  }
  // avg_view_pct is derived in the report (avg_watch_sec / duration); Instagram has no native value.
  const missing = Object.entries(metrics).filter(([, v]) => v === null).map(([k]) => k).sort();
  return { metrics, missing, source: "instagram-graph", notes, comments };
}
