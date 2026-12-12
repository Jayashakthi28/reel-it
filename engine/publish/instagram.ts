// Instagram Reels publishing through the Instagram API with Instagram Login
// (graph.instagram.com) or with Facebook Login (graph.facebook.com), chosen by
// `publish.instagram.login`. Both use the same endpoints and rupload host.
//
// The caller performs the quota pre-flight (checkInstagramQuota), then this
// module creates a REELS container and publishes it. With
// `upload_mode: "resumable"` (default) the container carries upload_type and
// the mp4 is uploaded to rupload.facebook.com; with
// `upload_mode: "video_url"` the container carries a public video_url served
// through the short-lived publish tunnel (see publish-tunnel.ts) and Meta
// downloads the video itself. Either way the container is polled until
// FINISHED and then published. A best-effort permalink read fills the public
// URL; if it fails the video is still published and `url` stays null.
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  coverContentType, defaultTunnelSpawner, startPublishTunnel,
  type PublishTunnelFile, type PublishTunnelHandle, type TunnelSpawner,
} from "./publish-tunnel.ts";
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

/**
 * Run the configured local transcode (`{in}`/`{out}` argv) and wait for it.
 * A non-zero exit or a spawn failure fails the publish: without the transcode
 * the render is known to be rejected by the platform.
 */
