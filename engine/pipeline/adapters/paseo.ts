// Optional launcher adapter for a locally installed `paseo` binary.
//
// This adapter is NOT a dependency of reel-it: nothing in the engine core imports
// it except the factory in ../runtime.ts, and only when the configured launcher
// kind is "paseo". Users who do not have this binary installed simply never
// select it (the default manual launcher needs no external binary at all).
//
// Provider strings: a router pick's `paseoProvider` is authoritative and is
// passed verbatim as --provider (for example "opencode/opencode-go/<model>"
// or "antigravity/<model>"). Without one, the provider string is derived from
// the configured model id: "<provider>/<model>" becomes
// "opencode/<provider>/<model>", a bare model id becomes
// "opencode/opencode/<model>", and an already-qualified
// "opencode/<provider>/<model>" passes through unchanged. The --model value
// is the provider string with its first segment (the harness) stripped, so
// "opencode/opencode-go/x" runs model "opencode-go/x" and "antigravity/y"
// runs model "y". A router `variant` becomes --thinking. Modes are
// per-provider (config paseoModes): the legacy default is "build" for the
// opencode harness and no --mode for other harnesses (their own default).
// Everything travels as execFile argv — never a shell string.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  RateLimitError, RATE_LIMIT_RE,
  type Launcher, type LaunchRequest, type LaunchResult,
} from "../launcher.ts";
import { emptyUsage, findCost, findTokens, parseUsageText } from "../usage.ts";

const execFileP = promisify(execFile);

export interface PaseoLauncherOpts {
  /** Workspace id/path for --workspace. Empty = caller workspace. */
  workspace?: string;
  /** Global --mode override. Empty = per-provider default. */
  mode?: string;
  /** Per-provider modes keyed by harness segment ("opencode", "antigravity", ...). */
  modes?: Record<string, string>;
  /** Exact model-id -> provider-string overrides, consulted before derivation. */
  providers?: Record<string, string>;
}

/** Provider string expected by this adapter's CLI, derived from a configured model id. */
export function toProviderModel(model: string, providerOverride?: string): string {
  if (providerOverride) return providerOverride;
  const parts = model.split("/").filter(Boolean);
  if (parts.length >= 3 && parts[0] === "opencode") return model;
  if (parts.length >= 2) return `opencode/${model}`;
  return `opencode/opencode/${model}`;
}

/** Bare model id for --model: the provider string minus its harness segment. */
export function bareModelId(providerString: string, model?: string): string {
  const slash = providerString.indexOf("/");
  if (slash > 0) return providerString.slice(slash + 1);
  const parts = (model ?? providerString).split("/").filter(Boolean);
  return parts[parts.length - 1] ?? providerString;
}

/** Mode for a provider string: explicit per-provider map, global override, legacy defaults. */
export function modeForProvider(providerString: string, opts: PaseoLauncherOpts = {}): string | undefined {
  const harness = providerString.split("/")[0] ?? "";
  const perProvider = opts.modes?.[harness] ?? opts.modes?.[providerString];
  if (perProvider) return perProvider;
  if (opts.mode) return opts.mode;
  return harness === "opencode" ? "build" : undefined;
}

const UUID_RE = /(?<![0-9a-fA-F-])[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}(?![0-9a-fA-F-])/;

/** First balanced JSON object in `text` (string-aware), tolerating leading/trailing non-JSON lines. */
export function parseFirstJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(text.slice(start, i + 1)) as unknown; } catch { return undefined; }
      }
    }
  }
  return undefined;
}

/** Agent id from CLI output: `agentId` (then `id`) in the first JSON object, else a bare UUID. */
export function extractAgentId(text: string): string {
  const obj = parseFirstJsonObject(text);
  if (obj && typeof obj === "object") {
    const o = obj as { agentId?: unknown; id?: unknown };
    if (typeof o.agentId === "string" && o.agentId) return o.agentId;
    if (typeof o.id === "string" && o.id) return o.id;
  }
  return text.match(UUID_RE)?.[0] ?? "";
}

function run(bin: string, args: string[], cwd: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string }> {
  return execFileP(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
}

function errorText(e: unknown): string {
  const x = e as { stdout?: string; stderr?: string; message?: string };
  return `${x?.stdout ?? ""}${x?.stderr ?? ""}${e instanceof Error ? e.message : String(e)}`;
}

export class PaseoLauncher implements Launcher {
  readonly kind = "paseo";
  paseoBin: string;
  opts: PaseoLauncherOpts;
  constructor(paseoBin: string = "paseo", opts: PaseoLauncherOpts = {}) {
    this.paseoBin = paseoBin;
    this.opts = opts;
  }

  /** argv for `paseo run` (exported for tests; the prompt stays one argv element). */
  buildRunArgs(req: LaunchRequest): string[] {
    const override = req.provider ?? req.paseoProvider ?? this.opts.providers?.[req.model];
    const provider = toProviderModel(req.model, override);
    const args = ["run", "--no-wait", "--provider", provider, "--model", bareModelId(provider, req.model)];
    const mode = modeForProvider(provider, this.opts);
    if (mode) args.push("--mode", mode);
    const variant = req.variant;
    if (variant) args.push("--thinking", variant);
    if (this.opts.workspace) args.push("--workspace", this.opts.workspace);
    if (req.cwd) args.push("--cwd", req.cwd);
    args.push("--title", req.name, "--json", req.promptText);
    return args;
  }

  async launch(req: LaunchRequest): Promise<LaunchResult> {
    const args = this.buildRunArgs(req);
    let out = "";
    try {
      const r = await run(this.paseoBin, args, req.cwd);
      out = r.stdout + r.stderr;
    } catch (e) {
      const msg = errorText(e);
      if (RATE_LIMIT_RE.test(msg)) throw new RateLimitError(req.model, msg);
      throw new Error(`launcher run failed for ${req.stageId}: ${msg.slice(0, 600)}`);
    }
    const agentId = extractAgentId(out);
    if (!agentId) throw new Error(`launcher run: could not parse agent id from output: ${out.slice(0, 400)}`);
    try {
      await run(this.paseoBin, ["wait", agentId], req.cwd);
    } catch (e) {
      const msg = errorText(e);
      if (RATE_LIMIT_RE.test(msg)) throw new RateLimitError(req.model, msg);
      throw new Error(`launcher wait ${agentId} failed: ${msg.slice(0, 600)}`);
    }
    // Usage is best effort: `inspect --json` first, then the human-readable
    // `inspect` output whose `LastUsage:` line names tokens and cost. Anything
    // the binary does not print stays null (never invented).
    let usage = emptyUsage();
    try {
      const r = await run(this.paseoBin, ["inspect", agentId, "--json"], req.cwd, 30_000);
      const parsed = parseFirstJsonObject(r.stdout);
      if (parsed !== undefined) {
        usage.tokens = findTokens(parsed, usage.tokens);
        usage.costUsd = findCost(parsed);
      }
    } catch { /* fall through to the text form */ }
    if (usage.tokens.input === null && usage.tokens.output === null && usage.costUsd === null) {
      try {
        const r = await run(this.paseoBin, ["inspect", agentId], req.cwd, 30_000);
        usage = parseUsageText(`${r.stdout}${r.stderr}`);
      } catch { /* leave unknown */ }
    }
    return { agentId, model: req.model, tokens: usage.tokens, costUsd: usage.costUsd };
  }
}
