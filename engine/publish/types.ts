// Shared publish types, defaults and the exit-code vocabulary.
//
// The publisher is deliberately channel-neutral: it moves one approved reel
// from a content root to Instagram or YouTube. Nothing here knows about a
// channel, characters, language or visual theme.
import type { InstagramLogin } from "./http.ts";

export type PublishTarget = "instagram" | "youtube";
export type PublishTargetOrAll = PublishTarget | "all";

export type PublishStatus =
  | "not_published"
  | "queued"
  | "uploading"
  | "processing"
  | "published"
  | "scheduled"
  | "failed";

export const PUBLISH_TARGETS: PublishTarget[] = ["instagram", "youtube"];
export const PUBLISH_STATUSES: PublishStatus[] = [
  "not_published", "queued", "uploading", "processing", "published", "scheduled", "failed",
];

/** Exit codes are stable so scripts can distinguish a refusal from a failure. */
export const EXIT = {
  ok: 0,
  failed: 1,
  usage: 2,
  refused: 3,
  killSwitch: 4,
  credentials: 5,
} as const;

export interface PublishTargetState {
  status: PublishStatus;
  remote_id: string | null;
  url: string | null;
  published_at: string | null;
  error: string | null;
  attempts: number;
  dry_run: boolean;
  /**
   * When the post is scheduled to go public (ISO 8601). YouTube: the video is
   * uploaded private with status.publishAt and has a remote_id. Instagram: a
   * pending entry with no remote_id that `publish run-scheduled` publishes.
   */
  scheduled_for: string | null;
  /** Earlier uploads replaced by a newer one (`publish --replace`), oldest first. */
  history: PublishHistoryEntry[];
}

export interface PublishHistoryEntry {
  remote_id: string;
  url: string | null;
  replaced_at: string;
}

export type RequiredItem = "title" | "caption" | "cover";
export const REQUIRED_ITEMS: RequiredItem[] = ["title", "caption", "cover"];

export interface PublishApproval {
  approved: boolean;
  approved_at: string | null;
  note: string | null;
}

export interface PublishRecord {
  reel_id: string;
  approval: PublishApproval;
  targets: Record<PublishTarget, PublishTargetState>;
}

export interface InstagramConfig {
  /**
   * `instagram`: Instagram API with Instagram Login (graph.instagram.com).
   * `facebook`: Instagram API with Facebook Login (graph.facebook.com, Page token).
   */
  login: InstagramLogin;
  share_to_feed: boolean;
  api_version: string;
  /**
   * `resumable` (default) uploads the mp4 to rupload.facebook.com. In the
   * field that fails for reels longer than ~30 s (ProcessingFailedError); the
   * working path is `video_url`: no upload_type, the container carries a
   * public https URL (served through the short-lived publish tunnel) and Meta
   * downloads the video itself.
   */
  upload_mode: "resumable" | "video_url";
  /**
   * Optional local transcode run before upload or serving: an argv array whose
   * `{in}` becomes the render path and `{out}` a temp file. The transcoded
   * file is what is served or uploaded; the temp file is deleted afterwards.
   */
  transcode: string[];
  /**
   * `thumb_offset` sends the frame offset; `none` omits the cover parameter;
   * `cover_url` serves the reel's cover image through a short-lived public
   * tunnel and sends that URL as `cover_url` (see publish-tunnel.ts).
   */
  cover_mode: "thumb_offset" | "none" | "cover_url";
  thumb_offset_ms: number;
  /**
   * Tunnel command exposing the local cover server while a `cover_url` publish
   * runs: an argv array where every `{port}` becomes the loopback port.
   * Any tunnel works. Required for `cover_mode: "cover_url"`.
   */
  cover_tunnel: string[];
  /** Matches the public https URL the tunnel prints on stdout or stderr. */
  cover_tunnel_url_regex: string;
  /**
   * Wait after the tunnel URL is parsed before the first reachability probe:
   * a fresh tunnel hostname needs a moment to resolve publicly, and Meta
   * fetches cover_url immediately when the container is created.
   */
  cover_tunnel_warmup_ms: number;
  /** Probe the public URL until it serves the image, at most this long. */
  cover_tunnel_ready_timeout_ms: number;
}

/** Default `cover_tunnel_url_regex`: a cloudflared quick-tunnel hostname. */
export const DEFAULT_COVER_TUNNEL_URL_REGEX = "https://[a-z0-9-]+\\.trycloudflare\\.com";

export interface YouTubeConfig {
  privacy: "public" | "unlisted" | "private";
  category_id: string;
  made_for_kids: boolean;
  set_thumbnail: boolean;
  notify_subscribers: boolean;
  /** null omits the disclosure field; true/false sends containsSyntheticMedia. */
  synthetic_media: boolean | null;
}

export interface HttpConfig {
  timeout_ms: number;
  poll_interval_ms: number;
  poll_timeout_ms: number;
  /** Poll timeout used for `upload_mode: "video_url"`: Meta downloads the video first. */
  video_url_poll_timeout_ms: number;
}

