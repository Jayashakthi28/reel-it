// CLI: model scorecard + one-off pick.
//
//   node --experimental-strip-types engine/scorecard/cli.ts scorecard \
//     [--out docs/model-scorecard.md] [--json content/scorecard.json] \
//     [--project-root <dir>] [--plugin-root <dir>] [--content-root <dir>] \
//     [--prices <file>] [--selection <file>] [--router-cli <file>] [--quiet]
//
//   node --experimental-strip-types engine/scorecard/cli.ts pick --role write --stage S4 \
//     [--difficulty standard] [--reel <id>] [--agent <name>] [--round <n>] \
//     [--pin <model>] [--json] [same root flags]
//
// `scorecard` writes docs/model-scorecard.md plus a JSON summary; `pick` prints the
// model the engine would choose right now and why. Exit codes: 0 ok, 2 usage.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { loadEngineConfig, type EngineConfig } from "../pipeline/config.ts";
import { loadAgentsConfig, resolveCandidates, RouterResolver, visionModelsFor, type AgentStageConfig } from "../pipeline/models.ts";
import { resolveRoots, type EngineRoots } from "../pipeline/paths.ts";
import { readRecords } from "./ledger.ts";
import { computeStats, type StatsOptions } from "./metrics.ts";
import { selectModel, type SelectionResult } from "./policy.ts";
import { loadPriceTable } from "./prices.ts";
import { buildScorecard } from "./report.ts";
import { externalPriors, importRouterGrades } from "./router-import.ts";
import { difficultyFor, loadPolicyConfig, type PolicyConfig } from "./selection-config.ts";
import type { Difficulty } from "./types.ts";

interface Args { positionals: string[]; flags: Record<string, string | boolean> }

function parseArgs(argv: string[]): Args {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) { positionals.push(a); continue; }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith("--")) { flags[key] = next; i++; } else flags[key] = true;
  }
  return { positionals, flags };
}

function flagStr(flags: Record<string, string | boolean>, key: string): string | undefined {
  const v = flags[key];
  return typeof v === "string" ? v : undefined;
}

const USAGE = `usage:
  cli.ts scorecard [--out <md>] [--json <file>] [--quiet]
  cli.ts pick --role <role> --stage <stage> [--difficulty low|standard|high|critical]
               [--reel <id>] [--agent <name>] [--round <n>] [--pin <model>] [--json]
  root flags: --project-root <dir> --plugin-root <dir> --content-root <dir>
              --prices <file> --selection <file> --router-cli <file>`;

function buildRoots(flags: Record<string, string | boolean>): EngineRoots {
  return resolveRoots({
    projectRoot: flagStr(flags, "project-root"),
    pluginRoot: flagStr(flags, "plugin-root"),
    contentRoot: flagStr(flags, "content-root"),
    agentsConfigPath: flagStr(flags, "agents-config"),
  });
}

/** Router CLI precedence: flag > engine config > env (already in the config). */
function routerCliOf(roots: EngineRoots, flags: Record<string, string | boolean>): string {
  const flag = flagStr(flags, "router-cli");
  if (flag) return resolve(flag);
  const cfg: EngineConfig = loadEngineConfig(roots);
  return cfg.routerCli;
}

function statsOptionsOf(policy: PolicyConfig, external = new Map<string, number>()): StatsOptions {
  return {
    halfLifeDays: policy.recency.half_life_days,
    priorFirstPass: policy.prior.first_pass_rate,
    priorWeight: policy.prior.weight,
    minSamples: policy.trust.min_samples,
    external,
  };
}

/** Find the agents-config entry for a stage id (S4) or a config key (script-writer). */
function findStageConfig(agents: ReturnType<typeof loadAgentsConfig>, wanted: string): { key: string; cfg: AgentStageConfig } | null {
  if (agents.stages[wanted]) return { key: wanted, cfg: agents.stages[wanted] };
  const hit = Object.entries(agents.stages).find(([, cfg]) => cfg.stage === wanted);
  return hit ? { key: hit[0], cfg: hit[1] } : null;
}

