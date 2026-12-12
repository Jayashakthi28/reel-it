// Engine configuration: launcher choice, optional external router CLI, daily voice quota.
//
// Resolution order for the config file:
//   --config <path> / REEL_IT_CONFIG
//   > <projectRoot>/reel-it.config.json
//   > <pluginRoot>/engine/config.json
//   > <pluginRoot>/engine/config.example.json (shipped defaults; copy and edit)
// Environment overrides: REEL_IT_LAUNCHER, REEL_IT_ROUTER_CLI, REEL_IT_PASEO_BIN,
// REEL_IT_COMMAND_JSON (JSON array), REEL_IT_COMMAND (argv template string),
// REEL_IT_PIPELINE_DIR, REEL_IT_TTS_DIR, REEL_IT_VIDEO_DIR, REEL_IT_PASEO_WORKSPACE,
// REEL_IT_PASEO_MODE, REEL_IT_SCORECARD, REEL_IT_OPTIONAL_STAGES.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DEFAULT_MAX_PROMPT_CHARS } from "./contracts.ts";
import type { EngineRoots } from "./paths.ts";

export type LauncherKind = "manual" | "command" | "paseo" | "fake";

/**
 * Nightly scout and daily production settings. Channel-specific topic
 * categories, news sources, characters and props stay in the pack; this block
 * only holds the cadence and the budgets.
 */
export interface CadenceConfig {
  /** Pack used when --pack is omitted. Empty means the command must be given --pack. */
  pack: string;
  /** Selected ideas per day (the scout's N). */
  reels_per_day: number;
  /** Reels the daily command runs at once; 1 is sequential. */
  max_parallel: number;
  /** Publish finished reels after a PASS. Off by default: a human approves first. */
  auto_publish: boolean;
  /** Per-platform daily publish caps; 0 means unlimited. */
  publish_caps: { instagram: number; youtube: number };
  /** Early research stage ids that receive the selected idea's sources and why_now. */
  research_stages: string[];
  /** Lowest scout total score (0-10) that may be selected. 0 keeps every scored idea. */
  min_score: number;
}

export interface EngineConfig {
  launcher: LauncherKind;
  /** argv template for the "command" launcher; placeholders are substituted per token. */
  command: string[];
  /** Binary for the optional "paseo" launcher adapter. */
  paseoBin: string;
  /** Optional external model-router CLI (script path). Empty = config-only resolution. */
  routerCli: string;
  /** Daily voice-request budget. 0 means unlimited. */
  ttsDailyLimit: number;
  /** Record every stage attempt in the run ledger and apply the selection policy. */
  scorecard: boolean;
  /**
   * Project-level stage-graph override: a directory containing stages.yaml
   * (or a stages.yaml file itself). Relative paths resolve against the
   * project root. Empty = project config/reel-it/stages.yaml when present,
   * else the bundled plugin stages.yaml. Precedence: --pipeline-dir flag >
   * this setting > project config/reel-it/stages.yaml > plugin default.
   */
  pipelineDir: string;
  /**
   * Named directories for stage command templates, keyed by placeholder name
   * (without braces). Entries override the bundled defaults, so a project can
   * point {ttsDir}/{videoDir} at its own toolchain and add arbitrary names
   * such as {rendersDir}. Values may be absolute, project-relative, or use
   * {projectRoot}/{pluginRoot} placeholders.
   */
  dirs: Record<string, string>;
  /** Workspace id or path passed to the optional paseo adapter (--workspace). Empty = caller workspace. */
  paseoWorkspace: string;
  /** Global mode override for the paseo adapter (--mode). Empty = per-provider default. */
  paseoMode: string;
  /** Per-provider paseo modes, keyed by provider segment (e.g. "opencode" -> "build", "antigravity" -> "full-access"). */
  paseoModes: Record<string, string>;
  /** Exact model-id -> provider-string overrides for the paseo adapter. */
  paseoProviders: Record<string, string>;
  /** What a needs_vision stage does when no vision-capable model is available: "fail" (default) or "manual". */
  visionFallback: string;
  /**
   * Optional stage ids to enable for this project (stages.yaml entries marked
   * `optional: true`). Empty = the bundled graph as written. Example: S2b, the
   * mechanism hunt that feeds the story stage.
   */
  optionalStages: string[];
  /**
   * Character cap for non-binding prompt includes (golden references, pack
   * acceptance files). 0 = each pack's `inline_cap`, else 8000. Binding files
   * (`always_include`, pack lessons) are always inlined in full.
   */
  inlineCap: number;
  /**
   * Loud failure threshold for one composed stage prompt. A binding file that
   * pushes a prompt past this raises an error naming the file; it is never
   * silently clipped. Default 120000.
   */
  maxPromptChars: number;
  /** Nightly scout + daily reel cadence (see docs/daily.md). */
  cadence: CadenceConfig;
}

