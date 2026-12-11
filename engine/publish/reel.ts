// Reel inputs for publishing: the render, caption, cover and title metadata.
//
// The render is the file S11 declares (`reel.mp4` in the reel dir) and S12
// reviews. As a convenience, an engine-config `dirs.rendersDir` is also
// searched for `<reel-id>.mp4`.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { reelDirOf, SLUG_RE } from "../pipeline/state.ts";
import { EXIT, PublishRefusal } from "./types.ts";

export interface ReelInputs {
  reelId: string;
  reelDir: string;
  /** Absolute render path, or null when neither location has the file. */
  renderPath: string | null;
  caption: string;
  captionPath: string;
  coverPath: string | null;
  scriptMeta: Record<string, unknown>;
  /** First non-empty title_<lang>, then `title`, then the reel id. */
  title: string;
}

export interface ResolveReelInputsOptions {
  /** Engine config `dirs.rendersDir`, already resolved to an absolute path. */
  rendersDir?: string;
}

function readText(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readMeta(path: string): Record<string, unknown> {
  const text = readText(path);
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const meta = (parsed as Record<string, unknown>).meta;
      if (meta && typeof meta === "object" && !Array.isArray(meta)) {
        return meta as Record<string, unknown>;
      }
    }
  } catch { /* a malformed script must not block a publish */ }
  return {};
}

/** Pick the first non-empty `title_<lang>`, then `title`. */
export function titleFromMeta(meta: Record<string, unknown>): string {
  for (const [key, value] of Object.entries(meta)) {
    if (!key.startsWith("title_")) continue;
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  if (typeof meta.title === "string" && meta.title.trim()) return meta.title.trim();
  return "";
}

export function assertReelId(reelId: string): void {
  if (!SLUG_RE.test(reelId)) {
    throw new PublishRefusal(
      `invalid reel id "${reelId}" (expected lowercase letters, digits and hyphens)`,
      EXIT.usage,
    );
  }
}

export function resolveReelInputs(
  contentRoot: string,
  reelId: string,
  opts: ResolveReelInputsOptions = {},
): ReelInputs {
  const reelDir = reelDirOf(contentRoot, reelId);
  const candidates = [join(reelDir, "reel.mp4")];
  if (opts.rendersDir) candidates.push(join(opts.rendersDir, `${reelId}.mp4`));
  const renderPath = candidates.find((candidate) => existsSync(candidate)) ?? null;

  const captionPath = join(reelDir, "caption.txt");
  const caption = (readText(captionPath) ?? "").trim();
  const coverCandidate = join(reelDir, "cover.png");
  const coverPath = existsSync(coverCandidate) ? coverCandidate : null;
  const scriptMeta = readMeta(join(reelDir, "script.json"));
  const title = titleFromMeta(scriptMeta) || reelId;

  return { reelId, reelDir, renderPath, caption, captionPath, coverPath, scriptMeta, title };
}

/** pipeline.json `overall`, or null when the file is missing or unreadable. */
export function readPipelineOverall(contentRoot: string, reelId: string): string | null {
  const text = readText(join(reelDirOf(contentRoot, reelId), "pipeline.json"));
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    return typeof parsed.overall === "string" ? parsed.overall : null;
  } catch {
    return null;
  }
}
