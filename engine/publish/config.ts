// The `publish` key of reel-it.config.json: read, validate and merge defaults.
//
// File resolution is exactly the engine's: --config / REEL_IT_CONFIG, then
// <projectRoot>/reel-it.config.json, then the plugin's engine/config.json and
// engine/config.example.json. Only the `publish` key is interpreted here, so
// the existing engine loader is untouched.
import { existsSync, readFileSync } from "node:fs";
import { configFileCandidates } from "../pipeline/config.ts";
import { INSTAGRAM_LOGINS, type InstagramLogin } from "./http.ts";
import type { EngineRoots } from "../pipeline/paths.ts";
import {
  defaultPublishConfig,
  isPublishTarget,
  REQUIRED_ITEMS,
  type PublishConfig,
  type RequiredItem,
  type PublishTarget,
} from "./types.ts";

const TOP_KEYS = new Set(["enabled", "dry_run", "kill_switch", "require", "instagram", "youtube", "http"]);
const INSTAGRAM_KEYS = new Set([
  "login", "share_to_feed", "api_version", "upload_mode", "transcode", "cover_mode", "thumb_offset_ms",
  "cover_tunnel", "cover_tunnel_url_regex", "cover_tunnel_warmup_ms", "cover_tunnel_ready_timeout_ms",
]);
const YOUTUBE_KEYS = new Set([
  "privacy", "category_id", "made_for_kids", "set_thumbnail", "notify_subscribers", "synthetic_media",
]);
const HTTP_KEYS = new Set(["timeout_ms", "poll_interval_ms", "poll_timeout_ms", "video_url_poll_timeout_ms"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function objectAt(value: unknown, key: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`${key} must be an object`);
  return value;
}

function rejectUnknown(obj: Record<string, unknown>, allowed: Set<string>, prefix: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new Error(`unknown ${prefix} config key "${key}"`);
  }
}

function booleanAt(obj: Record<string, unknown>, key: string, prefix: string, fallback: boolean): boolean {
  if (obj[key] === undefined) return fallback;
  if (typeof obj[key] !== "boolean") throw new Error(`${prefix}.${key} must be true or false`);
  return obj[key] as boolean;
}

