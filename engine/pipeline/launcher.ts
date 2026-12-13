// Launchers: one interface, four adapters selected by config (see runtime.ts).
//
//   manual  (default) prints the exact stage prompt + files for the user's own
//           agent and stops; the agent does the work, then the next pipeline
//           run picks the finished outputs up.
//   command runs a user-configured agent CLI from an argv template
//           ({prompt_file} {model} {title} ...), executed via execFile argv
//           arrays — never a shell string — so prompt text cannot execute code.
//   paseo   optional adapter in adapters/paseo.ts (needs a locally installed
//           binary; reel-it makes no other assumption about it).
//   fake    canned outputs for tests and dry runs. No external process at all.
//
// The runner writes every prompt to prompts/<stage>-<agent>-r<round>.md next to
// the reel before launching, so every adapter works from the same auditable file.
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";
import { promisify } from "node:util";
import { parseCliUsage } from "./usage.ts";

const execFileP = promisify(execFile);

export interface LaunchRequest {
  stageId: string; agent: string; round: number;
  model: string; name: string; promptText: string; promptPath: string;
  reelDir: string; cwd: string; outputs: string[];
  /** Authoritative launcher provider string (router paseoProvider) when reported. */
  provider?: string;
  /** Alias of provider, kept for templates/adapters that use the router field name. */
  paseoProvider?: string;
  /** Router-reported thinking/variant option id for this model, when any. */
  variant?: string;
}
export interface LaunchResult {
  agentId: string;
  model: string;
  tokens: { input: number | null; output: number | null; total: number | null };
  /**
   * Cost in USD the launcher itself reported for the session. Null/absent when
   * it reported none; the ledger then estimates from tokens and the price table.
   */
  costUsd?: number | null;
}

/** Re-exported for adapters that only need the name-based token finder. */
export { findTokens } from "./usage.ts";
export interface Launcher {
  readonly kind: string;
  readonly isFake?: boolean;
  launch(req: LaunchRequest): Promise<LaunchResult>;
}

export class RateLimitError extends Error {
  model: string;
  constructor(model: string, message: string) { super(message); this.name = "RateLimitError"; this.model = model; }
}

/**
 * A tool asked to be retried later: POSIX EX_TEMPFAIL (exit code 75) means
 * "temporarily unavailable, not a failure" (for example a voice provider's
 * daily window is spent). The stage is held, not failed, and a later run
 * resumes it without losing passed work.
 */
export const EX_TEMPFAIL = 75;

export class TempFailError extends Error {
  stageId: string;
  constructor(stageId: string, message: string) {
    super(message);
    this.name = "TempFailError";
    this.stageId = stageId;
  }
}

/** Thrown by the manual launcher after preparing a prompt for the user's agent. */
export class ManualLaunchError extends Error {
  promptPath: string;
  request: LaunchRequest;
  constructor(promptPath: string, request: LaunchRequest, message?: string) {
    super(message ?? `manual prompt prepared: ${promptPath}`);
    this.name = "ManualLaunchError";
    this.promptPath = promptPath;
    this.request = request;
  }
}

/**
 * Provider-side failures that say nothing about a model's work: the model
 * could not run (or stopped mid-run), so the stage must continue on the next
 * candidate in the same round instead of being graded on missing outputs.
 * Detected from launcher/agent error text, which providers phrase many ways.
 */
export const PROVIDER_ERROR_RE = /rate.?limit(?:ed|ing)?|too many requests|\b429\b|free usage limit|usage limit|quota.*(?:exhaust|exceed|spent|reached|limit)|max_wait_ms|queue.*(?:limit|timed?\s*out)|model unavailable|temporarily overloaded|service (?:temporarily )?(?:unavailable|overloaded)|trains on request data|every provider serving this model/i;

/** Backwards-compatible name: rate limiting is one provider error among several. */
export const RATE_LIMIT_RE = PROVIDER_ERROR_RE;

export function isProviderError(text: string | null | undefined): boolean {
  return !!text && PROVIDER_ERROR_RE.test(text);
}

/**
 * How long a provider-failed model should be marked down with the router:
 * at least 60 minutes, longer when the provider named a reset/retry time
 * (an ISO instant, a wall-clock reset, or a relative retry-after duration).
 */
