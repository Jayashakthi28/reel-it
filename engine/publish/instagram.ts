// Instagram Reels publishing through the Instagram API with Instagram Login
// (graph.instagram.com) or with Facebook Login (graph.facebook.com), chosen by
// `publish.instagram.login`. Both use the same endpoints and rupload host.
//
// The caller performs the quota pre-flight (checkInstagramQuota), then this
// module creates a resumable REELS container, uploads the mp4 to
// rupload.facebook.com, polls the container until FINISHED, and publishes the
// container. A best-effort permalink read fills the public URL; if it fails the
// video is still published and `url` stays null.
import { readFileSync } from "node:fs";
import { startCoverTunnel, type CoverTunnelHandle, type TunnelSpawner } from "./cover-tunnel.ts";
import {
  authHeader, formEncode, HttpError, instagramGraphBase, scrubError, type HttpClient, type InstagramLogin,
} from "./http.ts";
import type { ReelInputs } from "./reel.ts";
import { captionFor } from "./reel.ts";
import { PublishRefusal, type InstagramConfig, type PublishStatus } from "./types.ts";

const GRAPH = "https://graph.instagram.com";
const RUPLOAD = "https://rupload.facebook.com";

/**
 * Meta error_subcode 2207052 on the container create: "Media download has
 * failed" — Instagram could not fetch cover_url (yet). Retried with the URL,
 * then without it; a cover problem never fails the publish.
 */
const COVER_FETCH_SUBCODE = 2207052;
/** Wait between container-create retries when Instagram cannot fetch the cover. */
const COVER_RETRY_WAIT_MS = 10_000;
/** Container-create attempts made with cover_url: the first try plus retries. */
const COVER_FETCH_ATTEMPTS = 3;

/** True when a container-create error says the cover image was not fetchable. */
function isCoverFetchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes(String(COVER_FETCH_SUBCODE));
}

export interface InstagramCredentials {
  accessToken: string;
  userId: string;
}

export interface InstagramPublishOptions {
  inputs: ReelInputs;
  config: InstagramConfig;
  credentials: InstagramCredentials;
  client: HttpClient;
  log: (line: string) => void;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  onAttempt?: () => void;
  onState?: (status: PublishStatus) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Injectable tunnel spawner for `cover_mode: "cover_url"` (tests). */
  spawnTunnel?: TunnelSpawner;
  /** Injectable fetch for the cover-URL reachability probes (tests). */
  probeFetch?: typeof fetch;
  /**
   * Which cover decision the container used, reported as soon as it is made:
   * `cover_url` (tunnel up) or `fallback_thumb_offset` (tunnel failed).
   */
  onCover?: (cover: "cover_url" | "fallback_thumb_offset") => void;
}

export interface InstagramPublishResult {
  remoteId: string;
  url: string | null;
}

export interface InstagramQuota {
  usage: number | null;
  total: number | null;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readRender(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new Error("could not read the render mp4");
  }
}

function graphBase(apiVersion: string, login: InstagramLogin = "instagram"): string {
  return instagramGraphBase(apiVersion, login);
}

/** Pre-flight quota read; refuses only when the API gives a usable total. */
export async function checkInstagramQuota(
  client: HttpClient,
  credentials: InstagramCredentials,
  apiVersion: string,
  login: InstagramLogin = "instagram",
): Promise<InstagramQuota> {
  const url = `${graphBase(apiVersion, login)}/${encodeURIComponent(credentials.userId)}/content_publishing_limit`
    + "?fields=quota_usage,config";
  const body = await client.json<{
    data?: Array<{ quota_usage?: number; config?: { quota_total?: number } }>;
  }>(url, { headers: authHeader(credentials.accessToken) });
  const item = Array.isArray(body?.data) ? body.data[0] : undefined;
  const usage = typeof item?.quota_usage === "number" ? item.quota_usage : null;
  const total = typeof item?.config?.quota_total === "number" ? item.config.quota_total : null;
  if (usage !== null && total !== null && usage >= total) {
    throw new PublishRefusal(
      `Instagram publishing quota exhausted (${usage} of ${total} in the current window); `
      + "try again after the window resets",
    );
  }
  return { usage, total };
}

