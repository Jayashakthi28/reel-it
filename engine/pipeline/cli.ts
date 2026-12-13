// CLI: node --experimental-strip-types engine/pipeline/cli.ts <cmd> [options]
// Commands: new | status | next | run | prepare | retry | ledger
//
// Roots: --project-root (default: cwd) is the user project holding packs/,
// content/ and config/; --plugin-root (default: the reel-it installation this
// engine belongs to) holds skills/, packs/example, tools/ and the renderer
// template. --content-root overrides <project-root>/content.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadEngineConfig, normalizeEngineConfig, type EngineConfig } from "./config.ts";
import { formatLedger } from "./ledger.ts";
import { runScout } from "./scout.ts";
import { runDaily } from "./daily.ts";
import { ConfigOnlyResolver, loadAgentsConfig, NullGrader, RouterGrader, RouterResolver } from "./models.ts";
import { resolveRoots, type EngineRoots } from "./paths.ts";
import { readRecords } from "../scorecard/ledger.ts";
import { loadPriceTable } from "../scorecard/prices.ts";
import {
  buildStageScoreboard, buildSuggestedPrefs, parseSince, renderScoreboardMarkdown,
} from "../scorecard/scoreboard.ts";
import { loadPolicyConfig } from "../scorecard/selection-config.ts";
import { listTryoutStages, runTryouts } from "./tryout.ts";
import { PipelineRunner } from "./runner.ts";
import { createLauncher } from "./runtime.ts";
import { ManualLauncher } from "./launcher.ts";
import { stageLabel } from "./stages.ts";

interface Args { positionals: string[]; flags: Record<string, string | boolean> }
function parseArgs(argv: string[]): Args {
  const positionals: string[] = []; const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) { flags[key] = next; i++; } else flags[key] = true;
    } else positionals.push(a);
  }
  return { positionals, flags };
}
function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

function buildRoots(flags: Record<string, string | boolean>): EngineRoots {
  // No --pipeline-dir: resolveRoots falls back to the project's own
  // config/reel-it/stages.yaml, then the bundled plugin stages.yaml.
  // The engine-config pipelineDir (from reel-it.config.json) is applied by
  // the runner, below the flag in precedence.
  return resolveRoots({
    projectRoot: flagStr(flags, "project-root"),
    pluginRoot: flagStr(flags, "plugin-root"),
    contentRoot: flagStr(flags, "content-root"),
    skillsDir: flagStr(flags, "skills-dir"),
    packsDir: flagStr(flags, "packs-dir"),
    agentsConfigPath: flagStr(flags, "agents-config"),
    pipelineDir: flagStr(flags, "pipeline-dir"),
  });
}

function buildConfig(roots: EngineRoots, flags: Record<string, string | boolean>): EngineConfig {
  const cfg = loadEngineConfig(roots, { configPath: flagStr(flags, "config") });
  const raw: Record<string, unknown> = { ...cfg };
  const launcher = flagStr(flags, "launcher");
  if (launcher) raw.launcher = launcher;
  const command = flagStr(flags, "command");
  if (command) raw.command = command;
  const routerCli = flagStr(flags, "router-cli");
  if (routerCli) raw.routerCli = routerCli;
  const ttsDailyLimit = flagStr(flags, "tts-daily-limit");
  if (ttsDailyLimit !== undefined) raw.ttsDailyLimit = Number(ttsDailyLimit);
  const dirs: Record<string, string> = { ...(cfg.dirs ?? {}) };
  const ttsDir = flagStr(flags, "tts-dir");
  if (ttsDir) dirs.ttsDir = ttsDir;
  const videoDir = flagStr(flags, "video-dir");
  if (videoDir) dirs.videoDir = videoDir;
  raw.dirs = dirs;
  const paseoWorkspace = flagStr(flags, "paseo-workspace");
  if (paseoWorkspace) raw.paseoWorkspace = paseoWorkspace;
  const paseoMode = flagStr(flags, "paseo-mode");
  if (paseoMode) raw.paseoMode = paseoMode;
  const enableStage = flagStr(flags, "enable-stage");
  if (enableStage) {
    const extra = enableStage.split(/[,\s]+/).filter(Boolean);
    raw.optionalStages = [...(cfg.optionalStages ?? []), ...extra];
  }
  return normalizeEngineConfig(raw as never);
}