/** Loose input shape accepted from JSON config files and programmatic callers. */
export interface EngineConfigInput {
  launcher?: string;
  command?: string[] | string;
  paseoBin?: string;
  routerCli?: string;
  ttsDailyLimit?: number;
  scorecard?: boolean;
  pipelineDir?: string;
  /** Alias for pipelineDir (a stages.yaml file or its directory). */
  stagesPath?: string;
  stages?: string;
  dirs?: Record<string, unknown>;
  /** Alias object for dirs; keys tts/video/tools map onto ttsDir/videoDir/toolsDir. */
  paths?: Record<string, unknown>;
  ttsDir?: string;
  videoDir?: string;
  toolsDir?: string;
  paseoWorkspace?: string;
  paseoMode?: string;
  paseoModes?: Record<string, unknown>;
  paseoProviders?: Record<string, unknown>;
  paseo?: Record<string, unknown>;
  visionFallback?: string;
  vision_fallback?: string;
  optionalStages?: string[] | string;
  optional_stages?: string[] | string;
  inlineCap?: number | string;
  inline_cap?: number | string;
  maxPromptChars?: number | string;
  max_prompt_chars?: number | string;
  cadence?: Record<string, unknown>;
  [key: string]: unknown;
}

export function defaultCadenceConfig(): CadenceConfig {
  return {
    pack: "",
    reels_per_day: 1,
    max_parallel: 1,
    auto_publish: false,
    publish_caps: { instagram: 0, youtube: 0 },
    research_stages: ["S1", "S2"],
    min_score: 0,
  };
}

export function defaultEngineConfig(): EngineConfig {
  return {
    launcher: "manual", command: [], paseoBin: "paseo", routerCli: "", ttsDailyLimit: 10,
    scorecard: true, pipelineDir: "", dirs: {}, paseoWorkspace: "", paseoMode: "",
    paseoModes: {}, paseoProviders: {}, visionFallback: "", optionalStages: [],
    inlineCap: 0, maxPromptChars: DEFAULT_MAX_PROMPT_CHARS, cadence: defaultCadenceConfig(),
  };
}

const DIR_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*$/;

/** Normalise a dirs/paths object: validate placeholder names, map short aliases. */
export function normalizeDirs(raw: Record<string, unknown> | undefined, into: Record<string, string>): void {
  if (!raw || typeof raw !== "object") return;
  const aliases: Record<string, string> = { tts: "ttsDir", video: "videoDir", tools: "toolsDir" };
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string" || !v.trim()) continue;
    const name = aliases[k] ?? k;
    if (!DIR_NAME_RE.test(name)) throw new Error(`invalid dirs key "${k}" (placeholder names must match [A-Za-z][A-Za-z0-9_]*)`);
    into[name] = v.trim();
  }
}

