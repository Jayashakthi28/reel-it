// Shared helpers for the learning loop. Channel-neutral; pack-, skill- and
// content-root-aware (see pipeline/paths.ts for the two-root model).
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { coerceRoots, listPackNames, packDirOf, resolveLogicalPath, type EngineRoots } from "../pipeline/paths.ts";

export const learningDirOfRepo = (repoRoot: string): string => join(repoRoot, "content", "learning");

/** Default learning output dir: <contentRoot>/learning. `input` may be roots or a content root. */
export function learningDirOf(input: EngineRoots | string): string {
  if (typeof input === "string") return join(input, "learning");
  return join(input.contentRoot, "learning");
}

export function repoRootOf(importMetaUrl: string, up = 2): string {
  return resolve(dirname(fileURLToPath(importMetaUrl)), ...Array(up).fill(".."));
}

export function readIf(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

export function writeFile(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

export function today(): string { return new Date().toISOString().slice(0, 10); }

/** ISO date stamp; absolute form (YYYY-MM-DD...). */
export function nowIso(): string { return new Date().toISOString(); }

/** Logical (repo-style) path for citations, relative to project or plugin root. */
export function rel(repoRoot: string, absPath: string): string;
export function rel(roots: EngineRoots, absPath: string): string;
export function rel(input: string | EngineRoots, absPath: string): string {
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  const bases = [roots.projectRoot, roots.pluginRoot, roots.packsDir, roots.skillsDir];
  const a = resolve(absPath);
  let best: string | null = null;
  for (const base of bases) {
    const b = resolve(base);
    if (a.startsWith(b + sep)) {
      const candidate = a.slice(b.length + 1).split(sep).join("/");
      if (!best || candidate.length < best.length) best = candidate;
    }
  }
  // Prefer packs/... and skills/... logical forms when they apply.
  if (best) {
    const inPacks = resolve(absPath).startsWith(resolve(roots.packsDir) + sep);
    if (inPacks) return `packs/${best.startsWith("packs/") ? best.slice("packs/".length) : best}`;
    const inSkills = resolve(absPath).startsWith(resolve(roots.skillsDir) + sep);
    if (inSkills) return `skills/${best.startsWith("skills/") ? best.slice("skills/".length) : best}`;
    return best;
  }
  return a.split(sep).join("/");
}

/** Resolve a logical path under the appropriate root, refusing escape from it. */
export function safeRepoPath(repoRoot: string, relPath: string): string;
export function safeRepoPath(roots: EngineRoots, relPath: string): string;
export function safeRepoPath(input: string | EngineRoots, relPath: string): string {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) throw new Error(`unsafe path: ${relPath}`);
  if (relPath.split(/[\\/]/).includes("..")) throw new Error(`path escapes its root: ${relPath}`);
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  // Logical paths (skills/..., packs/<pack>/...) resolve through their own roots.
  return resolveLogicalPath(roots, relPath);
}

/** Resolve a repo-relative path, refusing escape from repoRoot. */
export function safePathUnder(root: string, relPath: string): string {
  if (!relPath || relPath.startsWith("/") || relPath.includes("\0")) throw new Error(`unsafe path: ${relPath}`);
  const rootAbs = resolve(root);
  const abs = resolve(rootAbs, relPath);
  if (abs !== rootAbs && !abs.startsWith(rootAbs + sep)) throw new Error(`path escapes root: ${relPath}`);
  if (relPath.split(/[\\/]/).includes("..")) throw new Error(`path escapes root: ${relPath}`);
  return abs;
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "x";
}

/** Recursive directory walk returning absolute file paths; skips node_modules, .git, .env. */
export function walk(dir: string, predicate: (p: string) => boolean, acc: string[] = []): string[] {
  if (!existsSync(dir)) return acc;
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return acc; }
  for (const name of entries.sort()) {
    if (name === "node_modules" || name === ".git" || name === ".env" || name.startsWith(".env.")) continue;
    const p = join(dir, name);
    let st; try { st = statSync(p); } catch { continue; }
    if (st.isDirectory()) walk(p, predicate, acc);
    else if (predicate(p)) acc.push(p);
  }
  return acc;
}

export function listPacks(repoRoot: string): string[];
export function listPacks(roots: EngineRoots): string[];
export function listPacks(input: string | EngineRoots): string[] {
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  return listPackNames(roots);
}

/** Choose the active pack: explicit flag, then a hint, then any pack with golden cases, then first pack. */
export function inferPack(repoRoot: string, requested?: string | null, hint?: string | null, goldenFile?: string): string;
export function inferPack(roots: EngineRoots, requested?: string | null, hint?: string | null, goldenFile?: string): string;
export function inferPack(input: string | EngineRoots, requested?: string | null, hint?: string | null, goldenFile = "cases.yaml"): string {
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  if (requested) return requested;
  if (hint && existsSync(packDirOf(roots, hint))) return hint;
  const packs = listPackNames(roots);
  const withGolden = packs.filter((p) => existsSync(join(packDirOf(roots, p), "golden", goldenFile)));
  if (withGolden.length) return withGolden[0];
  if (hint) return hint;
  if (packs.length) return packs[0];
  throw new Error("no packs/ directory with a channel pack; pass --pack <name>");
}

export interface Args { positionals: string[]; flags: Record<string, string | boolean> }
export function parseArgs(argv: string[]): Args {
  const positionals: string[] = []; const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) { flags[key] = next; i++; } else flags[key] = true;
    } else positionals.push(a);
  }
  return { positionals, flags };
}

export function flagString(flags: Record<string, string | boolean>, key: string): string | null {
  const v = flags[key]; return typeof v === "string" ? v : null;
}

/** Build roots from CLI flags, defaulting project to cwd and plugin to this engine's root. */
export function rootsFromFlags(flags: Record<string, string | boolean>, opts: { pipelineDir?: string } = {}): EngineRoots {
  return coerceRoots(undefined, {
    projectRoot: flagString(flags, "project-root") ?? undefined,
    pluginRoot: flagString(flags, "plugin-root") ?? undefined,
    contentRoot: flagString(flags, "content-root") ?? undefined,
    skillsDir: flagString(flags, "skills-dir") ?? undefined,
    packsDir: flagString(flags, "packs-dir") ?? undefined,
    agentsConfigPath: flagString(flags, "agents-config") ?? undefined,
    pipelineDir: opts.pipelineDir,
    cwd: process.cwd(),
  });
}
