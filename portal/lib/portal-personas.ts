// Stage personas for the portal.
//
// stages.yaml is the source of truth: every stage may carry a human role name,
// one emoji, a plain-English summary and what that role checks. These fields
// are optional, so a project override without them still loads; this module
// fills gaps from the bundled framework definitions and falls back to the
// stage id when even that is absent.
import { join } from "node:path";
import { resolveRoots } from "../../engine/pipeline/paths.ts";
import { loadStageGraph, type StageDef } from "../../engine/pipeline/stages.ts";
import type { PortalRoots, StagePersona } from "./portal-types.ts";

/**
 * Roles that feed or surround the stage graph. They have no S-id and no
 * scoreboard row; the Content plan and Team pages show them by name.
 */
export const TREND_SCOUT: StagePersona = {
  id: "trend-scout",
  kind: "before",
  persona: "Trend Scout",
  icon: "🔭",
  summary: "Finds and scores next-day ideas from the pack's topics and trusted sources.",
  checks: [
    "Confirms at least two independent, tiered sources for every idea.",
    "Checks the idea is timely, useful and not already published or planned.",
    "Checks the pack's characters, narration and drawable props can carry it.",
  ],
  pipeline: false,
};

export const SHOWRUNNER: StagePersona = {
  id: "daily",
  kind: "daily",
  persona: "Showrunner",
  icon: "🗓️",
  summary: "Turns the day's selected ideas into reels within the voice and publish budgets.",
  checks: [
    "Runs at most the configured number of reels at once.",
    "Carries a reel over instead of starting it beyond the voice budget.",
    "Leaves finished reels at ready-to-publish unless auto-publish is on.",
  ],
  pipeline: false,
};

/** Roles that run after the stage graph. They have no S-id and no scoreboard row. */
const POST_PIPELINE: StagePersona[] = [
  {
    id: "publish",
    kind: "after",
    persona: "Publisher",
    icon: "🚀",
    summary: "Approves, schedules and sends each finished video to its destinations.",
    checks: ["Confirms approval, required files and credentials before publishing."],
    pipeline: false,
  },
  {
    id: "insights",
    kind: "after",
    persona: "Analyst",
    icon: "📊",
    summary: "Reads performance and comments, then records what to try next.",
    checks: ["Checks the numbers are complete enough before drawing conclusions."],
    pipeline: false,
  },
];

function asPersona(def: StageDef): StagePersona {
  return {
    id: def.id,
    kind: def.kind,
    persona: typeof def.persona === "string" && def.persona.trim() ? def.persona.trim() : def.id,
    icon: typeof def.icon === "string" ? def.icon.trim() : "",
    summary: typeof def.summary === "string" ? def.summary.trim() : "",
    checks: Array.isArray(def.checks) ? def.checks.filter((entry): entry is string => typeof entry === "string") : [],
    pipeline: true,
  };
}

function graphStages(dir: string): StageDef[] {
  try {
    return loadStageGraph(dir).allStages;
  } catch {
    return [];
  }
}

function mergeDef(project: StageDef | undefined, bundled: StageDef | undefined): StageDef | undefined {
  if (!project) return bundled;
  if (!bundled) return project;
  return {
    ...bundled,
    ...project,
    persona: project.persona ?? bundled.persona,
    icon: project.icon ?? bundled.icon,
    summary: project.summary ?? bundled.summary,
    checks: project.checks ?? bundled.checks,
  };
}

/**
 * Personas in pipeline order. The project graph wins; the bundled graph fills
 * metadata for a stage the project redefined without persona fields.
 */
export function readStagePersonas(roots: PortalRoots): StagePersona[] {
  const engineRoots = resolveRoots({
    projectRoot: roots.projectRoot,
    contentRoot: roots.contentRoot,
    pluginRoot: roots.repoRoot,
  });
  const bundled = graphStages(join(roots.repoRoot, "engine", "pipeline"));
  const bundledById = new Map(bundled.map((def) => [def.id, def]));

  let project = engineRoots.pipelineDir === join(roots.repoRoot, "engine", "pipeline")
    ? bundled
    : graphStages(engineRoots.pipelineDir);
  if (!project.length) project = bundled;

  const out: StagePersona[] = [];
  const seen = new Set<string>();
  for (const def of project) {
    if (seen.has(def.id)) continue;
    seen.add(def.id);
    out.push(asPersona(mergeDef(def, bundledById.get(def.id)) ?? def));
  }
  return out;
}

/** The roles that feed the Content plan board (Trend Scout, Showrunner). */
export function readCadencePersonas(): StagePersona[] {
  return [TREND_SCOUT, SHOWRUNNER];
}

/** Personas plus the scout, showrunner and post-pipeline roles, for the Team page. */
export function readCrew(roots: PortalRoots): StagePersona[] {
  return [TREND_SCOUT, ...readStagePersonas(roots), SHOWRUNNER, ...POST_PIPELINE];
}
