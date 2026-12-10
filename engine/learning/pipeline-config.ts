// Engine config access for the learning loop. All launcher/model choices come
// from the shared engine config (see pipeline/config.ts), never hard-coded here.
import { coerceRoots, type EngineRoots } from "../pipeline/paths.ts";
import { loadEngineConfig, type EngineConfig } from "../pipeline/config.ts";

export type PipelineConfig = EngineConfig;

export function pipelineDirOf(roots: EngineRoots | string): string {
  const r = typeof roots === "string" ? coerceRoots({ projectRoot: roots, pluginRoot: roots }) : roots;
  return r.pipelineDir;
}

export function loadPipelineConfig(input: EngineRoots | string): PipelineConfig {
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  return loadEngineConfig(roots);
}

export { loadEngineConfig };