function normalizeStringMap(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

/**
 * Split a command template string into argv tokens (shell-word splitting with
 * single/double quotes and backslash escapes). The result is executed with
 * execFile argv arrays — never through a shell — so metacharacters in substituted
 * values (prompts, titles, model names) cannot execute anything.
 */
export function splitCommandTemplate(template: string): string[] {
  const tokens: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let escaped = false;
  let started = false;
  for (const ch of template) {
    if (escaped) { cur += ch; escaped = false; started = true; continue; }
    if (ch === "\\" && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      started = true;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; started = true; continue; }
    if (/\s/.test(ch)) {
      if (started) { tokens.push(cur); cur = ""; started = false; }
      continue;
    }
    cur += ch;
    started = true;
  }
  if (escaped) cur += "\\";
  if (started) tokens.push(cur);
  return tokens;
}

export function normalizeCommand(command: string[] | string | undefined): string[] {
  if (!command) return [];
  if (Array.isArray(command)) return command.map(String);
  return splitCommandTemplate(String(command));
}

function optionalInt(value: unknown, min: number): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < min) return undefined;
  return Math.floor(n);
}

function numAt(obj: Record<string, unknown>, keys: string[], fallback: number, min: number): number {
  for (const key of keys) {
    const raw = obj[key];
    if (raw === undefined || raw === null || raw === "") continue;
    const n = typeof raw === "number" ? raw : Number(raw);
    if (Number.isFinite(n) && n >= min) return Math.floor(n);
  }
  return fallback;
}

function stringListAt(obj: Record<string, unknown>, keys: string[]): string[] | null {
  for (const key of keys) {
    const raw = obj[key];
    if (raw === undefined) continue;
    const list = Array.isArray(raw) ? raw : String(raw).split(/[,\s]+/);
    const out = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
    if (out.length) return out;
  }
  return null;
}

/** Normalise the optional `cadence` config block (snake_case and camelCase both accepted). */
export function normalizeCadenceConfig(raw: unknown = {}, env: NodeJS.ProcessEnv = process.env): CadenceConfig {
  const cfg = defaultCadenceConfig();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return cfg;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pack === "string") cfg.pack = obj.pack.trim();
  cfg.reels_per_day = Math.max(1, numAt(obj, ["reels_per_day", "reelsPerDay"], cfg.reels_per_day, 1));
  cfg.max_parallel = Math.max(1, numAt(obj, ["max_parallel", "maxParallel"], cfg.max_parallel, 1));
  if (typeof obj.auto_publish === "boolean") cfg.auto_publish = obj.auto_publish;
  if (typeof obj.autoPublish === "boolean") cfg.auto_publish = obj.autoPublish;
  cfg.min_score = Math.min(10, Math.max(0, (() => {
    const rawScore = obj.min_score ?? obj.minScore;
    const n = typeof rawScore === "number" ? rawScore : Number(rawScore);
    return Number.isFinite(n) ? n : cfg.min_score;
  })()));
  // Canonical: cadence.publish_caps.{instagram,youtube}. A project may instead
  // put the same limits under cadence.budgets; canonical values win when both
  // are present. TTS stays on the top-level ttsDailyLimit (no second knob).
  const caps = obj.publish_caps ?? obj.publishCaps;
  const capObj = caps && typeof caps === "object" && !Array.isArray(caps)
    ? caps as Record<string, unknown> : null;
  const budgets = obj.budgets && typeof obj.budgets === "object" && !Array.isArray(obj.budgets)
    ? obj.budgets as Record<string, unknown> : null;
  cfg.publish_caps.instagram = optionalInt(capObj?.instagram, 0)
    ?? optionalInt(budgets?.instagram_posts_per_day, 0)
    ?? cfg.publish_caps.instagram;
  cfg.publish_caps.youtube = optionalInt(capObj?.youtube, 0)
    ?? optionalInt(budgets?.youtube_uploads_per_day, 0)
    ?? cfg.publish_caps.youtube;
  cfg.research_stages = stringListAt(obj, ["research_stages", "researchStages"]) ?? cfg.research_stages;
  if (env.REEL_IT_CADENCE_PACK) cfg.pack = env.REEL_IT_CADENCE_PACK.trim();
  if (env.REEL_IT_REELS_PER_DAY) {
    const n = Number(env.REEL_IT_REELS_PER_DAY);
    if (Number.isFinite(n) && n >= 1) cfg.reels_per_day = Math.floor(n);
  }
  if (env.REEL_IT_MAX_PARALLEL) {
    const n = Number(env.REEL_IT_MAX_PARALLEL);
    if (Number.isFinite(n) && n >= 1) cfg.max_parallel = Math.floor(n);
  }
  if (env.REEL_IT_AUTO_PUBLISH) cfg.auto_publish = !/^(0|false|no|off)$/i.test(env.REEL_IT_AUTO_PUBLISH.trim());
  return cfg;
}

