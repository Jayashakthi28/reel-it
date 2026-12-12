// Reel inputs for publishing: the render, caption, cover and title metadata.
//
// The render is the file S11 declares (`reel.mp4` in the reel dir) and S12
// reviews. As a convenience, an engine-config `dirs.rendersDir` is also
// searched for `<reel-id>.mp4`.
import { closeSync, existsSync, openSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";
import { reelDirOf, SLUG_RE } from "../pipeline/state.ts";
import { EXIT, PublishRefusal, type RequiredItem } from "./types.ts";

export type CaptionTarget = "instagram" | "youtube";

export interface ReelInputs {
  reelId: string;
  reelDir: string;
  /** Absolute render path, or null when neither location has the file. */
  renderPath: string | null;
  /** Generic `caption.txt`; kept for tools and older reels. */
  caption: string;
  /** Platform-specific `caption.instagram.txt`, empty when absent. */
  captionInstagram: string;
  /** Platform-specific `caption.youtube.txt`, empty when absent. */
  captionYoutube: string;
  captionPath: string;
  coverPath: string | null;
  scriptMeta: Record<string, unknown>;
  /** First non-empty title_<lang>, then `title`, then the reel id. */
  title: string;
}

/**
 * The caption a target publishes: its platform file when present, otherwise
 * the generic `caption.txt`. Both platform files are optional, so an older
 * reel with only `caption.txt` keeps publishing unchanged.
 */
export function captionFor(inputs: ReelInputs, target: CaptionTarget): string {
  const specific = target === "youtube" ? inputs.captionYoutube : inputs.captionInstagram;
  return (specific || inputs.caption).trim();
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
  const captionInstagram = (readText(join(reelDir, "caption.instagram.txt")) ?? "").trim();
  const captionYoutube = (readText(join(reelDir, "caption.youtube.txt")) ?? "").trim();
  const coverCandidate = join(reelDir, "cover.png");
  const coverPath = existsSync(coverCandidate) ? coverCandidate : null;
  const scriptMeta = readMeta(join(reelDir, "script.json"));
  const title = titleFromMeta(scriptMeta) || reelId;

  return {
    reelId,
    reelDir,
    renderPath,
    caption,
    captionInstagram,
    captionYoutube,
    captionPath,
    coverPath,
    scriptMeta,
    title,
  };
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

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** True when the file starts with the 8-byte PNG signature. */
export function hasPngHeader(path: string | null): boolean {
  if (!path) return false;
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(PNG_SIGNATURE.length);
    const read = readSync(fd, head, 0, head.length, 0);
    return read === head.length && head.equals(PNG_SIGNATURE);
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Which of the configured required items this reel lacks, in a stable order:
 * title (non-empty script meta title), caption (any of caption.txt,
 * caption.instagram.txt or caption.youtube.txt) and cover (cover.png with a
 * valid PNG header).
 */
export function missingRequired(inputs: ReelInputs, required: RequiredItem[]): RequiredItem[] {
  const missing: RequiredItem[] = [];
  const hasCaption = !!(
    inputs.caption.trim() || inputs.captionInstagram.trim() || inputs.captionYoutube.trim()
  );
  if (required.includes("title") && !titleFromMeta(inputs.scriptMeta)) missing.push("title");
  if (required.includes("caption") && !hasCaption) missing.push("caption");
  if (required.includes("cover") && !hasPngHeader(inputs.coverPath)) missing.push("cover");
  return missing;
}