const USAGE = `usage:
  cli.ts scoreboard [--since <date|30d>] [--stage S5] [--json] [--suggest-prefs]
  cli.ts new <pack> <reel-id> --concept <path> [--content-root <path>] [--project-root <path>]
  cli.ts status <reel-id> [--content-root <path>] [--project-root <path>]
  cli.ts next <reel-id> [--dry-run] [--no-grade] [--force-tools] [--content-root <path>] [--project-root <path>] [--launcher manual|command|paseo|fake]
  cli.ts run <reel-id> [--until S12c] [--dry-run] [--no-grade] [--force-tools] [--content-root <path>] [--project-root <path>] [--launcher manual|command|paseo|fake]
  cli.ts prepare <reel-id> [--content-root <path>] [--project-root <path>]   (manual workflow: print the next stage prompt)
  cli.ts retry <reel-id> [--from <stage>] [--content-root <path>] [--project-root <path>]   (reset failed stages; --from resets that stage and later ones, never earlier)
  cli.ts ledger <reel-id> [--content-root <path>] [--project-root <path>]
  cli.ts scout --pack <pack> [--date <YYYY-MM-DD>] [--reels-per-day N] [--dry-run] [--adopt] [--json]
  cli.ts daily --pack <pack> [--date <YYYY-MM-DD>] [--max-parallel N] [--until <stage>] [--dry-run] [--json]
  cli.ts tryout --pack <pack> (--stage <id> --model <provider/model> | --auto N [--stage <id>]) [--case <id>] [--judge <model>] [--agent <name>] [--max-trials N] [--no-promote] [--dry-run] [--json]   (practice-fixture scorecard; never a real reel)
options: --plugin-root <path> --skills-dir <path> --packs-dir <path> --agents-config <path> --config <path>
  --pipeline-dir <path> (dir with stages.yaml, or the file; beats config pipelineDir and <project>/config/reel-it/stages.yaml)
  --enable-stage <id[,id]> (enable an optional stages.yaml stage, e.g. S2b)
  --tts-dir <path> --video-dir <path> (override {ttsDir}/{videoDir} command-template dirs)
  --force-tools (run/next only: execute tool stages even when their fingerprint matches, and refresh it)
  --paseo-workspace <id> --paseo-mode <mode> (optional paseo launcher adapter)
  --dry-run resolves models with the configured resolver (router when set); --no-resolve forces config-only resolution`;

/**
 * `scoreboard`: per stage x model quality/time/cost from the run ledger, plus
 * recommendations. Always writes `<content-root>/insights/model-scoreboard.json`
 * and `.md`; `--suggest-prefs` also writes a review-only preferences diff.
 */
