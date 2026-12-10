// Path resolution for the engine.
//
// Two roots are involved when reel-it is installed separately from a user project:
//   - pluginRoot:  the reel-it installation (this engine, skills/, packs/example, tools/)
//   - projectRoot: the user's project (their packs/, content/, config/)
// When running inside a reel-it checkout they are usually the same directory.
//
// Skills are always read from the plugin's skills/ directory. Packs are read from
// <projectRoot>/packs/<pack> first, falling back to <pluginRoot>/packs/<pack>
// (which is how the bundled packs/example is found). The content root (where reel
// state lives) is configurable independently of both.
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export interface EngineRoots {
  pluginRoot: string;
  projectRoot: string;
  contentRoot: string;
  skillsDir: string;
  packsDir: string;
  pipelineDir: string;
  agentsConfigPath?: string;
}

export interface ResolveRootsOpts {
  pluginRoot?: string;
  projectRoot?: string;
  contentRoot?: string;
  skillsDir?: string;
  packsDir?: string;
  pipelineDir?: string;
  agentsConfigPath?: string;
  cwd?: string;
}

/** reel-it root derived from this file's location: engine/pipeline/paths.ts -> repo root. */
export function defaultPluginRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function isDir(p: string): boolean {
  try { return existsSync(p); } catch { return false; }
}

/**
 * Project-level stage-graph override directory: <project>/config/reel-it/
 * when it contains stages.yaml. A project can ship its own stage graph and
 * tool commands there without copying the whole plugin pipeline directory.
 */
export function projectPipelineDir(projectRoot: string): string | null {
  const dir = join(projectRoot, "config", "reel-it");
  return isDir(dir) && existsSync(join(dir, "stages.yaml")) ? dir : null;
}

export function resolveRoots(opts: ResolveRootsOpts = {}): EngineRoots {
  const cwd = opts.cwd ?? process.cwd();
  const projectRoot = resolve(opts.projectRoot ?? cwd);
  // Default plugin root: the installation this engine belongs to. For convenience in
  // single-root test/dev setups, a project root that contains skills/ is treated as
  // its own plugin root when no explicit plugin root was given.
  const pluginRoot = resolve(
    opts.pluginRoot ?? (isDir(join(projectRoot, "skills")) ? projectRoot : defaultPluginRoot()),
  );
  const contentRoot = resolve(opts.contentRoot ?? join(projectRoot, "content"));
  const skillsDir = resolve(opts.skillsDir ?? join(pluginRoot, "skills"));
  const packsDir = resolve(opts.packsDir ?? join(projectRoot, "packs"));
  // Stage graph precedence: explicit pipelineDir > project config/reel-it/stages.yaml
  // > bundled plugin stages.yaml.
  const pipelineDir = resolve(
    opts.pipelineDir ?? projectPipelineDir(projectRoot) ?? join(pluginRoot, "engine", "pipeline"),
  );
  return { pluginRoot, projectRoot, contentRoot, skillsDir, packsDir, pipelineDir, agentsConfigPath: opts.agentsConfigPath };
}

/**
 * Resolve a configured directory value (engine config `dirs`, config
 * `pipelineDir`, stage-graph vars): ~/ expands, {projectRoot}/{pluginRoot}
 * style placeholders are filled from `vars`, absolute paths pass through,
 * anything else resolves against the project root.
 */
export function resolveConfiguredDir(value: string, projectRoot: string, vars: Record<string, string> = {}): string {
  let v = value.trim();
  if (v.startsWith("~/")) v = join(process.env.HOME ?? "", v.slice(2));
  else if (v === "~") v = process.env.HOME ?? v;
  v = v.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? _m);
  return resolve(v.startsWith("/") ? v : join(projectRoot, v));
}

/** Drop undefined values so merging cannot clobber a resolved path with undefined. */
function definedOnly<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined) out[k] = v;
  return out as Partial<T>;
}

/** Normalise a loosely-typed roots argument (string dir, legacy repoRoot, or EngineRoots). */
export function coerceRoots(input: string | Partial<EngineRoots> | ResolveRootsOpts | undefined, extra?: ResolveRootsOpts): EngineRoots {
  const cleanExtra = extra ? definedOnly(extra) : undefined;
  if (input && typeof input === "object" && "skillsDir" in input && "contentRoot" in input && "pipelineDir" in input) {
    return resolveRoots({ ...(input as EngineRoots), ...cleanExtra });
  }
  if (typeof input === "string") {
    return resolveRoots({ projectRoot: input, pluginRoot: input, ...cleanExtra });
  }
  const o = (input ?? {}) as ResolveRootsOpts & { repoRoot?: string };
  return resolveRoots({
    pluginRoot: o.pluginRoot ?? o.repoRoot,
    projectRoot: o.projectRoot ?? o.repoRoot,
    ...cleanExtra,
  });
}

