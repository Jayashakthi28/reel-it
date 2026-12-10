// Runtime factories: build the launcher / model resolver / grader from engine config.
//
// Defaults need no external binary and no network:
//   launcher  = manual (prints prompts for the user's own agent)
//   resolver  = config-only (models come from config/agents.yaml-style files)
//   grader    = null (no-op)
// Setting a routerCli (config or REEL_IT_ROUTER_CLI) turns on the optional
// external-router adapters in models.ts. Selecting launcher "paseo" loads the
// optional adapter in adapters/paseo.ts.
import { PaseoLauncher } from "./adapters/paseo.ts";
import { normalizeEngineConfig, type EngineConfig, type EngineConfigInput } from "./config.ts";
import {
  CommandLauncher, FakeLauncher, ManualLauncher, type FakeScenario, type Launcher, type PrintFn,
} from "./launcher.ts";
import {
  ConfigOnlyResolver, NullGrader, RouterGrader, RouterResolver,
  type Grader, type ModelResolver,
} from "./models.ts";

export interface CreateLauncherOpts {
  print?: PrintFn;
  fakeScenario?: FakeScenario;
}

export function toEngineConfig(input: EngineConfig | EngineConfigInput): EngineConfig {
  return normalizeEngineConfig(input as EngineConfigInput);
}

export function createLauncher(
  config: EngineConfig | EngineConfigInput,
  opts: CreateLauncherOpts = {},
): Launcher {
  const cfg = toEngineConfig(config);
  switch (cfg.launcher) {
    case "manual": return new ManualLauncher(opts.print);
    case "command": return new CommandLauncher(cfg.command);
    case "paseo": return new PaseoLauncher(cfg.paseoBin, {
      workspace: cfg.paseoWorkspace, mode: cfg.paseoMode,
      modes: cfg.paseoModes, providers: cfg.paseoProviders,
    });
    case "fake": return new FakeLauncher(opts.fakeScenario);
    default: throw new Error(`unknown launcher "${cfg.launcher}"`);
  }
}

export function createResolver(config: EngineConfig | EngineConfigInput): ModelResolver {
  const cfg = toEngineConfig(config);
  return cfg.routerCli ? new RouterResolver(cfg.routerCli) : new ConfigOnlyResolver();
}

export function createGrader(config: EngineConfig | EngineConfigInput): Grader {
  const cfg = toEngineConfig(config);
  return cfg.routerCli ? new RouterGrader(cfg.routerCli) : new NullGrader();
}