async function runScoreboard(roots: EngineRoots, flags: Record<string, string | boolean>): Promise<number> {
  const policy = loadPolicyConfig(roots);
  const prices = loadPriceTable(roots);
  const agents = loadAgentsConfig(roots);
  const sinceFlag = flagStr(flags, "since");
  const since = sinceFlag ? parseSince(sinceFlag) : null;
  const stage = flagStr(flags, "stage") ?? null;
  const board = buildStageScoreboard(
    readRecords(roots.contentRoot),
    { since, stage, minN: policy.scoreboard.min_n, weights: policy.scoreboard.weights },
    prices,
  );
  const outDir = join(roots.contentRoot, "insights");
  mkdirSync(outDir, { recursive: true });
  const jsonPath = join(outDir, "model-scoreboard.json");
  const mdPath = join(outDir, "model-scoreboard.md");
  writeFileSync(jsonPath, JSON.stringify(board, null, 2) + "\n");
  writeFileSync(mdPath, renderScoreboardMarkdown(board));

  let prefsPath: string | null = null;
  if (flags["suggest-prefs"] === true) {
    prefsPath = join(outDir, "model-preferences.suggested.json");
    writeFileSync(prefsPath, JSON.stringify(buildSuggestedPrefs(board, agents), null, 2) + "\n");
  }

  if (flags.json === true) {
    console.log(JSON.stringify(board, null, 2));
    return 0;
  }

  console.log(`Model scoreboard - ${board.totals.records} attempt(s), ${board.totals.stages} stage(s), ${board.totals.models} model(s)`);
  if (!board.stages.length) {
    console.log("No attempts matched this filter yet.");
  } else {
    console.log("stage  recommended                          alternatives                 why");
    for (const s of board.stages) {
      const rec = s.recommended ?? (s.too_few ? "(too few)" : "(none)");
      console.log([
        s.stage.padEnd(6),
        rec.slice(0, 34).padEnd(36),
        (s.alternatives.join(", ") || "-").slice(0, 28).padEnd(28),
        s.reason,
      ].join(" "));
    }
  }
  console.log(`wrote ${jsonPath}`);
  console.log(`wrote ${mdPath}`);
  if (prefsPath) console.log(`wrote ${prefsPath} (suggestion only; review before applying)`);
  return 0;
}

function numberFlag(flags: Record<string, string | boolean>, key: string): number | undefined {
  const raw = flagStr(flags, key);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`--${key} must be a number, got "${raw}"`);
  return n;
}

/** CLI overrides stay thin: the config block is the source of truth. */
function applyCadenceFlags(config: EngineConfig, flags: Record<string, string | boolean>): void {
  const pack = flagStr(flags, "pack");
  if (pack) config.cadence.pack = pack;
  const perDay = numberFlag(flags, "reels-per-day");
  if (perDay !== undefined) config.cadence.reels_per_day = Math.max(1, Math.floor(perDay));
  const parallel = numberFlag(flags, "max-parallel");
  if (parallel !== undefined) config.cadence.max_parallel = Math.max(1, Math.floor(parallel));
  if (flags["auto-publish"] === true) config.cadence.auto_publish = true;
  if (flags["no-auto-publish"] === true) config.cadence.auto_publish = false;
}