/**
 * Directory for a pack: <project>/packs/<pack> first, then the plugin's packs/<pack>
 * (the bundled packs/example lives there). Returns the project path when neither exists,
 * except for the bundled "example" pack, which falls back to the plugin copy.
 */
export function packDirOf(roots: EngineRoots, pack: string): string {
  const projectPack = join(roots.packsDir, pack);
  if (isDir(projectPack)) return projectPack;
  const pluginPack = join(roots.pluginRoot, "packs", pack);
  if (isDir(pluginPack)) return pluginPack;
  return pack === "example" ? pluginPack : projectPack;
}

export function packExists(roots: EngineRoots, pack: string): boolean {
  return isDir(join(roots.packsDir, pack)) || isDir(join(roots.pluginRoot, "packs", pack));
}

/** Pack names visible from the project and the plugin (union, sorted). */
export function listPackNames(roots: EngineRoots): string[] {
  const names = new Set<string>();
  for (const base of [roots.packsDir, join(roots.pluginRoot, "packs")]) {
    try {
      for (const n of listDirNames(base)) names.add(n);
    } catch { /* missing dir is fine */ }
  }
  return [...names].sort();
}

function listDirNames(dir: string): string[] {
  if (!isDir(dir)) return [];
  const { readdirSync, statSync } = requireFs();
  return readdirSync(dir).filter((n: string) => {
    try { return statSync(join(dir, n)).isDirectory(); } catch { return false; }
  });
}

// Avoid a top-level node:fs readdir import cycle concern by importing lazily through
// a tiny indirection; statSync/readdirSync are only used for pack listing.
import { readdirSync, statSync } from "node:fs";
function requireFs(): { readdirSync: typeof readdirSync; statSync: typeof statSync } {
  return { readdirSync, statSync };
}

/**
 * Agents model config lookup, first hit wins:
 *   explicit path > <project>/config/agents.yaml > <project>/config/agents.example.yaml
 *   > <plugin>/config/agents.yaml > <plugin>/config/agents.example.yaml
 *   > <plugin>/engine/agents.example.yaml (bundled fallback with concrete example models)
 */
export function resolveAgentsConfigPath(roots: EngineRoots): string {
  if (roots.agentsConfigPath) {
    const p = roots.agentsConfigPath;
    return resolve(p.startsWith("/") || p.startsWith("~") ? p.replace(/^~/, process.env.HOME ?? "") : join(roots.projectRoot, p));
  }
  const candidates = [
    join(roots.projectRoot, "config", "agents.yaml"),
    join(roots.projectRoot, "config", "agents.example.yaml"),
    join(roots.pluginRoot, "config", "agents.yaml"),
    join(roots.pluginRoot, "config", "agents.example.yaml"),
    join(roots.pluginRoot, "engine", "agents.example.yaml"),
  ];
  for (const c of candidates) if (existsSync(c)) return c;
  return candidates[0];
}

function safeJoin(root: string, relPath: string): string {
  const clean = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const abs = resolve(root, clean);
  if (abs !== resolve(root) && !abs.startsWith(resolve(root) + sep)) {
    throw new Error(`path escapes its root: ${relPath}`);
  }
  return abs;
}

function isInside(abs: string, base: string): boolean {
  const b = resolve(base);
  const a = resolve(abs);
  return a === b || a.startsWith(b + sep);
}

export interface StagePathOpts {
  /** "output" paths may live in the reel dir, content root, or project root. */
  kind: "input" | "output";
  /** Exact concept file path, allowed as an input even outside the roots. */
  conceptPath?: string | null;
  /** Extra allowed base directories (e.g. a configured named dir). */
  extraAllowed?: string[];
}

/**
 * Resolve a stage input/output path (placeholders already filled) and reject
 * escapes. Relative paths resolve against the reel dir by default, so
 * "../.." hops that still land inside the project are fine (e.g. a render
 * written to <project>/renders/<id>.mp4), and {projectRoot}-filled absolute
 * paths are accepted. Anything that escapes the reel/project/content roots
 * (and, for inputs, the plugin root and the concept file) throws.
 */
