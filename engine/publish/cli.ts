// CLI: node --experimental-strip-types engine/publish/cli.ts <cmd> [options]
// Commands: status | publish | run-scheduled | update | approve | auth | refresh-token
//
// Roots follow the engine's conventions: --project-root (default: cwd) holds
// reel-it.config.json and .env; --plugin-root is the reel-it installation;
// --content-root overrides <project-root>/content.
import { loadEngineConfig } from "../pipeline/config.ts";
import { resolveConfiguredDir, resolveRoots, type EngineRoots } from "../pipeline/paths.ts";
import { loadPublishConfig } from "./config.ts";
import { PublishRunner } from "./runner.ts";
import { EXIT } from "./types.ts";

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
  const value = flags[key];
  return typeof value === "string" ? value : undefined;
}

function buildRoots(flags: Record<string, string | boolean>): EngineRoots {
  return resolveRoots({
    projectRoot: flagStr(flags, "project-root"),
    pluginRoot: flagStr(flags, "plugin-root"),
    contentRoot: flagStr(flags, "content-root"),
    agentsConfigPath: flagStr(flags, "agents-config"),
    pipelineDir: flagStr(flags, "pipeline-dir"),
  });
}

const USAGE = `usage:
  cli.ts status <reel-id> [--json] [--content-root <path>] [--project-root <path>] [--config <path>]
  cli.ts publish <reel-id> --target instagram|youtube|all [--dry-run] [--content-root <path>] [--project-root <path>] [--config <path>]
  cli.ts publish <reel-id> --target youtube --replace [--dry-run]   upload anew, then delete the previous video
  cli.ts publish <reel-id> --target instagram|youtube|all --at <ISO datetime> [--dry-run]   schedule (YouTube publishAt; Instagram pending entry)
  cli.ts run-scheduled [--dry-run]   publish due Instagram entries and record due YouTube schedules (call from cron/launchd)
  cli.ts update <reel-id> --target youtube [--dry-run]   refresh title, description and thumbnail of a published video
  cli.ts approve <reel-id> [--note "..."] [--content-root <path>] [--project-root <path>] [--config <path>]
  cli.ts auth instagram|youtube [--device] [--content-root <path>] [--project-root <path>] [--config <path>]
  cli.ts refresh-token instagram [--content-root <path>] [--project-root <path>] [--config <path>]
options: --plugin-root <path> --config <path>
  --dry-run simulates the publish: no network, no token read, status "queued"
  a real publish needs publish.dry_run=false in the config and no --dry-run flag
  --device uses the Google device authorization flow for TV / Limited Input device clients (youtube only)`;

async function main(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0];
  if (flags.help === true || flags.h === true || !cmd || cmd === "help") {
    console.log(USAGE);
    return EXIT.ok;
  }
  if (!["status", "publish", "run-scheduled", "update", "approve", "auth", "refresh-token"].includes(cmd)) {
    console.error(USAGE);
    return EXIT.usage;
  }

  const roots = buildRoots(flags);
  const configPath = flagStr(flags, "config");
  let config;
  let rendersDir: string | undefined;
  try {
    config = loadPublishConfig(roots, { configPath });
    const engine = loadEngineConfig(roots, { configPath });
    if (engine.dirs.rendersDir) {
      rendersDir = resolveConfiguredDir(engine.dirs.rendersDir, roots.projectRoot, {
        projectRoot: roots.projectRoot,
        pluginRoot: roots.pluginRoot,
      });
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return EXIT.usage;
  }

  const runner = new PublishRunner({ roots, config, rendersDir });

  if (cmd === "status") {
    const reelId = positionals[1];
    if (!reelId) { console.error(USAGE); return EXIT.usage; }
    return runner.status(reelId, { json: flags.json === true });
  }

  if (cmd === "publish") {
    const reelId = positionals[1];
    const target = flagStr(flags, "target");
    if (!reelId || !target || !["instagram", "youtube", "all"].includes(target)) {
      console.error(USAGE);
      return EXIT.usage;
    }
    if (flags.at === true) { console.error("--at needs an ISO 8601 datetime"); return EXIT.usage; }
    return runner.publish(reelId, {
      target: target as "instagram" | "youtube" | "all",
      dryRun: flags["dry-run"] === true,
      replace: flags.replace === true,
      at: flagStr(flags, "at"),
    });
  }

  if (cmd === "run-scheduled") {
    return runner.runScheduled({ dryRun: flags["dry-run"] === true });
  }

  if (cmd === "update") {
    const reelId = positionals[1];
    const target = flagStr(flags, "target");
    if (!reelId || !target) { console.error(USAGE); return EXIT.usage; }
    return runner.update(reelId, { target, dryRun: flags["dry-run"] === true });
  }

  if (cmd === "approve") {
    const reelId = positionals[1];
    if (!reelId) { console.error(USAGE); return EXIT.usage; }
    return runner.approve(reelId, flagStr(flags, "note") ?? null);
  }

  if (cmd === "auth") {
    const target = positionals[1];
    if (!target || !["instagram", "youtube"].includes(target)) { console.error(USAGE); return EXIT.usage; }
    const device = flags.device;
    const malformedDevice = Object.keys(flags).some((key) => key.startsWith("device="))
      || (device !== undefined && device !== true);
    if (malformedDevice) { console.error(USAGE); return EXIT.usage; }
    return await runner.auth(target, { device: device === true });
  }

  const target = positionals[1];
  if (target !== "instagram") { console.error(USAGE); return EXIT.usage; }
  return runner.refreshToken(target);
}

main(process.argv.slice(2)).then(
  (code) => { process.exitCode = code; },
  (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = EXIT.failed;
  },
);
