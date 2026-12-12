// Team page: personas joined with the stage scoreboard.
//
// The scoreboard answers "which model usually does this job and how often does
// it pass"; this module only attaches those facts to the role that does it.
import { readModelsPage } from "./portal-models.ts";
import { readCrew } from "./portal-personas.ts";
import type { PortalRoots, TeamMember, TeamPage } from "./portal-types.ts";

export function readTeamPage(roots: PortalRoots, now: Date = new Date()): TeamPage {
  let board: ReturnType<typeof readModelsPage> | null = null;
  let error: string | null = null;
  try {
    board = readModelsPage(roots, now);
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }

  const byStage = new Map((board?.stages ?? []).map((stage) => [stage.stage, stage]));
  const crew: TeamMember[] = readCrew(roots).map((persona) => {
    const stage = byStage.get(persona.id);
    const model = stage?.recommended ?? null;
    const row = model ? stage?.rows.find((entry) => entry.model === model) : undefined;
    return {
      ...persona,
      model,
      attempts: stage?.attempts ?? 0,
      pass_rate: row?.pass_rate ?? null,
      too_few: stage?.too_few ?? true,
      reason: stage?.reason ?? null,
      alternatives: stage?.alternatives ?? [],
    };
  });

  return { generated_at: now.toISOString(), crew, error };
}