export interface PublishConfig {
  enabled: PublishTarget[];
  dry_run: boolean;
  kill_switch: boolean;
  /** Items every published reel must have; a missing one refuses the publish. */
  require: RequiredItem[];
  instagram: InstagramConfig;
  youtube: YouTubeConfig;
  http: HttpConfig;
}

/** One JSON line in <contentRoot>/publish/audit.jsonl. */
export interface AuditEntry {
  ts: string;
  reel_id: string;
  target: PublishTargetOrAll;
  action: string;
  result: string;
  [key: string]: unknown;
}

export function isPublishTarget(value: unknown): value is PublishTarget {
  return value === "instagram" || value === "youtube";
}

export function isPublishStatus(value: unknown): value is PublishStatus {
  return typeof value === "string" && (PUBLISH_STATUSES as string[]).includes(value);
}

export function emptyTargetState(): PublishTargetState {
  return {
    status: "not_published",
    remote_id: null,
    url: null,
    published_at: null,
    error: null,
    attempts: 0,
    dry_run: false,
    scheduled_for: null,
    history: [],
  };
}

export function emptyPublishRecord(reelId: string): PublishRecord {
  return {
    reel_id: reelId,
    approval: { approved: false, approved_at: null, note: null },
    targets: {
      instagram: emptyTargetState(),
      youtube: emptyTargetState(),
    },
  };
}

export function defaultPublishConfig(): PublishConfig {
  return {
    enabled: [],
    dry_run: true,
    kill_switch: false,
    require: [...REQUIRED_ITEMS],
    instagram: {
      login: "instagram",
      share_to_feed: true,
      api_version: "v23.0",
      upload_mode: "resumable",
      transcode: [],
      cover_mode: "thumb_offset",
      thumb_offset_ms: 0,
      cover_tunnel: [],
      cover_tunnel_url_regex: DEFAULT_COVER_TUNNEL_URL_REGEX,
      cover_tunnel_warmup_ms: 10_000,
      cover_tunnel_ready_timeout_ms: 60_000,
    },
    youtube: {
      privacy: "private",
      category_id: "22",
      made_for_kids: false,
      set_thumbnail: true,
      notify_subscribers: false,
      synthetic_media: null,
    },
    http: {
      timeout_ms: 120000,
      poll_interval_ms: 5000,
      poll_timeout_ms: 600000,
      video_url_poll_timeout_ms: 900000,
    },
  };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/**
 * Normalise a publish.json read from disk. Unknown or malformed fields fall
 * back to their empty value so a hand-edited record can never crash status.
 */
export function normalizePublishRecord(reelId: string, raw: unknown): PublishRecord {
  const out = emptyPublishRecord(reelId);
  const obj = asRecord(raw);
  if (!obj) return out;
  if (typeof obj.reel_id === "string" && obj.reel_id.trim()) out.reel_id = obj.reel_id.trim();

  const approval = asRecord(obj.approval);
  if (approval) {
    if (typeof approval.approved === "boolean") out.approval.approved = approval.approved;
    if (typeof approval.approved_at === "string" || approval.approved_at === null) {
      out.approval.approved_at = approval.approved_at;
    }
    if (typeof approval.note === "string" || approval.note === null) out.approval.note = approval.note;
  }

  const targets = asRecord(obj.targets);
  if (targets) {
    for (const target of PUBLISH_TARGETS) {
      const state = asRecord(targets[target]);
      if (!state) continue;
      const into = out.targets[target];
      if (isPublishStatus(state.status)) into.status = state.status;
      if (typeof state.remote_id === "string" || state.remote_id === null) into.remote_id = state.remote_id;
      if (typeof state.url === "string" || state.url === null) into.url = state.url;
      if (typeof state.published_at === "string" || state.published_at === null) into.published_at = state.published_at;
      if (typeof state.error === "string" || state.error === null) into.error = state.error;
      if (typeof state.attempts === "number" && Number.isFinite(state.attempts) && state.attempts >= 0) {
        into.attempts = Math.floor(state.attempts);
      }
      if (typeof state.dry_run === "boolean") into.dry_run = state.dry_run;
      if (typeof state.scheduled_for === "string" && !Number.isNaN(Date.parse(state.scheduled_for))) {
        into.scheduled_for = state.scheduled_for;
      }
      if (Array.isArray(state.history)) {
        into.history = [];
        for (const item of state.history) {
          const entry = asRecord(item);
          if (!entry || typeof entry.remote_id !== "string" || !entry.remote_id) continue;
          into.history.push({
            remote_id: entry.remote_id,
            url: typeof entry.url === "string" ? entry.url : null,
            replaced_at: typeof entry.replaced_at === "string" ? entry.replaced_at : "",
          });
        }
      }
    }
  }
  return out;
}

/**
 * A refusal is a deliberate no-op (approval, pipeline, kill switch, quota,
 * missing credentials), not a failed upload. The exit code is carried on the
 * error so the runner can return it unchanged.
 */
export class PublishRefusal extends Error {
  exitCode: number;
  constructor(message: string, exitCode: number = EXIT.refused) {
    super(message);
    this.name = "PublishRefusal";
    this.exitCode = exitCode;
  }
}