async function main(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];
  if (!cmd || !["scoreboard", "new", "status", "next", "run", "prepare", "retry", "ledger", "scout", "daily", "tryout"].includes(cmd)) { console.error(USAGE); return 2; }
  const roots = buildRoots(flags);
  if (cmd === "scoreboard") return runScoreboard(roots, flags);
  const config = buildConfig(roots, flags);
  if (cmd === "tryout") {
    const pack = flagStr(flags, "pack") ?? config.cadence.pack;
    if (!pack) { console.error("tryout needs --pack <pack> (or cadence.pack in the engine config)\n" + USAGE); return 2; }
    const records = await runTryouts(
      { roots, config, launcher: createLauncher(config) },
      {
        pack,
        stage: flagStr(flags, "stage"),
        model: flagStr(flags, "model"),
        auto: numberFlag(flags, "auto"),
        caseId: flagStr(flags, "case"),
        judgeModel: flagStr(flags, "judge"),
        agent: flagStr(flags, "agent"),
        maxTrials: numberFlag(flags, "max-trials"),
        dryRun: flags["dry-run"] === true,
        promote: flags["no-promote"] !== true,
      },
    );
    if (flags.json === true) {
      console.log(JSON.stringify(records, null, 2));
    } else {
      for (const r of records) {
        console.log(`tryout ${r.stage} ${r.model} case=${r.case} outcome=${r.outcome} score=${r.score ?? "-"} judge=${r.judge ?? "-"} (${r.judge_score ?? "-"}) gates=${r.gates_passed ? "pass" : "fail"} ${r.duration_ms}ms sandbox=${r.sandbox}${r.promoted ? " PROMOTED" : ""}${r.banned ? " BANNED" : ""}`);
        for (const reason of r.reasons) console.log(`  - ${reason}`);
        for (const g of r.gates.filter((x) => !x.ok)) console.log(`  gate fail ${g.name}: ${g.detail}`);
      }
      if (records.length && records[0].outcome !== "dry-run") {
        console.log(`recorded in ${join(roots.contentRoot, "insights", "tryouts.jsonl")} (+ model-tryouts.md)`);
      }
      console.log(`stages with fixtures: ${listTryoutStages(roots, pack).join(", ") || "(none)"}`);
    }
    return records.some((r) => r.outcome === "provider-error" || r.outcome === "launch-error") ? 3 : 0;
  }
  applyCadenceFlags(config, flags);
  if (cmd === "scout") {
    const result = await runScout({ roots, config }, {
      pack: config.cadence.pack,
      date: flagStr(flags, "date"),
      runDate: flagStr(flags, "run-date"),
      reelsPerDay: config.cadence.reels_per_day,
      minScore: config.cadence.min_score,
      adopt: flags.adopt === true,
      dryRun: flags["dry-run"] === true,
    });
    if (flags.json === true) console.log(JSON.stringify(result, null, 2));
    return result.ok || result.prepared || flags["dry-run"] === true ? 0 : 1;
  }
  if (cmd === "daily") {
    const result = await runDaily({ roots, config }, {
      pack: config.cadence.pack,
      date: flagStr(flags, "date"),
      maxParallel: config.cadence.max_parallel,
      until: flagStr(flags, "until"),
      dryRun: flags["dry-run"] === true,
    });
    if (flags.json === true) console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  const dryRun = flags["dry-run"] === true;
  const noGrade = flags["no-grade"] === true;
  const noResolve = flags["no-resolve"] === true;
  const forceTools = flags["force-tools"] === true;
  const useRouterGrader = !dryRun && !noGrade && !!config.routerCli;
  // Dry runs resolve models through the configured resolver (router picks are
  // read-only and cost nothing), so the plan shows the real models — including
  // any reviewer==generator problem — before anything is spent. --no-resolve
  // opts back into config-only resolution. Grading stays off on dry runs.
  const resolver = !noResolve && config.routerCli ? new RouterResolver(config.routerCli) : new ConfigOnlyResolver();

  const runner = new PipelineRunner({
    roots,
    pipelineDir: flagStr(flags, "pipeline-dir"),
    config,
    launcher: cmd === "prepare" ? new ManualLauncher() : createLauncher(config),
    resolver,
    grader: useRouterGrader ? new RouterGrader(config.routerCli) : new NullGrader(),
  });

  if (cmd === "new") {
    const [pack, reelId] = positionals.slice(1);
    const concept = flagStr(flags, "concept") ?? null;
    if (!pack || !reelId || !concept) { console.error(USAGE); return 2; }
    let conceptPath = resolve(concept);
    if (!existsSync(conceptPath) && existsSync(join(roots.projectRoot, concept))) conceptPath = join(roots.projectRoot, concept);
    if (!existsSync(conceptPath)) console.error(`warning: concept file not found: ${conceptPath}`);
    const s = runner.newReel(pack, reelId, conceptPath);
    console.log(`created ${join(roots.contentRoot, "reels", reelId, "pipeline.json")} (pack ${s.pack}, stages ${s.stageOrder.join(" -> ")})`);
    return 0;
  }

  const reelId = positionals[1];
  if (!reelId) { console.error(USAGE); return 2; }
  const s = runner.load(reelId);

  if (cmd === "status") {
    console.log(`reel ${s.reelId} (pack ${s.pack}) overall=${s.overall} concept=${s.conceptPath}`);
    const defs = new Map(runner.stages.map((def) => [def.id, def]));
    for (const d of runner.disabledOptionalStages) defs.set(d.id, d);
    for (const id of s.stageOrder) {
      const st = s.stages[id];
      const label = stageLabel(defs.get(id));
      console.log(`${id.padEnd(5)} ${label.padEnd(28)} ${st.status.padEnd(14)} round=${st.round} model=${st.model ?? "-"} verdict=${st.verdict ?? "-"}${st.error ? ` error=${st.error}` : ""}`);
    }
    for (const d of runner.disabledOptionalStages) {
      console.log(`${d.id.padEnd(5)} ${stageLabel(d).padEnd(28)} (not enabled)  optional stage; enable with --enable-stage ${d.id}`);
    }
    // Deliverable is a question about the review file, not about stage colours.
    const reviewPath = join(roots.contentRoot, "reels", reelId, "reel-review.json");
    if (existsSync(reviewPath)) {
      let verdict = "(unreadable)";
      try { verdict = String(JSON.parse(readFileSync(reviewPath, "utf8")).verdict ?? "(none)").toUpperCase(); } catch { /* keep unreadable */ }
      console.log(`deliverable=${verdict === "PASS" ? "yes" : "no"} (reel-review verdict ${verdict})`);
    }
    if (s.droppedReason) console.log(`dropped: ${s.droppedReason} (see dropped-reason.md)`);
    return s.overall === "failed" ? 1 : 0;
  }
  if (cmd === "ledger") { console.log(formatLedger(s)); return 0; }

  if (cmd === "retry") {
    const r = runner.retry(reelId, { from: flagStr(flags, "from") });
    console.log(r.message);
    for (const id of r.reset) console.log(`  ${id} pending`);
    const after = runner.load(reelId);
    const failed = after.stageOrder.filter((id) => after.stages[id].status === "failed");
    if (failed.length) console.log(`still failed: ${failed.join(", ")}`);
    return 0;
  }

  if (cmd === "prepare") {
    const r = await runner.prepareNext(s);
    console.log(r.message);
    if (r.prepared) {
      console.log(`Stage ${r.stageId} is awaiting your agent. When its outputs are written, run prepare again (or next/run) to continue.`);
    }
    return s.overall === "failed" ? 1 : 0;
  }

  if (dryRun) {
    const lines = await runner.dryRunPlan(s, { forceTools });
    for (const l of lines) console.log(l);
    return 0;
  }

  const until = flagStr(flags, "until");
  if (cmd === "next") await runner.runNext(s, { until, noGrade, forceTools });
  else await runner.runAll(s, { until, noGrade, forceTools });

  console.log(`reel ${s.reelId} overall=${s.overall}`);
  for (const id of s.stageOrder) {
    const st = s.stages[id];
    if (st.status !== "pending") console.log(`  ${id} ${st.status} round=${st.round} model=${st.model ?? "-"} verdict=${st.verdict ?? "-"}${st.error ? ` error=${st.error}` : ""}`);
  }
  const awaiting = s.stageOrder.map((id) => s.stages[id]).find((st) => st.error?.startsWith("awaiting manual"));
  if (awaiting) {
    console.log(`  ${awaiting.id} ${awaiting.error}`);
    console.log(`  (manual launcher: run the printed prompt with your own agent, then re-run next/run)`);
  }
  if (s.overall === "failed") {
    const failed = s.stageOrder.filter((id) => s.stages[id].status === "failed");
    console.error(`hint: reel ${s.reelId} stopped at ${failed.join(", ") || "(unknown stage)"}; fix the cause, then resume with: cli.ts retry ${s.reelId}`);
    return 1;
  }
  if (s.overall === "waiting-quota") { console.error("waiting for daily voice quota (see content-root/.state/quota.json)"); return 3; }
  if (s.overall === "waiting") {
    const held = s.stageOrder.map((id) => s.stages[id]).find((st) => st.status === "waiting");
    console.error(`held at ${held?.id ?? "(unknown stage)"}: the tool asked for a retry later (EX_TEMPFAIL). Nothing failed; resume with: cli.ts run ${s.reelId}`);
    return 4;
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; },
);