async function main(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];
  if (!cmd || !["scorecard", "pick"].includes(cmd)) { console.error(USAGE); return 2; }
  const roots = buildRoots(flags);
  const policy = loadPolicyConfig(roots, flagStr(flags, "selection"));
  const prices = loadPriceTable(roots, flagStr(flags, "prices"));
  const records = readRecords(roots.contentRoot);
  const agents = loadAgentsConfig(roots);
  const routerCli = routerCliOf(roots, flags);
  const external = routerCli ? await importRouterGrades(routerCli) : [];
  const externalPrior = externalPriors(external);

  if (cmd === "scorecard") {
    const out = resolve(flagStr(flags, "out") ?? join(roots.projectRoot, "docs", "model-scorecard.md"));
    const jsonPath = resolve(flagStr(flags, "json") ?? join(roots.contentRoot, "scorecard.json"));
    const built = buildScorecard({
      records, policy, prices, agents,
      statsOptions: statsOptionsOf(policy, externalPrior),
      external, routerCli,
    });
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, built.markdown);
    mkdirSync(dirname(jsonPath), { recursive: true });
    writeFileSync(jsonPath, JSON.stringify(built.json, null, 2) + "\n");
    if (flags.quiet !== true) {
      const t = built.json.totals;
      console.log(`scorecard: ${t.records} run(s), ${t.reels} reel(s), ${built.json.models.length} model/role pair(s)`);
      console.log(`  markdown: ${out}`);
      console.log(`  json:     ${jsonPath}`);
      const picked = built.json.stages.filter((s) => s.pick).slice(0, 6);
      for (const s of picked) console.log(`  ${s.stage.padEnd(4)} ${s.role.padEnd(10)} -> ${s.pick}`);
      if (built.json.stages.some((s) => !s.pick)) {
        console.log("  note: stages without a pick have only placeholder models configured (see config/agents.example.yaml).");
      }
    }
    return 0;
  }

  // pick
  const role = flagStr(flags, "role");
  const stageFlag = flagStr(flags, "stage");
  if (!role || !stageFlag) { console.error(USAGE); return 2; }
  const found = findStageConfig(agents, stageFlag);
  if (!found) { console.error(`unknown stage "${stageFlag}" (not in the agents config)`); return 2; }
  const cfg = found.cfg;
  const stageId = cfg.stage ?? stageFlag;
  const difficulty: Difficulty | undefined = (flagStr(flags, "difficulty") as Difficulty | undefined)
    ?? difficultyFor(stageId, policy);
  const isReview = role === "review";
  const generator = isReview ? (agents.stages["script-writer"]?.primary ?? null) : null;
  const candidates = resolveCandidates(cfg, agents, { pick: null, isReview, generatorModel: generator });

  let selection: SelectionResult = selectModel({
    candidates, role, stage: stageId, difficulty,
    reel: flagStr(flags, "reel"), agent: flagStr(flags, "agent"),
    round: flagStr(flags, "round") ? Number(flagStr(flags, "round")) : 1,
    generatorModel: generator, records, config: policy, prices,
    needsVision: Boolean(cfg.needs_vision), visionModels: visionModelsFor(cfg, agents),
    statsOptions: statsOptionsOf(policy, externalPrior),
    pin: flagStr(flags, "pin") ?? null,
  });

  // A configured router owns the pick; ask it and show its answer first.
  let routerPick: { model: string; alternatives: string[]; difficulty: string } | null = null;
  if (routerCli && !flagStr(flags, "pin")) {
    routerPick = await new RouterResolver(routerCli).pick(`${stageId} ${found.key}`, cfg);
  }

  if (flags.json === true) {
    console.log(JSON.stringify({
      stage: stageId, role, difficulty, candidates,
      router_pick: routerPick,
      pick: routerPick?.model ?? selection.model,
      reason: routerPick ? "external router pick (alternatives are the fallback chain)" : selection.reason,
      order: routerPick ? [routerPick.model, ...routerPick.alternatives] : selection.order,
      local: { pick: selection.model, reason: selection.reason, order: selection.order },
    }, null, 2));
    return 0;
  }

  if (routerPick) {
    console.log(`router pick: ${routerPick.model} (difficulty ${routerPick.difficulty})`);
    console.log(`fallback chain: ${[routerPick.model, ...routerPick.alternatives].join(" -> ") || "-"}`);
    console.log(`local scorecard would pick: ${selection.model ?? "-"} — ${selection.reason}`);
  } else {
    const stats = computeStats(records, statsOptionsOf(policy, externalPrior));
    console.log(`stage ${stageId} role ${role} difficulty ${difficulty}`);
    console.log(`pick: ${selection.model ?? "-"}`);
    console.log(`why:  ${selection.reason}`);
    console.log(`fallback chain: ${selection.order.join(" -> ") || "-"}`);
    const shown = selection.candidates.filter((c) => !c.excluded).slice(0, 8);
    if (shown.length) {
      console.log("candidates: model | tier | trusted | first-pass(smoothed) | cost/pass | samples");
      for (const c of shown) {
        console.log(`  ${c.model} | ${c.tier} | ${c.trusted ? "yes" : "no"} | ${Math.round(c.quality * 100)}% | `
          + `${c.cost_per_pass_usd.toFixed(4)} | ${stats.find((s) => s.model === c.model && s.role === role)?.attempts ?? 0}`);
      }
    }
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (e) => { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 1; },
);