export function providerDownMinutes(message: string, now: Date = new Date()): number {
  const floor = 60;
  const until = (targetMs: number): number => Math.max(floor, Math.ceil((targetMs - now.getTime()) / 60_000));
  const iso = message.match(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/);
  if (iso) {
    const ms = Date.parse(iso[0].replace(" ", "T"));
    if (Number.isFinite(ms)) return until(ms);
  }
  const wall = message.match(/(?:resets?\s+at|reset\s+at|retry\s+after|available\s+at)\s+(\d{1,2}):(\d{2})/i);
  if (wall) {
    const target = new Date(now);
    target.setHours(Number(wall[1]), Number(wall[2]), 0, 0);
    if (target.getTime() <= now.getTime()) target.setDate(target.getDate() + 1);
    return until(target.getTime());
  }
  const rel = message.match(/(?:retry(?:\s|-)?after|resets?\s+in|available\s+in)\s*:?\s*(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|s|m|h|d)\b/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const factor = unit.startsWith("s") ? 1 / 60 : unit === "m" || unit.startsWith("min") ? 1 : unit === "d" || unit.startsWith("day") ? 24 * 60 : 60;
    return Math.max(floor, Math.ceil(n * factor));
  }
  return floor;
}

function run(bin: string, args: string[], cwd: string, timeoutMs?: number): Promise<{ stdout: string; stderr: string }> {
  return execFileP(bin, args, { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
}

function ensurePromptFile(req: LaunchRequest): string {
  if (req.promptPath && req.promptText) {
    mkdirSync(dirname(req.promptPath), { recursive: true });
    writeFileSync(req.promptPath, req.promptText);
  }
  return req.promptPath;
}

function errorText(e: unknown): string {
  const x = e as { stdout?: string; stderr?: string; message?: string };
  return `${x?.stdout ?? ""}${x?.stderr ?? ""}${e instanceof Error ? e.message : String(e)}`;
}

// ---------------------------------------------------------------------------
// manual: print the exact prompt + files, then stop (ManualLaunchError).
// ---------------------------------------------------------------------------

export type PrintFn = (text: string) => void;

export class ManualLauncher implements Launcher {
  readonly kind = "manual";
  private printFn: PrintFn;
  constructor(printFn: PrintFn = (t) => console.log(t)) { this.printFn = printFn; }

  /** The printable block for one prepared prompt (also used by tests). */
  describe(req: LaunchRequest): string {
    const lines = [
      `Manual launcher: stage ${req.stageId} agent ${req.agent} round ${req.round} model ${req.model}`,
      `Prompt file: ${req.promptPath}`,
      `Run this prompt with your own agent (for example, hand it the prompt file or paste its contents into your coding agent session), making sure it writes these outputs:`,
      ...(req.outputs.length ? req.outputs.map((o) => `- ${o}`) : ["- (none recorded)"]),
      `Then re-run the pipeline (next/run); it will pick up the finished outputs and prepare the following stage.`,
      `--- prompt ---`,
      req.promptText,
    ];
    return lines.join("\n");
  }

  /** Write the prompt file (if needed) and print it. Does not throw. */
  prepare(req: LaunchRequest): string {
    const promptPath = ensurePromptFile(req);
    this.printFn(this.describe({ ...req, promptPath }));
    return promptPath;
  }

  async launch(req: LaunchRequest): Promise<LaunchResult> {
    const promptPath = this.prepare(req);
    throw new ManualLaunchError(promptPath, req);
  }
}

// ---------------------------------------------------------------------------
// command: user-configured agent CLI, argv template, execFile only.
// ---------------------------------------------------------------------------

export function substituteTemplateVars(tokens: string[], vars: Record<string, string>): string[] {
  return tokens.map((token) => token.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? `{${k}}`));
}

export class CommandLauncher implements Launcher {
  readonly kind = "command";
  command: string[];
  timeoutMs?: number;
  constructor(command: string[], opts: { timeoutMs?: number } = {}) {
    this.command = command;
    this.timeoutMs = opts.timeoutMs;
  }

  async launch(req: LaunchRequest): Promise<LaunchResult> {
    if (!this.command.length) {
      throw new Error("command launcher: no command configured (set \"command\" argv template in reel-it.config.json, or REEL_IT_COMMAND_JSON)");
    }
    ensurePromptFile(req);
    const provider = req.provider ?? req.paseoProvider ?? "";
    const vars: Record<string, string> = {
      prompt_file: req.promptPath, promptFile: req.promptPath, promptPath: req.promptPath,
      prompt: req.promptText,
      model: req.model,
      provider, paseoProvider: provider, variant: req.variant ?? "",
      title: req.name, name: req.name,
      stage: req.stageId, stageId: req.stageId,
      agent: req.agent, round: String(req.round),
      cwd: req.cwd, reel_dir: req.reelDir, reelDir: req.reelDir,
    };
    const argv = substituteTemplateVars(this.command, vars);
    const [bin, ...args] = argv;
    let stdout = "";
    try {
      const r = await run(bin, args, req.cwd, this.timeoutMs ?? 30 * 60_000);
      stdout = r.stdout;
    } catch (e) {
      const msg = errorText(e);
      if (RATE_LIMIT_RE.test(msg)) throw new RateLimitError(req.model, msg);
      throw new Error(`command launcher failed for ${req.stageId} (${bin}): ${msg.slice(0, 600)}`);
    }
    let agentId = "";
    try {
      const j = JSON.parse(stdout) as { id?: string; agentId?: string; agent_id?: string };
      agentId = j.id ?? j.agentId ?? j.agent_id ?? "";
    } catch { /* plain-text output is fine */ }
    if (!agentId) agentId = `command-${req.stageId}-r${req.round}`;
    // Agent CLIs that print JSON or a JSONL event stream (for example a
    // `step_finish` event per model step) report tokens and sometimes a cost;
    // parse both and leave anything unreported null.
    const usage = parseCliUsage(stdout);
    return { agentId, model: req.model, tokens: usage.tokens, costUsd: usage.costUsd };
  }
}

// ---------------------------------------------------------------------------
// fake: canned outputs for tests. No external process, no network, no shell.
// ---------------------------------------------------------------------------

export interface FakeOutcome {
  verdict?: string; scores?: Record<string, number>;
  defects?: unknown[]; lineFixes?: unknown[]; needsAsset?: boolean;
  /** Override the script.json meta the fake scene director writes. */
  scriptMeta?: Record<string, unknown>;
  /** Canned story prose (S4a); defaults to a short two-hander example. */
  story?: string;
  /** Scout output document; defaults to a two-candidate fixture. */
  scout?: unknown;
  /**
   * Simulate a provider dying mid-stage: write only the first expected
   * output (the partial work), then throw this provider error instead of
   * returning. The runner must relaunch the same round on the next model.
   */
  providerError?: string;
}

const FAKE_SCOUT_OUTPUT = {
  candidates: [
    {
      id: "fake-scout-idea",
      title: "Why the obvious method works",
      hook: "The visible step is not the one doing the work.",
      brief: "A short test shows which step actually causes the result.",
      category: "test-category",
      why_now: "A recent public explanation made this question timely.",
      score: {
        novelty: 8, usefulness: 8, surprising_why: 8, timeliness: 7,
        source_quality: 8, fit: 8, feasibility: 8,
      },
      sources: [
        { name: "Reference one", url: "https://one.example.org/a", tier: "tier-1" },
        { name: "Reference two", url: "https://two.example.org/b", tier: "tier-2" },
      ],
    },
  ],
};

export type FakeScenario = (ctx: { stageId: string; agent: string; round: number; reelDir: string; model: string }) => FakeOutcome | void;

const FAKE_STORY = `# story (fake)

## What the viewer learns

1. **NEW** — the one mechanism this reel turns on, with its why.

## Intended understanding

**Logline:** one situation, one wrong belief, one test, one turn, one clean close.

- **Who:** the asker (wrong believer) and the expert.
- **Wants:** to be right about the wrong belief.
- **Problem:** the visible evidence already contradicts it.
- **Turn:** the mechanism the wrong believer did not expect.
- **Ending:** the routine that follows from the turn, then the single ask.

## Story (spoken lines)

asker: Look at this — I did the usual thing and it still went wrong.
expert: The usual thing is not the mechanism. Watch what actually happens.
asker: So my whole method was backwards?
expert: Not backwards. Just one step short, and here is the step.
asker: Then what do I do tomorrow?
expert: Send this to the person at home who still does it the old way.

## Translation

asker: Look at this — I did the usual thing and it still went wrong.
expert: The usual thing is not the mechanism. Watch what actually happens.
asker: So my whole method was backwards?
expert: Not backwards. Just one step short, and here is the step.
asker: Then what do I do tomorrow?
expert: Send this to the person at home who still does it the old way.

## On-screen objects

| # | Line (short) | Place | Must be visible | Asset |
|---|---|---|---|---|
| 1 | the usual thing went wrong | kitchen counter | the object, mid-action | present |

## Beat timing

| t (s) | Beat | Lines | Place | Visual change |
|---|---|---|---|---|
| 0.0-4.0 | situation | 1-2 | kitchen counter | push-in |

## Joke ledger

| # | Setup (line) | Punch (line) | One-sentence explanation |
|---|---|---|---|
| — | — | — | no joke in the fake story |

## Sources

- fake source (tests only)
`;

export class FakeLauncher implements Launcher {
  readonly kind = "fake";
  readonly isFake = true;
  scenario?: FakeScenario;
  constructor(scenario?: FakeScenario) { this.scenario = scenario; }

  async launch(req: LaunchRequest): Promise<LaunchResult> {
    const outcome: FakeOutcome = this.scenario?.({ stageId: req.stageId, agent: req.agent, round: req.round, reelDir: req.reelDir, model: req.model }) ?? {};
    const verdict = outcome.verdict ?? "PASS";
    for (const out of req.outputs) {
      mkdirSync(dirname(out), { recursive: true });
      const base = basename(out);
      let content: string;
      if (base === "story.md") content = outcome.story ?? FAKE_STORY;
      else if (base === "scout-output.json") content = JSON.stringify(outcome.scout ?? FAKE_SCOUT_OUTPUT);
      else if (base === "script.md") content = "# reel script\n## What the viewer learns\n1. fact\n## Story (spoken lines)\nasker: hello\n## Translation\nasker: hello\n";
      else if (base === "comprehension.md") content = "# comprehension (fake)\nretelling ok\n";
      else if (base === "script.json") {
        content = JSON.stringify({
          meta: outcome.scriptMeta ?? { format: "serial-narrated", pace_profile: "reel-natural" },
          scenes: [{ id: "s1", text: "hello" }],
          ...(outcome.needsAsset ? { needs_asset: [{ id: "fake-prop" }] } : {}),
        });
      }
      else if (base === "voice-plan.json") content = JSON.stringify({ requests: 1 });
      else if (base === "timing.json") content = JSON.stringify({ version: 2, audio: "dialogue.wav", totalSec: 1, scenes: {} });
      else if (base === "reel-review.json") content = JSON.stringify(this.review(req, "S12", verdict, outcome));
      else if (base.endsWith(".json")) content = JSON.stringify(this.review(req, req.stageId, verdict, outcome));
      else content = "fake\n";
      writeFileSync(out, content);
      if (outcome.providerError) break; // partial work only, then the provider error below
    }
    if (outcome.providerError) throw new RateLimitError(req.model, outcome.providerError);
    return { agentId: `fake-${req.stageId}-r${req.round}`, model: req.model, tokens: { input: null, output: null, total: null } };
  }

  private review(req: LaunchRequest, stage: string, verdict: string, o: FakeOutcome) {
    return {
      stage, artifact: req.outputs[0] ?? "", reviewer_model: req.model, round: req.round,
      scores: o.scores ?? { understanding: 8, interest: 8, usefulness: 8 },
      verdict, line_fixes: o.lineFixes ?? [], defects: o.defects ?? [],
      tokens: { input: null, output: null, total: null }, cost: null,
      created_at: new Date().toISOString().slice(0, 10), summary: "fake review",
    };
  }
}
