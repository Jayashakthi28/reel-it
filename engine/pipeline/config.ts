// Engine configuration: launcher choice, optional external router CLI, daily voice quota.
//
// Resolution order for the config file:
//   --config <path> / REEL_IT_CONFIG
//   > <projectRoot>/reel-it.config.json
//   > <pluginRoot>/engine/config.json
//   > <pluginRoot>/engine/config.example.json (shipped defaults; copy and edit)
// Environment overrides: REEL_IT_LAUNCHER, REEL_IT_ROUTER_CLI, REEL_IT_PASEO_BIN,
// REEL_IT_COMMAND_JSON (JSON array), REEL_IT_COMMAND (argv template string).
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EngineRoots } from "./paths.ts";

export type LauncherKind = "manual" | "command" | "paseo" | "fake";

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
}

/** Loose input shape accepted from JSON config files and programmatic callers. */
export interface EngineConfigInput {
  launcher?: string;
  command?: string[] | string;
  paseoBin?: string;
  routerCli?: string;
  ttsDailyLimit?: number;
  scorecard?: boolean;
  [key: string]: unknown;
}

export function defaultEngineConfig(): EngineConfig {
  return { launcher: "manual", command: [], paseoBin: "paseo", routerCli: "", ttsDailyLimit: 10, scorecard: true };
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

export function normalizeEngineConfig(raw: EngineConfigInput = {}, env: NodeJS.ProcessEnv = process.env): EngineConfig {
  const cfg = defaultEngineConfig();
  if (raw.launcher !== undefined) cfg.launcher = String(raw.launcher) as LauncherKind;
  if (raw.command !== undefined) cfg.command = normalizeCommand(raw.command);
  if (typeof raw.paseoBin === "string" && raw.paseoBin) cfg.paseoBin = raw.paseoBin;
  if (typeof raw.routerCli === "string") cfg.routerCli = raw.routerCli;
  if (typeof raw.ttsDailyLimit === "number" && Number.isFinite(raw.ttsDailyLimit)) cfg.ttsDailyLimit = raw.ttsDailyLimit;
  if (typeof raw.scorecard === "boolean") cfg.scorecard = raw.scorecard;

  if (env.REEL_IT_LAUNCHER) cfg.launcher = env.REEL_IT_LAUNCHER as LauncherKind;
  if (env.REEL_IT_ROUTER_CLI) cfg.routerCli = env.REEL_IT_ROUTER_CLI;
  if (env.REEL_IT_PASEO_BIN) cfg.paseoBin = env.REEL_IT_PASEO_BIN;
  if (env.REEL_IT_SCORECARD) cfg.scorecard = !/^(0|false|no|off)$/i.test(env.REEL_IT_SCORECARD.trim());
  if (env.REEL_IT_COMMAND_JSON) {
    try { cfg.command = normalizeCommand(JSON.parse(env.REEL_IT_COMMAND_JSON)); } catch { /* keep config value */ }
  } else if (env.REEL_IT_COMMAND) {
    cfg.command = normalizeCommand(env.REEL_IT_COMMAND);
  }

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