function classifyContainerStatus(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

/**
 * Poll the container. Official values are IN_PROGRESS, FINISHED, PUBLISHED,
 * ERROR and EXPIRED; any unknown non-terminal value keeps polling.
 */
async function waitForContainer(
  client: HttpClient,
  credentials: InstagramCredentials,
  apiVersion: string,
  containerId: string,
  opts: Required<Pick<InstagramPublishOptions, "pollIntervalMs" | "pollTimeoutMs" | "sleep" | "now">>,
  login: InstagramLogin = "instagram",
): Promise<void> {
  const url = `${graphBase(apiVersion, login)}/${encodeURIComponent(containerId)}?fields=status_code,status`;
  const deadline = opts.now() + opts.pollTimeoutMs;
  const maxPolls = Math.max(1, Math.ceil(opts.pollTimeoutMs / Math.max(1, opts.pollIntervalMs)) + 1);
  let polls = 0;
  let last = "";
  for (;;) {
    const body = await client.json<{ status_code?: string; status?: string }>(url, {
      headers: authHeader(credentials.accessToken),
    });
    const code = classifyContainerStatus(body?.status_code ?? body?.status);
    last = code || last;
    if (code === "FINISHED" || code === "PUBLISHED") return;
    if (code === "ERROR" || code === "EXPIRED" || code.includes("ERROR")) {
      const detail = body?.status ? client.redact(` (${body.status})`) : "";
      throw new Error(client.redact(`Instagram container ${containerId} finished with ${code}${detail}`));
    }
    if (polls >= maxPolls || opts.now() >= deadline) {
      throw new Error(
        `Instagram container ${containerId} did not finish within ${opts.pollTimeoutMs} ms `
        + `(last status ${last || "unknown"})`,
      );
    }
    polls += 1;
    await opts.sleep(opts.pollIntervalMs);
  }
}

export async function publishToInstagram(opts: InstagramPublishOptions): Promise<InstagramPublishResult> {
  const { client, credentials, config, inputs } = opts;
  const renderPath = inputs.renderPath;
  if (!renderPath) throw new Error("render mp4 missing");
  const token = credentials.accessToken;
  const bytes = readRender(renderPath);
  const login: InstagramLogin = config.login ?? "instagram";

  opts.onState?.("uploading");
  opts.onAttempt?.();

  // cover_mode "cover_url": the container create needs the public URL, so the
  // tunnel must be up first. A tunnel that does not start never fails the
  // publish; the reel goes out with thumb_offset instead.
  let tunnel: CoverTunnelHandle | null = null;
  let cover: "cover_url" | "fallback_thumb_offset" | null = null;
  if (config.cover_mode === "cover_url") {
    if (!inputs.coverPath) {
      cover = "fallback_thumb_offset";
      opts.log("warning: cover_mode is cover_url but the reel has no cover image; publishing with thumb_offset instead");
    } else {
      try {
        tunnel = await startCoverTunnel({
          coverPath: inputs.coverPath,
          argv: config.cover_tunnel,
          urlPattern: config.cover_tunnel_url_regex,
          warmupMs: config.cover_tunnel_warmup_ms,
          readyTimeoutMs: config.cover_tunnel_ready_timeout_ms,
          probeFetch: opts.probeFetch,
          spawner: opts.spawnTunnel,
          sleep: opts.sleep ?? defaultSleep,
          now: opts.now ?? Date.now,
        });
        cover = "cover_url";
        opts.log(`cover: ${tunnel.path} is served via ${tunnel.url} until the container is processed`);
      } catch (error) {
        cover = "fallback_thumb_offset";
        opts.log(`warning: the cover tunnel did not start (${scrubError(error, [])}); publishing with thumb_offset instead`);
      }
    }
    opts.onCover?.(cover);
  }

  const containerUrl = `${graphBase(config.api_version, login)}/${encodeURIComponent(credentials.userId)}/media`;
  const containerBody: Record<string, string | number | boolean> = {
    media_type: "REELS",
    upload_type: "resumable",
    caption: captionFor(inputs, "instagram"),
    share_to_feed: config.share_to_feed,
  };
  if (config.cover_mode === "thumb_offset" || cover === "fallback_thumb_offset") {
    containerBody.thumb_offset = config.thumb_offset_ms;
  }

  let containerId = "";
  try {
    // Meta fetches cover_url the moment the container is created. If it still
    // cannot reach the image (subcode 2207052), retry with the URL a couple of
    // times, then re-post without it: a cover problem never fails the publish.
    let coverActive = tunnel !== null;
    let coverAttemptsLeft = coverActive ? COVER_FETCH_ATTEMPTS : 1;
    for (;;) {
      const body: Record<string, string | number | boolean> = { ...containerBody };
      if (coverActive && tunnel) body.cover_url = `${tunnel.url}${tunnel.path}`;
      else if (tunnel) body.thumb_offset = config.thumb_offset_ms;
      try {
        const container = await client.json<{ id?: string }>(containerUrl, {
          method: "POST",
          headers: {
            ...authHeader(token),
            "content-type": "application/x-www-form-urlencoded",
          },
          body: formEncode(body),
        });
        containerId = container?.id ? String(container.id) : "";
        if (!containerId) throw new Error("Instagram container create returned no id");
        break;
      } catch (error) {
        if (!coverActive || !isCoverFetchError(error)) throw error;
        coverAttemptsLeft -= 1;
        if (coverAttemptsLeft > 0) {
          opts.log(client.redact(
            `warning: Instagram could not fetch the cover image (subcode ${COVER_FETCH_SUBCODE}); `
            + `retrying the container in ${COVER_RETRY_WAIT_MS / 1000} s (${coverAttemptsLeft} left)`,
          ));
          await (opts.sleep ?? defaultSleep)(COVER_RETRY_WAIT_MS);
          continue;
        }
        cover = "fallback_thumb_offset";
        opts.onCover?.(cover);
        opts.log(client.redact(
          `warning: Instagram still could not fetch the cover image (subcode ${COVER_FETCH_SUBCODE}); `
          + "re-posting the container with thumb_offset instead",
        ));
        coverActive = false;
      }
    }

    const uploadUrl = `${RUPLOAD}/ig-api-upload/${config.api_version}/${encodeURIComponent(containerId)}`;
    const upload = await client.request(uploadUrl, {
      method: "POST",
      headers: {
        authorization: `OAuth ${token}`,
        offset: "0",
        file_size: String(bytes.length),
        "content-type": "video/mp4",
      },
      body: bytes,
    });
    const uploadText = await upload.text();
    if (!upload.ok) {
      throw new HttpError(
        upload.status,
        client.redact(`Instagram resumable upload failed (HTTP ${upload.status}): ${uploadText.slice(0, 1000)}`),
      );
    }
    if (uploadText.trim()) {
      try {
        const parsed = JSON.parse(uploadText) as {
          success?: boolean;
          message?: string;
          debug_info?: unknown;
          error?: unknown;
        };
        if (parsed?.success === false || (parsed?.error !== undefined && parsed?.error !== null)) {
          throw new Error(client.redact(`Instagram resumable upload failed: ${uploadText.slice(0, 1000)}`));
        }
        if (parsed?.debug_info) {
          opts.log(client.redact(
            `warning: Instagram resumable upload returned debug_info: ${JSON.stringify(parsed.debug_info).slice(0, 500)}`,
          ));
        }
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Instagram resumable upload failed")) throw error;
        // A non-JSON 200 is still a success response from the upload host.
      }
    }

    opts.onState?.("processing");
    await waitForContainer(client, credentials, config.api_version, containerId, {
      pollIntervalMs: opts.pollIntervalMs,
      pollTimeoutMs: opts.pollTimeoutMs,
      sleep: opts.sleep ?? defaultSleep,
      now: opts.now ?? Date.now,
    }, login);
  } finally {
    // The container is FINISHED (or the publish failed): the tunnel's job is
    // done either way. Always kill it and close the one-file server.
    if (tunnel) await tunnel.close();
  }

  const publishUrl = `${graphBase(config.api_version, login)}/${encodeURIComponent(credentials.userId)}/media_publish`;
  const published = await client.json<{ id?: string }>(publishUrl, {
    method: "POST",
    headers: {
      ...authHeader(token),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: formEncode({ creation_id: containerId }),
  });
  const remoteId = published?.id ? String(published.id) : "";
  if (!remoteId) throw new Error("Instagram media_publish returned no id");

  let url: string | null = null;
  try {
    const media = await client.json<{ permalink?: string }>(
      `${graphBase(config.api_version, login)}/${encodeURIComponent(remoteId)}?fields=permalink`,
      { headers: authHeader(token) },
    );
    if (typeof media?.permalink === "string" && media.permalink.startsWith("https://")) {
      url = media.permalink;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    opts.log(client.redact(`warning: published, but could not read the Instagram permalink: ${message}`));
  }
  return { remoteId, url };
}

/**
 * Refresh a long-lived Instagram token before its ~60-day expiry. Instagram
 * Login only: ig_refresh_token does not exist for Facebook Login Page tokens.
 */
export async function refreshInstagramToken(
  client: HttpClient,
  accessToken: string,
): Promise<{ accessToken: string; expiresIn: number | null }> {
  const url = `${GRAPH}/refresh_access_token?grant_type=ig_refresh_token`
    + `&access_token=${encodeURIComponent(accessToken)}`;
  const body = await client.json<{ access_token?: string; expires_in?: number }>(url);
  if (!body?.access_token) throw new Error("Instagram token refresh returned no access_token");
  return {
    accessToken: String(body.access_token),
    expiresIn: typeof body.expires_in === "number" ? body.expires_in : null,
  };
}