export function normalizeEngineConfig(raw: EngineConfigInput = {}, env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const cfg = defaultEngineConfig();
  if (raw.launcher !== undefined) cfg.launcher = String(raw.launcher) as LauncherKind;
  if (raw.command !== undefined) cfg.command = normalizeCommand(raw.command);
  if (typeof raw.paseoBin === "string" && raw.paseoBin) cfg.paseoBin = raw.paseoBin;
  if (typeof raw.routerCli === "string") cfg.routerCli = raw.routerCli;
  if (typeof raw.ttsDailyLimit === "number" && Number.isFinite(raw.ttsDailyLimit)) cfg.ttsDailyLimit = raw.ttsDailyLimit;
  if (typeof raw.scorecard === "boolean") cfg.scorecard = raw.scorecard;
  const pipelineRaw = raw.pipelineDir ?? raw.stagesPath ?? raw.stages;
  if (typeof pipelineRaw === "string" && pipelineRaw.trim()) cfg.pipelineDir = pipelineRaw.trim();
  normalizeDirs(raw.dirs, cfg.dirs);
  normalizeDirs(raw.paths, cfg.dirs);
  if (typeof raw.ttsDir === "string" && raw.ttsDir.trim()) cfg.dirs.ttsDir = raw.ttsDir.trim();
  if (typeof raw.videoDir === "string" && raw.videoDir.trim()) cfg.dirs.videoDir = raw.videoDir.trim();
  if (typeof raw.toolsDir === "string" && raw.toolsDir.trim()) cfg.dirs.toolsDir = raw.toolsDir.trim();
  if (typeof raw.paseoWorkspace === "string") cfg.paseoWorkspace = raw.paseoWorkspace.trim();
  if (typeof raw.paseoMode === "string") cfg.paseoMode = raw.paseoMode.trim();
  cfg.paseoModes = normalizeStringMap(raw.paseoModes);
  cfg.paseoProviders = normalizeStringMap(raw.paseoProviders);
  // Nested "paseo" object {bin, workspace, mode, modes, providers} merges over the flat keys.
  const paseoObj = raw.paseo && typeof raw.paseo === "object" && !Array.isArray(raw.paseo)
    ? (raw.paseo as Record<string, unknown>) : null;
  if (paseoObj) {
    if (typeof paseoObj.bin === "string" && paseoObj.bin) cfg.paseoBin = paseoObj.bin;
    if (typeof paseoObj.workspace === "string") cfg.paseoWorkspace = paseoObj.workspace.trim();
    if (typeof paseoObj.mode === "string") cfg.paseoMode = paseoObj.mode.trim();
    cfg.paseoModes = { ...cfg.paseoModes, ...normalizeStringMap(paseoObj.modes) };
    cfg.paseoProviders = { ...cfg.paseoProviders, ...normalizeStringMap(paseoObj.providers) };
  }
  const visionRaw = raw.visionFallback ?? raw.vision_fallback;
  if (typeof visionRaw === "string" && visionRaw.trim()) cfg.visionFallback = visionRaw.trim();

  const optionalRaw = raw.optionalStages ?? raw.optional_stages;
  if (optionalRaw !== undefined) {
    const list = Array.isArray(optionalRaw) ? optionalRaw : String(optionalRaw).split(/[,\s]+/);
    cfg.optionalStages = [...new Set(list.map((x) => String(x).trim()).filter(Boolean))];
  }

  const inlineCapRaw = raw.inlineCap ?? raw.inline_cap;
  const inlineCapNum = typeof inlineCapRaw === "number" ? inlineCapRaw : Number(inlineCapRaw);
  if (Number.isFinite(inlineCapNum) && inlineCapNum >= 0) cfg.inlineCap = Math.floor(inlineCapNum);
  const maxPromptRaw = raw.maxPromptChars ?? raw.max_prompt_chars;
  const maxPromptNum = typeof maxPromptRaw === "number" ? maxPromptRaw : Number(maxPromptRaw);
  if (Number.isFinite(maxPromptNum) && maxPromptNum > 0) cfg.maxPromptChars = Math.floor(maxPromptNum);

  if (env.REEL_IT_LAUNCHER) cfg.launcher = env.REEL_IT_LAUNCHER as LauncherKind;
  if (env.REEL_IT_ROUTER_CLI) cfg.routerCli = env.REEL_IT_ROUTER_CLI;
  if (env.REEL_IT_PASEO_BIN) cfg.paseoBin = env.REEL_IT_PASEO_BIN;
  if (env.REEL_IT_PIPELINE_DIR) cfg.pipelineDir = env.REEL_IT_PIPELINE_DIR.trim();
  if (env.REEL_IT_TTS_DIR) cfg.dirs.ttsDir = env.REEL_IT_TTS_DIR.trim();
  if (env.REEL_IT_VIDEO_DIR) cfg.dirs.videoDir = env.REEL_IT_VIDEO_DIR.trim();
  if (env.REEL_IT_PASEO_WORKSPACE) cfg.paseoWorkspace = env.REEL_IT_PASEO_WORKSPACE.trim();
  if (env.REEL_IT_PASEO_MODE) cfg.paseoMode = env.REEL_IT_PASEO_MODE.trim();
  if (env.REEL_IT_OPTIONAL_STAGES) {
    cfg.optionalStages = [...new Set(env.REEL_IT_OPTIONAL_STAGES.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean))];
  }
  if (env.REEL_IT_INLINE_CAP) {
    const n = Number(env.REEL_IT_INLINE_CAP);
    if (Number.isFinite(n) && n >= 0) cfg.inlineCap = Math.floor(n);
  }
  if (env.REEL_IT_MAX_PROMPT_CHARS) {
    const n = Number(env.REEL_IT_MAX_PROMPT_CHARS);
    if (Number.isFinite(n) && n > 0) cfg.maxPromptChars = Math.floor(n);
  }
  if (env.REEL_IT_SCORECARD) cfg.scorecard = !/^(0|false|no|off)$/i.test(env.REEL_IT_SCORECARD.trim());
  if (env.REEL_IT_COMMAND_JSON) {
    try { cfg.command = normalizeCommand(JSON.parse(env.REEL_IT_COMMAND_JSON)); } catch { /* keep config value */ }
  } else if (env.REEL_IT_COMMAND) {
    cfg.command = normalizeCommand(env.REEL_IT_COMMAND);
  }
  cfg.cadence = normalizeCadenceConfig(raw.cadence, env);

  if (!["manual", "command", "paseo", "fake"].includes(cfg.launcher)) {
    throw new Error(`unknown launcher "${cfg.launcher}" (expected manual | command | paseo | fake)`);
  }
  return cfg;
}

export function configFileCandidates(roots: EngineRoots, explicit?: string): string[] {
  const out: string[] = [];
  if (explicit) out.push(resolve(explicit.startsWith("~/") ? join(process.env.HOME ?? "", explicit.slice(2)) : explicit));
  if (process.env.REEL_IT_CONFIG) out.push(resolve(process.env.REEL_IT_CONFIG));
  out.push(join(roots.projectRoot, "reel-it.config.json"));
  out.push(join(roots.pluginRoot, "engine", "config.json"));
  out.push(join(roots.pluginRoot, "engine", "config.example.json"));
  return out;
}

export function loadEngineConfig(
  roots: EngineRoots,
  opts: { configPath?: string; env?: NodeJS.ProcessEnv } = {},
): EngineConfig {
  let raw: EngineConfigInput = {};
  for (const candidate of configFileCandidates(roots, opts.configPath)) {
    try {
      if (existsSync(candidate)) { raw = JSON.parse(readFileSync(candidate, "utf8")) as EngineConfigInput; break; }
    } catch { /* unreadable config: fall back to defaults */ }
  }
  return normalizeEngineConfig(raw, opts.env ?? process.env);
}
