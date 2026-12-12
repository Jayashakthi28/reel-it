// Stage definitions come from stages.yaml (data), not code.
//
// The file is read from the pipeline dir resolved in paths.ts:
//   explicit --pipeline-dir / config pipelineDir >
//   <project>/config/reel-it/stages.yaml > bundled plugin stages.yaml.
// loadStages accepts either the directory or the stages.yaml file itself, so
// a project override can be a single file. An optional top-level `vars:` map
// in stages.yaml adds named placeholders (same shapes as engine config dirs).
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import yaml from "js-yaml";

export interface StageDef {
  id: string;
  kind: "agent" | "panel" | "gate" | "tool";
  /**
   * Human role name for this stage (for example "Script Writer"). Optional so
   * a project override stays valid; the portal and CLI fall back to the stage
   * id when it is missing.
   */
  persona?: string;
  /** One emoji for the persona. */
  icon?: string;
  /** One plain-English sentence on what the persona does. */
  summary?: string;
  /** What the persona checks, in plain words; panels list one entry per member. */
  checks?: string[];
  agent?: string;
  agents?: string[];
  config_key?: string;
  review_stage?: string | null;
  /** Stage whose output this stage reviews (reviewer must differ from its model). S12 defaults to S11. */
  generator_stage?: string;
  conditional?: string;
  tool?: string;
  tts_requests?: number;
  /**
   * Optional stage: absent from the graph unless the project enables its id
   * (engine config `optionalStages` / --enable-stage). Lets a pack or project
   * add a stage such as a mechanism hunt without forking the default graph.
   */
  optional?: boolean;
  /**
   * Built-in deterministic contract check this gate runs before its shell
   * commands (e.g. "script-defaults" reads script.json meta and the pack's
   * script_defaults). A failure names the mismatch and routes to fix_owner.
   */
  contract?: string;
  /** Include the pack's `golden_reels` examples in this stage's prompt (shape, never content). */
  include_golden?: boolean;
  /** Include the pack's `acceptance` numbers in this stage's prompt (reviewers only). */
  acceptance_from_pack?: boolean;
  /** Gate stages: stage that must fix the failure (default: nearest preceding stage that names this gate as its review_stage). */
  fix_owner?: string;
  /** Stage-level vision requirement (ORed with the agents-config needs_vision). */
  needs_vision?: boolean;
  /** "manual" pauses the stage for a human when no vision model is available. */
  vision_fallback?: string;
  inputs: string[];
  outputs: string[];
  gates: string[];
  commands?: string[];
}

export interface StageGraph {
  stages: StageDef[];
  /** Optional stages declared in the file but not enabled for this run. */
  disabledOptional: StageDef[];
  /** Every stage in file order, enabled or not (for display and lookups). */
  allStages: StageDef[];
  /** Top-level vars: from stages.yaml, available as {name} placeholders. */
  vars: Record<string, string>;
  /** The stages.yaml file that was loaded. */
  path: string;
}

const KINDS = new Set(["agent", "panel", "gate", "tool"]);

/** Stages file for a pipeline dir (or the file itself when given one). */
export function stagesFileOf(pipelineDirOrFile: string): string {
  try {
    if (existsSync(pipelineDirOrFile) && statSync(pipelineDirOrFile).isFile()) return pipelineDirOrFile;
  } catch { /* fall through to the join below */ }
  return join(pipelineDirOrFile, "stages.yaml");
}

export function validateStages(stages: StageDef[], source: string): StageDef[] {
  if (!stages?.length) throw new Error(`${source}: no stages defined`);
  const seen = new Set<string>();
  for (const s of stages) {
    if (!s.id) throw new Error(`${source}: a stage has no id`);
    if (seen.has(s.id)) throw new Error(`${source}: duplicate stage id "${s.id}"`);
    seen.add(s.id);
    if (!KINDS.has(s.kind)) throw new Error(`${source}: stage ${s.id} has invalid kind "${s.kind}" (expected agent | panel | gate | tool)`);
    for (const field of ["inputs", "outputs", "gates", "commands", "checks"] as const) {
      const v = s[field];
      if (v !== undefined && (!Array.isArray(v) || v.some((x) => typeof x !== "string"))) {
        throw new Error(`${source}: stage ${s.id} ${field} must be a list of strings`);
      }
    }
    for (const field of ["persona", "icon", "summary"] as const) {
      const v = s[field];
      if (v !== undefined && typeof v !== "string") {
        throw new Error(`${source}: stage ${s.id} ${field} must be a string`);
      }
    }
    if (s.kind === "agent" && !s.agent) throw new Error(`${source}: stage ${s.id} is kind agent but names no agent`);
    if (s.kind === "panel" && !s.agents?.length) throw new Error(`${source}: stage ${s.id} is kind panel but lists no agents`);
  }
  return stages.map((s) => ({ inputs: [], outputs: [], gates: [], ...s }));
}

/** Load the full stage graph (stages + optional top-level vars) from a dir or file. */
export function loadStageGraph(pipelineDirOrFile: string, opts: { enableOptional?: string[] } = {}): StageGraph {
  const file = stagesFileOf(pipelineDirOrFile);
  const raw = yaml.load(readFileSync(file, "utf8")) as
    { stages: StageDef[]; vars?: Record<string, unknown>; enable_optional?: unknown } | null;
  const all = validateStages(raw?.stages ?? [], file);
  const enabled = new Set([
    ...(opts.enableOptional ?? []).map((x) => String(x).trim()),
    ...(Array.isArray(raw?.enable_optional) ? raw!.enable_optional.map((x) => String(x).trim()) : []),
  ]);
  const stages = all.filter((s) => !s.optional || enabled.has(s.id));
  const disabledOptional = all.filter((s) => s.optional && !enabled.has(s.id));
  if (!stages.length) throw new Error(`${file}: no stages enabled (all stages are optional; enable one with optionalStages or --enable-stage)`);
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw?.vars ?? {})) {
    if (typeof v === "string" && /^[A-Za-z][A-Za-z0-9_]*$/.test(k)) vars[k] = v;
  }
  return { stages, disabledOptional, allStages: all, vars, path: file };
}

export function loadStages(pipelineDir: string): StageDef[] {
  return loadStageGraph(pipelineDir).stages;
}

/**
 * "🎬 Scene Director" for a stage that defines a persona, else the stage id.
 * The CLI keeps the id in its own column; this is only the human label.
 */
export function stageLabel(def: Pick<StageDef, "id" | "persona" | "icon"> | undefined): string {
  if (!def) return "";
  const persona = typeof def.persona === "string" ? def.persona.trim() : "";
  if (!persona) return def.id;
  const icon = typeof def.icon === "string" ? def.icon.trim() : "";
  return icon ? `${icon} ${persona}` : persona;
}

/** Directory of a stages file (for callers that resolved a file path). */
export function pipelineDirOfFile(pipelineDirOrFile: string): string {
  return stagesFileOf(pipelineDirOrFile) === pipelineDirOrFile && /\.ya?ml$/i.test(pipelineDirOrFile)
    ? dirname(pipelineDirOrFile)
    : pipelineDirOrFile;
}

export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? `{${k}}`);
}

export function fillAll(list: string[] | undefined, vars: Record<string, string>): string[] {
  return (list ?? []).map((t) => fill(t, vars));
}
