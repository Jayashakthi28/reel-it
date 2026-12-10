// Optional launcher adapter for a locally installed `paseo` binary.
//
// This adapter is NOT a dependency of reel-it: nothing in the engine core imports
// it except the factory in ../runtime.ts, and only when the configured launcher
// kind is "paseo". Users who do not have this binary installed simply never
// select it (the default manual launcher needs no external binary at all).
//
// Behaviour preserved from the original runner: `run --no-wait --mode build
// --provider <provider/model> --title <name> --json <prompt>`, then wait, then
// inspect for token counts. The prompt always travels as one argv element via
// execFile — never a shell string.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  RateLimitError, findTokens, RATE_LIMIT_RE,
  type Launcher, type LaunchRequest, type LaunchResult,
} from "../launcher.ts";

const execFileP = promisify(execFile);

/** Provider string expected by this adapter's CLI, derived from a configured model id. */
export function toProviderModel(model: string): string {
  if (model.startsWith("opencode-go/")) return model;
  if (model.startsWith("opencode/")) return `opencode/${model}`;
  return `opencode/opencode/${model}`;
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
  constructor(paseoBin: string = "paseo") { this.paseoBin = paseoBin; }

  async launch(req: LaunchRequest): Promise<LaunchResult> {
    const provider = toProviderModel(req.model);
    const args = ["run", "--no-wait", "--mode", "build", "--provider", provider, "--title", req.name, "--json", req.promptText];
    let out = "";
    try {
      const r = await run(this.paseoBin, args, req.cwd);
      out = r.stdout + r.stderr;
    } catch (e) {
      const msg = errorText(e);
      if (RATE_LIMIT_RE.test(msg)) throw new RateLimitError(req.model, msg);
      throw new Error(`launcher run failed for ${req.stageId}: ${msg.slice(0, 600)}`);
    }
    let agentId = "";
    try { agentId = (JSON.parse(out) as { id?: string }).id ?? ""; } catch { /* fall through */ }
    if (!agentId) agentId = out.match(/[0-9a-f]{8}-[0-9a-f-]{27,}[0-9a-f]/i)?.[0] ?? "";
    if (!agentId) throw new Error(`launcher run: could not parse agent id from output: ${out.slice(0, 400)}`);
    try {
      await run(this.paseoBin, ["wait", agentId], req.cwd);
    } catch (e) {
      const msg = errorText(e);
      if (RATE_LIMIT_RE.test(msg)) throw new RateLimitError(req.model, msg);
      throw new Error(`launcher wait ${agentId} failed: ${msg.slice(0, 600)}`);
    }
    // Token counts only if `inspect --json` exposes them; otherwise null (never invented).
    const tokens = { input: null, output: null, total: null } as LaunchResult["tokens"];
    try {
      const r = await run(this.paseoBin, ["inspect", agentId, "--json"], req.cwd, 30_000);
      findTokens(JSON.parse(r.stdout), tokens);
    } catch { /* leave null */ }
    return { agentId, model: req.model, tokens };
  }
}
