// Stage definitions come from stages.yaml (data), not code.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";

export interface StageDef {
  id: string;
  kind: "agent" | "panel" | "gate" | "tool";
  agent?: string;
  agents?: string[];
  config_key?: string;
  review_stage?: string | null;
  conditional?: string;
  tool?: string;
  tts_requests?: number;
  inputs: string[];
  outputs: string[];
  gates: string[];
  commands?: string[];
}

export function loadStages(pipelineDir: string): StageDef[] {
  const raw = yaml.load(readFileSync(join(pipelineDir, "stages.yaml"), "utf8")) as { stages: StageDef[] };
  if (!raw?.stages?.length) throw new Error("stages.yaml: no stages defined");
  return raw.stages.map((s) => ({ inputs: [], outputs: [], gates: [], ...s }));
}

export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (_m, k: string) => vars[k] ?? `{${k}}`);
}

export function fillAll(list: string[] | undefined, vars: Record<string, string>): string[] {
  return (list ?? []).map((t) => fill(t, vars));
}
