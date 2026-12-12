// Models page data: the stage x model scoreboard, read from the run ledger.
//
// The aggregation lives in engine/scorecard/scoreboard.ts; this module only
// resolves the portal's roots into engine roots and loads the project's own
// price table and selection policy. The portal never writes here.
import { resolveRoots } from "../../engine/pipeline/paths.ts";
import { readRecords } from "../../engine/scorecard/ledger.ts";
import { loadPriceTable } from "../../engine/scorecard/prices.ts";
import { buildStageScoreboard, type Scoreboard } from "../../engine/scorecard/scoreboard.ts";
import { loadPolicyConfig } from "../../engine/scorecard/selection-config.ts";
import { readStagePersonas } from "./portal-personas.ts";
import type { PortalRoots, StagePersona } from "./portal-types.ts";

export interface ModelsPage extends Scoreboard {
  /** Where the price table came from (file name only), or null when absent. */
  price_source: string | null;
  /** Selection-policy file name, or null for built-in defaults. */
  policy_source: string | null;
  /** Stage persona by stage id, so the Models page never shows a bare S-id. */
  personas: Record<string, StagePersona>;
  /** A config problem, shown in the UI; defaults are used meanwhile. */
  error: string | null;
}

function fileName(path: string | null): string | null {
  if (!path) return null;
  return path.split(/[\\/]/).pop() ?? path;
}

export function readModelsPage(roots: PortalRoots, now: Date = new Date()): ModelsPage {
  const engineRoots = resolveRoots({
    projectRoot: roots.projectRoot,
    contentRoot: roots.contentRoot,
    pluginRoot: roots.repoRoot,
  });

  const policy = loadPolicyConfig(engineRoots);
  let prices: ReturnType<typeof loadPriceTable> = null;
  let error: string | null = null;
  try {
    prices = loadPriceTable(engineRoots);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const board = buildStageScoreboard(
    readRecords(roots.contentRoot),
    {
      minN: policy.scoreboard.min_n,
      weights: policy.scoreboard.weights,
      now,
    },
    prices,
  );

  return {
    ...board,
    price_source: fileName(prices?.source ?? null),
    policy_source: fileName(policy.source),
    personas: Object.fromEntries(readStagePersonas(roots).map((persona) => [persona.id, persona])),
    error,
  };
}