function positiveIntAt(obj: Record<string, unknown>, key: string, prefix: string, fallback: number): number {
  if (obj[key] === undefined) return fallback;
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${prefix}.${key} must be a positive number`);
  }
  return Math.floor(value);
}

function nonNegativeIntAt(obj: Record<string, unknown>, key: string, prefix: string, fallback: number): number {
  if (obj[key] === undefined) return fallback;
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new Error(`${prefix}.${key} must be zero or a positive number`);
  }
  return Math.floor(value);
}

function stringAt(obj: Record<string, unknown>, key: string, prefix: string, fallback: string): string {
  if (obj[key] === undefined) return fallback;
  if (typeof obj[key] !== "string" || !obj[key].trim()) {
    throw new Error(`${prefix}.${key} must be a non-empty string`);
  }
  return (obj[key] as string).trim();
}

/** Validate a loose `publish` object and merge it over the defaults. */
export function normalizePublishConfig(raw: unknown = {}): PublishConfig {
  const cfg = defaultPublishConfig();
  if (raw === undefined) return cfg;
  if (raw === null) throw new Error('"publish" must be an object');
  if (!isRecord(raw)) throw new Error('"publish" must be an object');
  rejectUnknown(raw, TOP_KEYS, "publish");

  if (raw.enabled !== undefined) {
    if (!Array.isArray(raw.enabled)) {
      throw new Error('publish.enabled must be an array containing "instagram" and/or "youtube"');
    }
    for (const target of raw.enabled) {
      if (!isPublishTarget(target)) {
        throw new Error(`unknown publish target "${String(target)}" in publish.enabled`);
      }
    }
    cfg.enabled = [...new Set(raw.enabled as PublishTarget[])];
  }
  cfg.dry_run = booleanAt(raw, "dry_run", "publish", cfg.dry_run);
  cfg.kill_switch = booleanAt(raw, "kill_switch", "publish", cfg.kill_switch);

  if (raw.require !== undefined) {
    if (!Array.isArray(raw.require)) {
      throw new Error('publish.require must be an array of "title", "caption" and/or "cover"');
    }
    for (const item of raw.require) {
      if (!(REQUIRED_ITEMS as unknown[]).includes(item)) {
        throw new Error(`unknown item "${String(item)}" in publish.require (expected title, caption or cover)`);
      }
    }
    cfg.require = [...new Set(raw.require as RequiredItem[])];
  }

  const instagram = objectAt(raw.instagram, "publish.instagram");
  rejectUnknown(instagram, INSTAGRAM_KEYS, "publish.instagram");
  if (instagram.login !== undefined) {
    if (!(INSTAGRAM_LOGINS as unknown[]).includes(instagram.login)) {
      throw new Error('publish.instagram.login must be "instagram" or "facebook"');
    }
    cfg.instagram.login = instagram.login as InstagramLogin;
  }
  cfg.instagram.share_to_feed = booleanAt(instagram, "share_to_feed", "publish.instagram", cfg.instagram.share_to_feed);
  cfg.instagram.api_version = stringAt(instagram, "api_version", "publish.instagram", cfg.instagram.api_version);
  if (!/^v\d+\.\d+$/.test(cfg.instagram.api_version)) {
    throw new Error(`publish.instagram.api_version must look like "v23.0", got "${cfg.instagram.api_version}"`);
  }
  if (instagram.upload_mode !== undefined) {
    if (instagram.upload_mode !== "resumable" && instagram.upload_mode !== "video_url") {
      throw new Error('publish.instagram.upload_mode must be "resumable" or "video_url"');
    }
    cfg.instagram.upload_mode = instagram.upload_mode;
  }
  if (instagram.transcode !== undefined) {
    const value = instagram.transcode;
    if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item.trim())) {
      throw new Error("publish.instagram.transcode must be a non-empty array of command-line argument strings");
    }
    if (!value.some((item) => String(item).includes("{in}")) || !value.some((item) => String(item).includes("{out}"))) {
      throw new Error('publish.instagram.transcode must contain an "{in}" and an "{out}" placeholder');
    }
    cfg.instagram.transcode = (value as string[]).map((item) => item.trim());
  }
  if (instagram.cover_mode !== undefined) {
    if (instagram.cover_mode !== "thumb_offset" && instagram.cover_mode !== "none" && instagram.cover_mode !== "cover_url") {
      throw new Error('publish.instagram.cover_mode must be "thumb_offset", "none" or "cover_url"');
    }
    cfg.instagram.cover_mode = instagram.cover_mode;
  }
  cfg.instagram.thumb_offset_ms = nonNegativeIntAt(
    instagram, "thumb_offset_ms", "publish.instagram", cfg.instagram.thumb_offset_ms,
  );
  if (instagram.cover_tunnel !== undefined) {
    const value = instagram.cover_tunnel;
    if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item.trim())) {
      throw new Error("publish.instagram.cover_tunnel must be a non-empty array of command-line argument strings");
    }
    if (!value.some((item) => String(item).includes("{port}"))) {
      throw new Error('publish.instagram.cover_tunnel must contain a "{port}" placeholder for the local cover server port');
    }
    cfg.instagram.cover_tunnel = (value as string[]).map((item) => item.trim());
  }
  if (instagram.cover_tunnel_url_regex !== undefined) {
    const value = instagram.cover_tunnel_url_regex;
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("publish.instagram.cover_tunnel_url_regex must be a non-empty string");
    }
    try {
      new RegExp(value);
    } catch {
      throw new Error(`publish.instagram.cover_tunnel_url_regex is not a valid regular expression: ${value}`);
    }
    cfg.instagram.cover_tunnel_url_regex = value.trim();
  }
  cfg.instagram.cover_tunnel_warmup_ms = nonNegativeIntAt(
    instagram, "cover_tunnel_warmup_ms", "publish.instagram", cfg.instagram.cover_tunnel_warmup_ms,
  );
  cfg.instagram.cover_tunnel_ready_timeout_ms = positiveIntAt(
    instagram, "cover_tunnel_ready_timeout_ms", "publish.instagram", cfg.instagram.cover_tunnel_ready_timeout_ms,
  );
  if (cfg.instagram.cover_mode === "cover_url" && cfg.instagram.cover_tunnel.length === 0) {
    throw new Error(
      'publish.instagram.cover_mode "cover_url" requires publish.instagram.cover_tunnel: '
      + 'an argv array with a "{port}" placeholder that exposes the local cover server',
    );
  }

  const youtube = objectAt(raw.youtube, "publish.youtube");
  rejectUnknown(youtube, YOUTUBE_KEYS, "publish.youtube");
  if (youtube.privacy !== undefined) {
    if (!["public", "unlisted", "private"].includes(String(youtube.privacy))) {
      throw new Error('publish.youtube.privacy must be "public", "unlisted" or "private"');
    }
    cfg.youtube.privacy = youtube.privacy as "public" | "unlisted" | "private";
  }
  cfg.youtube.category_id = stringAt(youtube, "category_id", "publish.youtube", cfg.youtube.category_id);
  if (!/^\d+$/.test(cfg.youtube.category_id)) {
    throw new Error(`publish.youtube.category_id must be a numeric video category id, got "${cfg.youtube.category_id}"`);
  }
  cfg.youtube.made_for_kids = booleanAt(youtube, "made_for_kids", "publish.youtube", cfg.youtube.made_for_kids);
  cfg.youtube.set_thumbnail = booleanAt(youtube, "set_thumbnail", "publish.youtube", cfg.youtube.set_thumbnail);
  cfg.youtube.notify_subscribers = booleanAt(
    youtube, "notify_subscribers", "publish.youtube", cfg.youtube.notify_subscribers,
  );
  if (youtube.synthetic_media !== undefined) {
    if (youtube.synthetic_media !== null && typeof youtube.synthetic_media !== "boolean") {
      throw new Error("publish.youtube.synthetic_media must be true, false or null");
    }
    cfg.youtube.synthetic_media = youtube.synthetic_media as boolean | null;
  }

  const http = objectAt(raw.http, "publish.http");
  rejectUnknown(http, HTTP_KEYS, "publish.http");
  cfg.http.timeout_ms = positiveIntAt(http, "timeout_ms", "publish.http", cfg.http.timeout_ms);
  cfg.http.poll_interval_ms = positiveIntAt(http, "poll_interval_ms", "publish.http", cfg.http.poll_interval_ms);
  cfg.http.poll_timeout_ms = positiveIntAt(http, "poll_timeout_ms", "publish.http", cfg.http.poll_timeout_ms);
  cfg.http.video_url_poll_timeout_ms = positiveIntAt(
    http, "video_url_poll_timeout_ms", "publish.http", cfg.http.video_url_poll_timeout_ms,
  );
  return cfg;
}

export interface LoadPublishConfigOptions {
  /** Explicit config file, same precedence as the engine's --config. */
  configPath?: string;
  env?: NodeJS.ProcessEnv;
}

/** Read the first existing config file and return its raw `publish` value. */
export function readRawPublishConfig(roots: EngineRoots, opts: LoadPublishConfigOptions = {}): unknown {
  for (const candidate of configFileCandidates(roots, opts.configPath)) {
    if (!existsSync(candidate)) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(candidate, "utf8"));
    } catch {
      throw new Error("invalid JSON in the publish config file");
    }
    if (!isRecord(parsed)) throw new Error("the publish config file must contain a JSON object");
    return parsed.publish;
  }
  return undefined;
}

export function loadPublishConfig(roots: EngineRoots, opts: LoadPublishConfigOptions = {}): PublishConfig {
  return normalizePublishConfig(readRawPublishConfig(roots, opts));
}
