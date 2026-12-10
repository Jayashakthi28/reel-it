// Optional: read grades from an external model-router CLI, when one is configured.
//
// reel-it ships no router and needs none. If REEL_IT_ROUTER_CLI (or `routerCli` in
// the engine config) points at a CLI script with a `stats --json` command, the
// scorecard imports its grades as an EXTRA PRIOR for models that have little local
// evidence, and lists them in the report. Local records always win: they describe
// this channel's stages, gates and prompts, which no external grade can know.
//
// Expected shapes (tolerant on purpose — this adapter is optional):
//   { "models": [ { "model": "...", "role": "write", "score": 8.1, "samples": 4 } ] }
//   { "rows":   [ ... ] }  |  { "items": [ ... ] }  |  [ ... ]
//   { "models": { "model-id": { "role": "write", "score": 8.1 } } }
// `score` is 0-10 (1-5 scores are scaled x2). Rows without a model are ignored.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { canonical } from "../pipeline/models.ts";

const execFileP = promisify(execFile);

export interface ExternalGrade {
  model: string;
  role: string;
  /** 0-10, already scaled. */
  score: number;
  samples: number | null;
  source: string;
}

interface RawRow {
  model?: unknown;
  model_id?: unknown;
  id?: unknown;
  role?: unknown;
  score?: unknown;
  samples?: unknown;
  attempts?: unknown;
}

function modelOf(row: RawRow): string {
  const v = row.model ?? row.model_id ?? row.id;
  return typeof v === "string" ? v.trim() : "";
}

function scoreOf(row: RawRow): number | null {
  const n = typeof row.score === "number" ? row.score : typeof row.score === "string" ? Number(row.score) : NaN;
  if (!Number.isFinite(n)) return null;
  return n <= 5 ? n * 2 : n; // rubrics on a 1-5 scale become 1-10
}

/** Pull rows out of whatever envelope the router printed. */
export function parseExternalGrades(raw: unknown, source = "router"): ExternalGrade[] {
  const out: ExternalGrade[] = [];
  const visit = (row: RawRow): void => {
    const model = modelOf(row);
    const score = scoreOf(row);
    if (!model || score === null) return;
    const role = typeof row.role === "string" && row.role.trim() ? row.role.trim() : "*";
    const samplesRaw = row.samples ?? row.attempts;
    const samples = typeof samplesRaw === "number" && Number.isFinite(samplesRaw) ? samplesRaw : null;
    out.push({ model, role, score: Math.max(0, Math.min(10, score)), samples, source });
  };

  if (Array.isArray(raw)) {
    for (const row of raw) if (row && typeof row === "object") visit(row as RawRow);
    return out;
  }
  if (!raw || typeof raw !== "object") return out;
  const obj = raw as Record<string, unknown>;
  for (const key of ["models", "rows", "items", "grades"]) {
    const v = obj[key];
    if (Array.isArray(v)) {
      for (const row of v) if (row && typeof row === "object") visit(row as RawRow);
      return out;
    }
    if (v && typeof v === "object") {
      for (const [model, value] of Object.entries(v as Record<string, unknown>)) {
        if (value && typeof value === "object") visit({ ...(value as RawRow), model });
      }
      return out;
    }
  }
  return out;
}

/** Run `<routerCli> stats --json`. Returns [] on any failure: this is optional. */
export async function importRouterGrades(routerCli: string, timeoutMs = 30_000): Promise<ExternalGrade[]> {
  if (!routerCli) return [];
  try {
    const { stdout } = await execFileP("node", [routerCli, "stats", "--json"], { timeout: timeoutMs });
    return parseExternalGrades(JSON.parse(stdout), routerCli);
  } catch {
    return [];
  }
}

/**
 * Convert grades into priors keyed `${canonical}|${role}` (plus `|*`), on a 0..1
 * scale, for models with little local evidence. Highest score per key wins.
 */
export function externalPriors(grades: ExternalGrade[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const g of grades) {
    const key = `${canonical(g.model)}|${g.role}`;
    const prior = Math.max(0, Math.min(1, g.score / 10));
    const prev = out.get(key);
    if (prev === undefined || prior > prev) out.set(key, prior);
  }
  return out;
}