export function resolveWithinRoots(
  roots: EngineRoots,
  reelDir: string,
  candidate: string,
  opts: StagePathOpts,
): string {
  const clean = candidate.replace(/\\/g, "/");
  const isAbs = clean.startsWith("/");
  const abs = resolve(isAbs ? clean : join(reelDir, clean));
  const bases: string[] = [reelDir, roots.contentRoot, roots.projectRoot];
  if (opts.kind === "input") {
    bases.push(roots.pluginRoot);
    if (opts.conceptPath) bases.push(opts.conceptPath);
  }
  for (const extra of opts.extraAllowed ?? []) bases.push(extra);
  if (bases.some((b) => isInside(abs, b)) || (opts.conceptPath && abs === resolve(opts.conceptPath))) return abs;
  throw new Error(
    `${opts.kind} path escapes the reel/project dirs: ${candidate} (resolved ${abs}; ` +
    `allowed roots: ${[...new Set(bases.map((b) => resolve(b)))].join(", ")})`,
  );
}

/**
 * Resolve a logical (repo-style) path used in proposals, golden cases and prompts
 * to a real filesystem path:
 *   skills/<agent>/...            -> <skillsDir>/<agent>/...
 *   packs/<pack>/<rest>           -> <packDir>/<rest>
 *   core/agents/<agent>/lessons.md -> skills/<agent>/references/lessons.md (legacy layout)
 *   config/...                    -> project config (plugin fallback)
 *   engine/...                    -> plugin engine
 *   anything else                 -> projectRoot (plugin fallback if it exists there)
 */
export function resolveLogicalPath(roots: EngineRoots, logical: string): string {
  const norm = logical.replace(/\\/g, "/").replace(/^\.\//, "");
  if (norm.startsWith("skills/")) return safeJoin(roots.skillsDir, norm.slice("skills/".length));
  if (norm.startsWith("packs/")) {
    const rest = norm.slice("packs/".length);
    const slash = rest.indexOf("/");
    const pack = slash >= 0 ? rest.slice(0, slash) : rest;
    const tail = slash >= 0 ? rest.slice(slash + 1) : "";
    return safeJoin(packDirOf(roots, pack), tail);
  }
  const legacy = norm.match(/^core\/agents\/([^/]+)\/(.+)$/);
  if (legacy) {
    const [, agent, file] = legacy;
    if (file === "SKILL.md") return safeJoin(roots.skillsDir, `${agent}/SKILL.md`);
    return safeJoin(roots.skillsDir, `${agent}/references/${file}`);
  }
  if (norm.startsWith("config/")) {
    const inProject = safeJoin(roots.projectRoot, norm);
    return existsSync(inProject) ? inProject : safeJoin(roots.pluginRoot, norm);
  }
  if (norm.startsWith("engine/")) return safeJoin(roots.pluginRoot, norm);
  const inProject = safeJoin(roots.projectRoot, norm);
  if (existsSync(inProject)) return inProject;
  const inPlugin = safeJoin(roots.pluginRoot, norm);
  return existsSync(inPlugin) ? inPlugin : inProject;
}

/** Best-effort inverse of resolveLogicalPath: express an absolute path in logical form. */
export function logicalPathFor(roots: EngineRoots, absPath: string): string {
  const toPosix = (p: string) => p.split(sep).join("/");
  const relTo = (base: string): string | null => {
    const b = resolve(base); const a = resolve(absPath);
    return a.startsWith(b + sep) ? toPosix(a.slice(b.length + 1)) : null;
  };
  const skillRel = relTo(roots.skillsDir);
  if (skillRel) return `skills/${skillRel}`;
  const packRel = relTo(roots.packsDir);
  if (packRel) return `packs/${packRel}`;
  const pluginPackRel = relTo(join(roots.pluginRoot, "packs"));
  if (pluginPackRel) return `packs/${pluginPackRel}`;
  const projectRel = relTo(roots.projectRoot);
  if (projectRel && !projectRel.startsWith("..")) return projectRel;
  const pluginRel = relTo(roots.pluginRoot);
  if (pluginRel && !pluginRel.startsWith("..")) return pluginRel;
  return toPosix(resolve(absPath));
}
