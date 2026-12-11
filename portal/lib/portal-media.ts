// Media resolution for one reel.
//
// Media paths are always derived server-side from a fixed candidate list; a
// request can only name the kind (render/cover/contact-sheet), never a path.
// Artifact paths recorded in pipeline.json are honoured only when they resolve
// inside the read roots the portal is allowed to expose.
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  asNonEmptyString,
  asRecord,
  fileSize,
  isFile,
  isInside,
  isInsideReal,
  isInsideRealAny,
  listFiles,
  readJsonObject,
} from "./portal-fs.ts";

export interface MediaContext {
  projectRoot: string;
  contentRoot: string;
  repoRoot: string;
  reelDir: string;
  reelId: string;
}

export interface ResolvedMedia {
  path: string;
  name: string;
  size: number;
}

export interface StageArtifacts {
  id: string;
  artifacts: string[];
}

/** Roots a render artifact may live under: content, project, repo renders/, public. */
export function allowedReadRoots(ctx: MediaContext): string[] {
  return [
    resolve(ctx.contentRoot),
    resolve(ctx.projectRoot),
    resolve(ctx.repoRoot, "renders"),
    resolve(ctx.repoRoot, "portal", "public"),
  ];
}

function mediaAt(path: string): ResolvedMedia | null {
  if (!isFile(path)) return null;
  const size = fileSize(path);
  if (size === null) return null;
  return { path, name: basename(path), size };
}

/** Expand a configured directory value the way the engine's config resolver does. */
function expandConfiguredDir(value: string, projectRoot: string, repoRoot: string): string {
  let expanded = value.trim();
  if (expanded.startsWith("~/")) expanded = join(process.env.HOME ?? "", expanded.slice(2));
  else if (expanded === "~") expanded = process.env.HOME ?? expanded;
  expanded = expanded
    .replace(/\{projectRoot\}/g, projectRoot)
    .replace(/\{pluginRoot\}/g, repoRoot)
    .replace(/\{repoRoot\}/g, repoRoot);
  return isAbsolute(expanded) ? resolve(expanded) : resolve(projectRoot, expanded);
}

/**
 * Renderer output directory: `dirs.videoDir` from the project config, falling
 * back to the bundled engine config (shipped example last), then the bundled
 * Remotion template. Mirrors the engine precedence without importing it.
 */
export function resolveVideoDir(projectRoot: string, repoRoot: string): string {
  const candidates = [
    join(projectRoot, "reel-it.config.json"),
    join(repoRoot, "engine", "config.json"),
    join(repoRoot, "engine", "config.example.json"),
  ];
  for (const candidate of candidates) {
    const config = readJsonObject(candidate);
    if (!config) continue;
    const dirs = asRecord(config.dirs);
    const paths = asRecord(config.paths);
    const raw =
      asNonEmptyString(dirs?.videoDir) ??
      asNonEmptyString(dirs?.video) ??
      asNonEmptyString(paths?.videoDir) ??
      asNonEmptyString(paths?.video) ??
      asNonEmptyString(config.videoDir);
    if (raw) return expandConfiguredDir(raw, projectRoot, repoRoot);
  }
  return join(repoRoot, "templates", "remotion-project");
}

/**
 * First existing render, in the contract order:
 * stage artifacts (.mp4) > reelDir/reel.mp4 > project renders > repo renders >
 * renderer out/ > any other .mp4 directly in the reel dir (sorted).
 */
export function resolveRender(ctx: MediaContext, stages: StageArtifacts[]): ResolvedMedia | null {
  const roots = allowedReadRoots(ctx);
  const videoOut = join(resolveVideoDir(ctx.projectRoot, ctx.repoRoot), "out");

  for (const stage of stages) {
    for (const artifact of stage.artifacts) {
      if (!artifact.toLowerCase().endsWith(".mp4")) continue;
      const abs = resolve(ctx.reelDir, artifact);
      if (!roots.some((root) => isInside(root, abs))) continue;
      // Canonical check: an artifact symlink must not escape its root.
      if (!isInsideRealAny(roots, abs)) continue;
      const media = mediaAt(abs);
      if (media) return media;
    }
  }

  const candidates = [
    join(ctx.reelDir, "reel.mp4"),
    join(ctx.projectRoot, "renders", `${ctx.reelId}.mp4`),
    join(ctx.repoRoot, "renders", `${ctx.reelId}.mp4`),
    join(videoOut, `${ctx.reelId}.mp4`),
  ];
  // The configured renderer output directory is server-derived, so it is a
  // legitimate extra root alongside the standard ones.
  const candidateRoots = [...roots, videoOut];
  for (const candidate of candidates) {
    if (!isInsideRealAny(candidateRoots, candidate)) continue;
    const media = mediaAt(candidate);
    if (media) return media;
  }

  for (const name of listFiles(ctx.reelDir)) {
    if (!name.toLowerCase().endsWith(".mp4")) continue;
    const abs = join(ctx.reelDir, name);
    if (!isInsideReal(ctx.reelDir, abs)) continue;
    const media = mediaAt(abs);
    if (media) return media;
  }
  return null;
}

/** Cover still: cover.png first, then cover.jpg (no other extensions). */
export function resolveCover(reelDir: string): ResolvedMedia | null {
  const png = join(reelDir, "cover.png");
  if (isInsideReal(reelDir, png)) {
    const media = mediaAt(png);
    if (media) return media;
  }
  const jpg = join(reelDir, "cover.jpg");
  return isInsideReal(reelDir, jpg) ? mediaAt(jpg) : null;
}

export function resolveContactSheet(reelDir: string): ResolvedMedia | null {
  const path = join(reelDir, "contact-sheet.png");
  return isInsideReal(reelDir, path) ? mediaAt(path) : null;
}

/** Content-Type for a resolved media file, by extension. */
export function contentTypeForMedia(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".mp4")) return "video/mp4";
  return "application/octet-stream";
}