async function runTranscode(argv: string[], spawner: TunnelSpawner): Promise<void> {
  let child: ChildProcess;
  try {
    child = spawner(argv);
  } catch (error) {
    throw new Error(`the transcode command could not start: ${error instanceof Error ? error.message : String(error)}`);
  }
  await new Promise<void>((resolve, reject) => {
    let stderr = "";
    child.stderr?.on("data", (chunk: string | Buffer) => {
      stderr += chunk.toString();
    });
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`the transcode command failed with exit code ${code}: ${stderr.slice(-500).trim()}`));
    });
    child.once("error", (error: Error) => {
      reject(new Error(`the transcode command could not start: ${error.message}`));
    });
  });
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
  /** Injectable tunnel spawner for the publish tunnel (tests). */
  spawnTunnel?: TunnelSpawner;
  /** Injectable transcode spawner for `publish.instagram.transcode` (tests). */
  spawnTranscode?: TunnelSpawner;
  /** Injectable fetch for the media-URL reachability probes (tests). */
  probeFetch?: typeof fetch;
  /** Poll timeout for `upload_mode: "video_url"` (Meta downloads the video first). */
  videoUrlPollTimeoutMs?: number;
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
  const login: InstagramLogin = config.login ?? "instagram";
  const videoUrlMode = config.upload_mode === "video_url";

  opts.onState?.("uploading");
  opts.onAttempt?.();

  // The container create carries the public URL(s), so the tunnel must be up
  // first. In resumable mode only the cover rides the tunnel: a tunnel that
  // does not start falls back to thumb_offset and never fails the publish. In
  // video_url mode the video itself rides the tunnel, so a tunnel failure
  // fails the publish with a clear error.
  let servedPath = renderPath;
  let tempDir: string | null = null;
  try {
    // The configured transcode runs first; its output is what is served or
    // uploaded, and the temp file is always removed afterwards.
    if (config.transcode.length > 0) {
      tempDir = mkdtempSync(join(tmpdir(), "reel-it-transcode-"));
      const outPath = join(tempDir, "reel.mp4");
      opts.log("transcode: converting the render before upload (publish.instagram.transcode)");
      await runTranscode(
        config.transcode.map((part) => part.replaceAll("{in}", renderPath).replaceAll("{out}", outPath)),
        opts.spawnTranscode ?? defaultTunnelSpawner,
      );
      servedPath = outPath;
    }

    let tunnel: PublishTunnelHandle | null = null;
    let cover: "cover_url" | "fallback_thumb_offset" | null = null;
    const wantCoverUrl = config.cover_mode === "cover_url";
    const tunnelFiles: PublishTunnelFile[] = [];
    if (videoUrlMode) {
      tunnelFiles.push({ name: "reel.mp4", filePath: servedPath, contentType: "video/mp4" });
    }
    if (wantCoverUrl && inputs.coverPath) {
      tunnelFiles.push({ name: "cover.png", filePath: inputs.coverPath, contentType: coverContentType(inputs.coverPath) });
    }
    if (wantCoverUrl && !inputs.coverPath) {
      cover = "fallback_thumb_offset";
      opts.log("warning: cover_mode is cover_url but the reel has no cover image; publishing with thumb_offset instead");
    }
    if (tunnelFiles.length > 0) {
      try {
        tunnel = await startPublishTunnel({
          files: tunnelFiles,
          argv: config.cover_tunnel,
          urlPattern: config.cover_tunnel_url_regex,
          warmupMs: config.cover_tunnel_warmup_ms,
          readyTimeoutMs: config.cover_tunnel_ready_timeout_ms,
          probeFetch: opts.probeFetch,
          spawner: opts.spawnTunnel,
          sleep: opts.sleep ?? defaultSleep,
          now: opts.now ?? Date.now,
        });
        if (wantCoverUrl && inputs.coverPath) cover = "cover_url";
        const servedNames = Object.keys(tunnel.paths).join(" and ");
        opts.log(`publish tunnel: ${servedNames} ${servedNames.includes(" and ") ? "are" : "is"} served via ${tunnel.url} until the container is processed`);
      } catch (error) {
        if (videoUrlMode) {
          throw new Error(`the publish tunnel did not start, so the video cannot be delivered (${scrubError(error, [])})`);
        }
        cover = "fallback_thumb_offset";
        opts.log(`warning: the cover tunnel did not start (${scrubError(error, [])}); publishing with thumb_offset instead`);
      }
    }
    if (wantCoverUrl) opts.onCover?.(cover ?? "fallback_thumb_offset");

    const containerUrl = `${graphBase(config.api_version, login)}/${encodeURIComponent(credentials.userId)}/media`;
    const containerBody: Record<string, string | number | boolean> = {
      media_type: "REELS",
      caption: captionFor(inputs, "instagram"),
      share_to_feed: config.share_to_feed,
    };
    // video_url mode sends no upload_type: Meta downloads the video from the
    // public URL while the container is processed.
    if (!videoUrlMode) containerBody.upload_type = "resumable";

    let containerId = "";
    try {
      // Meta fetches the URLs the moment the container is created. If it still
      // cannot reach the cover image (subcode 2207052), retry with the URL a
      // couple of times, then re-post without it: a cover problem never fails
      // the publish.
      let coverActive = !!(tunnel && cover === "cover_url");
      let coverAttemptsLeft = coverActive ? COVER_FETCH_ATTEMPTS : 1;
      for (;;) {
        const body: Record<string, string | number | boolean> = { ...containerBody };
        if (tunnel) {
          if (coverActive) body.cover_url = `${tunnel.url}${tunnel.paths["cover.png"]}`;
          if (videoUrlMode) body.video_url = `${tunnel.url}${tunnel.paths["reel.mp4"]}`;
        }
        if (!coverActive && (config.cover_mode === "thumb_offset" || cover === "fallback_thumb_offset")) {
          body.thumb_offset = config.thumb_offset_ms;
        }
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

      if (!videoUrlMode) {
        const bytes = readRender(servedPath);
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
      }

      opts.onState?.("processing");
      await waitForContainer(client, credentials, config.api_version, containerId, {
        pollIntervalMs: opts.pollIntervalMs,
        // video_url mode: Meta downloads the video before the container is
        // FINISHED; that takes minutes on a slow uplink.
        pollTimeoutMs: videoUrlMode ? opts.videoUrlPollTimeoutMs ?? opts.pollTimeoutMs : opts.pollTimeoutMs,
        sleep: opts.sleep ?? defaultSleep,
        now: opts.now ?? Date.now,
      }, login);
    } finally {
      // The container is FINISHED (or the publish failed): the tunnel's job is
      // done either way. Always kill it and close the file server.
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
  } finally {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  }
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
