// Model tryouts: run ONE stage on a FIXED practice fixture in a sandbox
// directory (never under content/reels/), score the result mechanically and
// with a proven judge model, record the grade with the router, and only then
// let a model earn its way onto a stage's proven list. Untested models never
// touch a real reel: a practice miss costs nothing but a log line.
//
// Fixture layout (pack data, supplied by the project):
//   packs/<pack>/tryouts/<stage>/manifest.json
//   packs/<pack>/tryouts/<stage>/rubric.md          (optional judge rubric)
//   packs/<pack>/tryouts/<stage>/files/<case>/...   (input/reference files)
//
// manifest.json shape:
//   { "stage": "S4a", "role": "write", "auto": true,
//     "outputs": ["story.md"],            // optional: graded outputs subset
//     "gates": true,                      // optional: run the stage shell gates
//     "limits": { "story.md": { "min_chars": 200, "max_lines": 400 } },
//     "cases": [ { "id": "case-a", "bad": false,
//                  "inputs":     { "concept.md": "files/case-a/concept.md" },
//                  "reference":  { "story.md":   "files/case-a/story.md" },
//                  "expected_verdict": "PASS" } ] }
// A case marked "bad" is a known-bad input a good reviewer must FAIL: a
// candidate verdict of PASS on it caps the score at 2.
import { execFile } from "node:child_process";
import {
  cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, appendFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import yaml from "js-yaml";
import type { EngineConfig } from "./config.ts";
import { isProviderError, ManualLaunchError, providerDownMinutes, RateLimitError, type Launcher } from "./launcher.ts";
import { canonical, loadAgentsConfig, sameModel, verdictToScore, type AgentsConfig } from "./models.ts";
import { packDirOf, resolveConfiguredDir, resolveWithinRoots, type EngineRoots } from "./paths.ts";
import { writePrompt } from "./prompt.ts";
import { fill, fillAll, loadStageGraph, type StageDef } from "./stages.ts";

const execFileP = promisify(execFile);

/** Creative/approval stages need three good practice runs before promotion. */
export const HIGH_RISK_STAGES = new Set(["S4a", "S4", "S4b", "S5", "S6", "S8", "S12"]);
export function promotionThreshold(stage: string): number {
  return HIGH_RISK_STAGES.has(stage) ? 3 : 2;
}

/** Preferred rotation order for `--auto` without a stage (low-risk first). */
export const AUTO_STAGE_ORDER = ["S12c", "S2b", "S4b", "S5", "S8", "S4a", "S4", "S6", "S12a", "S12"];

export interface TryoutCase {
  id: string;
  bad?: boolean;
  expected_verdict?: string;
  inputs?: Record<string, string>;
  reference?: Record<string, string>;
}
export interface TryoutManifest {
  stage: string;
  role?: string;
  auto?: boolean;
  outputs?: string[];
  gates?: boolean;
  judge_model?: string;
  limits?: Record<string, { min_chars?: number; max_chars?: number; min_lines?: number; max_lines?: number }>;
  cases: TryoutCase[];
}
export interface GateResult { name: string; ok: boolean; detail: string }
export interface TryoutRecord {
  date: string;
  model: string;
  stage: string;
  pack: string;
  case: string;
  outcome: "scored" | "provider-error" | "launch-error" | "judge-error" | "dry-run";
  score: number | null;
  judge: string | null;
  judge_score: number | null;
  reasons: string[];
  gates: GateResult[];
  gates_passed: boolean;
  candidate_verdict: string | null;
  duration_ms: number;
  sandbox: string;
  promoted?: boolean;
  banned?: boolean;
}
export interface BanEntry { model: string; stage: string; reason: string; score: number | null; at: string }
export interface TryoutBans { bans: Record<string, BanEntry[]> }

export function tryoutsJsonlPath(contentRoot: string): string { return join(contentRoot, "insights", "tryouts.jsonl"); }
export function tryoutSummaryPath(contentRoot: string): string { return join(contentRoot, "insights", "model-tryouts.md"); }
export function tryoutBansPath(contentRoot: string): string { return join(contentRoot, ".state", "tryout-bans.json"); }

function sanitize(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "model";
}
function hashStr(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h * 31) + s.charCodeAt(i)) >>> 0;
  return h;
}
function today(d = new Date()): string { return d.toISOString().slice(0, 10); }
function readText(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

/** Load packs/<pack>/tryouts/<stage>/manifest.json, or null when absent. */
export function loadTryoutManifest(fixtureDir: string): TryoutManifest | null {
  const text = readText(join(fixtureDir, "manifest.json"));
  if (!text) return null;
  const m = JSON.parse(text) as TryoutManifest;
  if (!Array.isArray(m.cases) || !m.cases.length) return null;
  return m;
}
export function tryoutFixtureDir(roots: EngineRoots, pack: string, stage: string): string {
  return join(packDirOf(roots, pack), "tryouts", stage);
}
/** Stages with a runnable fixture, in the preferred rotation order. */
export function listTryoutStages(roots: EngineRoots, pack: string): string[] {
  const base = join(packDirOf(roots, pack), "tryouts");
  if (!existsSync(base)) return [];
  const found = readdirSync(base, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .filter((stage) => {
      const m = loadTryoutManifest(join(base, stage));
      return !!m && m.auto !== false;
    });
  const rank = (s: string) => { const i = AUTO_STAGE_ORDER.indexOf(s); return i < 0 ? AUTO_STAGE_ORDER.length : i; };
  return found.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
/** Explicit case, else a deterministic rotation by model+stage (repeat runs spread over cases). */
export function selectCase(manifest: TryoutManifest, model: string, caseId?: string): TryoutCase {
  if (caseId) {
    const c = manifest.cases.find((x) => x.id === caseId);
    if (!c) throw new Error(`unknown tryout case "${caseId}" (have: ${manifest.cases.map((x) => x.id).join(", ")})`);
    return c;
  }
  if (manifest.cases.length === 1) return manifest.cases[0];
  return manifest.cases[hashStr(`${manifest.stage}:${model}`) % manifest.cases.length];
}

// ---------------------------------------------------------------------------
// Mechanical gates (deterministic tier of the score)
// ---------------------------------------------------------------------------

export function mechanicalGates(
  reelDir: string,
  outputsAbs: string[],
  limits: TryoutManifest["limits"] = {},
): GateResult[] {
  const out: GateResult[] = [];
  for (const p of outputsAbs) {
    const name = p.startsWith(reelDir) ? p.slice(reelDir.length + 1) : basename(p);
    const base = basename(p);
    if (!existsSync(p)) { out.push({ name: `${name}:exists`, ok: false, detail: "missing" }); continue; }
    const size = statSync(p).size;
    out.push({ name: `${name}:exists`, ok: size > 0, detail: size > 0 ? `${size} bytes` : "empty file" });
    if (size === 0) continue;
    if (base.endsWith(".json")) {
      try {
        const j = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
        out.push({ name: `${name}:json`, ok: true, detail: "valid JSON" });
        if (typeof j?.verdict === "string") {
          out.push({
            name: `${name}:verdict`, ok: ["PASS", "REVISE", "DROP"].includes(String(j.verdict).toUpperCase()),
            detail: `verdict ${String(j.verdict).toUpperCase()}`,
          });
        }
      } catch (e) {
        out.push({ name: `${name}:json`, ok: false, detail: e instanceof Error ? e.message.slice(0, 200) : "invalid JSON" });
      }
    }
    const lim = limits[base] ?? limits[name];
    if (lim) {
      const text = readText(p) ?? "";
      const lines = text ? text.split("\n").length : 0;
      const check = (label: string, ok: boolean, detail: string) =>
        out.push({ name: `${name}:${label}`, ok, detail });
      if (lim.min_chars !== undefined) check("min_chars", text.length >= lim.min_chars, `${text.length} chars < min ${lim.min_chars}`);
      if (lim.max_chars !== undefined) check("max_chars", text.length <= lim.max_chars, `${text.length} chars > max ${lim.max_chars}`);
      if (lim.min_lines !== undefined) check("min_lines", lines >= lim.min_lines, `${lines} lines < min ${lim.min_lines}`);
      if (lim.max_lines !== undefined) check("max_lines", lines <= lim.max_lines, `${lines} lines > max ${lim.max_lines}`);
    }
  }
  if (!out.length) out.push({ name: "outputs", ok: false, detail: "stage declares no outputs" });
  return out;
}

/** First verdict found in any JSON output (the candidate reviewer's call). */
export function candidateVerdict(outputsAbs: string[]): string | null {
  for (const p of outputsAbs) {
    if (!p.endsWith(".json")) continue;
    try {
      const j = JSON.parse(readFileSync(p, "utf8")) as { verdict?: unknown };
      if (typeof j.verdict === "string" && j.verdict.trim()) return j.verdict.trim().toUpperCase();
    } catch { /* keep scanning */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Judge (proven reviewer tier of the score)
// ---------------------------------------------------------------------------

export function parseJudgeOutput(text: string): { score: number; reasons: string[] } {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)?.[1] ?? text;
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("judge output has no JSON object");
  const j = JSON.parse(fenced.slice(start, end + 1)) as {
    score?: unknown; verdict?: unknown; scores?: Record<string, unknown>;
    reasons?: unknown; reason?: unknown; summary?: unknown; defects?: unknown;
  };
  let score: number;
  if (typeof j.score === "number" && Number.isFinite(j.score)) score = Math.round(j.score);
  else if (typeof j.verdict === "string") score = verdictToScore(j.verdict, (j.scores ?? null) as never);
  else throw new Error("judge output has no numeric score or verdict");
  const reasons: string[] = [];
  for (const src of [j.reasons, j.defects]) {
    if (Array.isArray(src)) for (const r of src) reasons.push(typeof r === "string" ? r : JSON.stringify(r));
  }
  if (typeof j.reason === "string") reasons.push(j.reason);
  if (typeof j.summary === "string") reasons.push(j.summary);
  return { score: Math.min(10, Math.max(1, score)), reasons: reasons.map((r) => r.trim()).filter(Boolean).slice(0, 12) };
}

function excerpt(path: string, cap = 6000): string {
  const t = readText(path);
  if (t === null) return "(missing)";
  return t.length > cap ? `${t.slice(0, cap)}\n... [truncated ${t.length - cap} chars]` : t;
}

/** Proven models for a stage from the agents config shapes projects actually use. */
export function provenModelsFromAgentsYaml(text: string | null, stage: string, cfgKey?: string): string[] {
  if (!text) return [];
  try {
    const raw = yaml.load(text) as Record<string, any> | null;
    const lists: unknown[] = [
      raw?.defaults?.quality_floor?.proven_models?.[stage],
      raw?.defaults?.proven_models?.[stage],
      cfgKey ? raw?.stages?.[cfgKey]?.proven_models : undefined,
    ];
    for (const l of lists) {
      if (Array.isArray(l) && l.length) return l.map(String).filter((m) => m && !m.startsWith("<"));
    }
  } catch { /* fall through */ }
  return [];
}

/** First proven-tier model from a different family than the candidate. */
export function chooseJudgeModel(opts: {
  explicit?: string; manifest?: TryoutManifest | null; agentsText?: string | null;
  agents?: AgentsConfig; stage: string; cfgKey?: string; candidate: string;
}): string | null {
  const cfg = opts.cfgKey ? opts.agents?.stages[opts.cfgKey] : undefined;
  const pool: string[] = [
    ...(opts.explicit ? [opts.explicit] : []),
    ...(opts.manifest?.judge_model ? [opts.manifest.judge_model] : []),
    ...provenModelsFromAgentsYaml(opts.agentsText ?? null, opts.stage, opts.cfgKey),
    ...(cfg?.reviewer ?? []),
    ...(cfg?.primary ? [cfg.primary] : []),
    ...(opts.agents?.defaults?.paid_fallback_for_any_stage ? [opts.agents.defaults.paid_fallback_for_any_stage] : []),
  ];
  return pool.find((m) => m && !m.startsWith("<") && !sameModel(m, opts.candidate)) ?? null;
}

// ---------------------------------------------------------------------------
// Records, bans, promotion, summary
// ---------------------------------------------------------------------------

export function readTryoutRecords(contentRoot: string): TryoutRecord[] {
  const text = readText(tryoutsJsonlPath(contentRoot));
  if (!text) return [];
  return text.split("\n").filter((l) => l.trim()).map((l) => {
    try { return JSON.parse(l) as TryoutRecord; } catch { return null; }
  }).filter((r): r is TryoutRecord => !!r);
}
export function appendTryoutRecord(contentRoot: string, record: TryoutRecord): void {
  const p = tryoutsJsonlPath(contentRoot);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, JSON.stringify(record) + "\n");
}
export function readTryoutBans(contentRoot: string, path = tryoutBansPath(contentRoot)): TryoutBans {
  const text = readText(path);
  if (!text) return { bans: {} };
  try {
    const j = JSON.parse(text) as TryoutBans | Record<string, BanEntry[]>;
    const bans = (j as TryoutBans).bans && typeof (j as TryoutBans).bans === "object"
      ? (j as TryoutBans).bans : (j as Record<string, BanEntry[]>);
    return { bans: bans && typeof bans === "object" ? bans : {} };
  } catch { return { bans: {} }; }
}
export function bannedModels(contentRoot: string, stage: string, path?: string): string[] {
  const load = path ? (() => { const t = readText(path); try { return t ? (JSON.parse(t) as TryoutBans).bans ?? {} : {}; } catch { return {}; } })() : readTryoutBans(contentRoot).bans;
  return (load[stage] ?? []).map((b) => b.model);
}
/** Write (merge) one ban entry; returns the updated bans object. */
export function writeTryoutBan(contentRoot: string, entry: BanEntry): TryoutBans {
  const path = tryoutBansPath(contentRoot);
  const all = readTryoutBans(contentRoot);
  const list = all.bans[entry.stage] ?? [];
  if (!list.some((b) => sameModel(b.model, entry.model))) list.push(entry);
  all.bans[entry.stage] = list;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(all, null, 2) + "\n");
  return all;
}

export interface PromotionDecision {
  eligible: boolean; runs: number; avg: number | null; gate_failures: number; threshold: number;
}
export function promotionDecision(records: TryoutRecord[], stage: string, model: string): PromotionDecision {
  const mine = records.filter((r) => r.stage === stage && sameModel(r.model, model) && r.outcome === "scored" && typeof r.score === "number");
  const scored = mine.map((r) => r.score as number);
  const avg = scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : null;
  const gate_failures = mine.filter((r) => !r.gates_passed).length;
  const threshold = promotionThreshold(stage);
  return {
    eligible: scored.length >= threshold && avg !== null && avg >= 7 && gate_failures === 0,
    runs: scored.length, avg: avg === null ? null : Math.round(avg * 100) / 100,
    gate_failures, threshold,
  };
}

/** Surgical append to `proven_models.<stage>` in an agents YAML file (comments survive). */
export function appendProvenModel(filePath: string, stage: string, model: string): boolean {
  const text = readText(filePath);
  if (text === null) return false;
  const lines = text.split("\n");
  const pmIdx = lines.findIndex((l) => /^\s*proven_models:\s*(#.*)?$/.test(l));
  if (pmIdx < 0) return false;
  const pmIndent = lines[pmIdx].match(/^\s*/)?.[0].length ?? 0;
  let stageIdx = -1; let stageIndent = -1; let firstStageIndent: number | null = null;
  for (let i = pmIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    const indent = l.match(/^\s*/)?.[0].length ?? 0;
    if (indent <= pmIndent) break;
    const m = l.match(/^(\s*)([A-Za-z0-9_-]+):\s*(\[\])?\s*(#.*)?$/);
    if (m) {
      if (firstStageIndent === null) firstStageIndent = indent;
      if (m[2] === stage && indent === (firstStageIndent ?? indent)) { stageIdx = i; stageIndent = indent; break; }
    }
  }
  if (stageIdx < 0) {
    if (firstStageIndent === null) return false;
    lines.splice(pmIdx + 1, 0, `${" ".repeat(firstStageIndent)}${stage}:`, `${" ".repeat(firstStageIndent + 2)}- ${model}`);
    writeFileSync(filePath, lines.join("\n"));
    return true;
  }
  // Already listed for THIS stage? (The same model may serve other stages.)
  for (let i = stageIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim() === `- ${model}`) return true;
    if (l.trim() && !l.trim().startsWith("- ") && !l.trim().startsWith("#")) break;
  }
  const keyLine = lines[stageIdx];
  const itemIndent = " ".repeat(stageIndent + 2);
  if (/:\s*\[\]\s*(#.*)?$/.test(keyLine)) {
    lines[stageIdx] = keyLine.replace(/:\s*\[\]/, ":");
    lines.splice(stageIdx + 1, 0, `${itemIndent}- ${model}`);
    writeFileSync(filePath, lines.join("\n"));
    return true;
  }
  // Insert after the last existing `- model` item of this stage block.
  let insertAt = stageIdx + 1;
  for (let i = stageIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (l.trim().startsWith("- ")) { insertAt = i + 1; continue; }
    if (l.trim() && !l.trim().startsWith("#")) break;
  }
  lines.splice(insertAt, 0, `${itemIndent}- ${model}`);
  writeFileSync(filePath, lines.join("\n"));
  return true;
}

export function renderTryoutSummary(records: TryoutRecord[], bans: TryoutBans): string {
  const bannedSet = new Set<string>();
  for (const [stage, list] of Object.entries(bans.bans)) for (const b of list) bannedSet.add(`${stage}:${canonical(b.model)}`);
  const byStage = new Map<string, TryoutRecord[]>();
  for (const r of records) byStage.set(r.stage, [...(byStage.get(r.stage) ?? []), r]);
  const lines: string[] = [
    "# Model tryouts", "",
    "Practice-task scores for candidate models, graded off the real reel path.",
    "Promoted = eligible for the stage proven list; On trial = keep testing; Banned = failed a gate twice or scored <= 3.",
    "",
  ];
  if (!byStage.size) lines.push("No tryout runs recorded yet.", "");
  for (const stage of [...byStage.keys()].sort()) {
    const recs = byStage.get(stage)!;
    lines.push(`## ${stage} (promote after ${promotionThreshold(stage)} good runs, avg >= 7, no gate failures)`, "");
    lines.push("| model | runs | avg score | gate failures | last | status |", "|---|---|---|---|---|---|");
    const models = [...new Set(recs.map((r) => r.model))].sort();
    for (const model of models) {
      const mine = recs.filter((r) => sameModel(r.model, model));
      const scored = mine.filter((r) => r.outcome === "scored" && typeof r.score === "number");
      const avg = scored.length ? (scored.reduce((a, b) => a + (b.score as number), 0) / scored.length).toFixed(1) : "-";
      const gf = scored.filter((r) => !r.gates_passed).length;
      const last = mine[mine.length - 1];
      const status = bannedSet.has(`${stage}:${canonical(model)}`) ? "banned"
        : promotionDecision(records, stage, model).eligible ? "promoted" : "on trial";
      lines.push(`| ${model} | ${scored.length} | ${avg} | ${gf} | ${last.date} ${last.score ?? last.outcome} | ${status} |`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
export function writeTryoutSummary(contentRoot: string, records?: TryoutRecord[]): void {
  const p = tryoutSummaryPath(contentRoot);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, renderTryoutSummary(records ?? readTryoutRecords(contentRoot), readTryoutBans(contentRoot)));
}

// ---------------------------------------------------------------------------
// Auto candidate selection (router models/stats, pure ranking is exported)
// ---------------------------------------------------------------------------

export interface RouterModelRow {
  model?: string; free?: boolean; excluded?: boolean; confidence?: string;
  intelligenceIndex?: number | null; quality?: number; score?: number; context?: number;
}
export function rankAutoCandidates(
  modelsRaw: unknown,
  statsRaw: unknown,
  opts: { stage: string; banned?: string[]; proven?: string[]; exclude?: string[]; limit: number },
): string[] {
  const rows: RouterModelRow[] = Array.isArray(modelsRaw)
    ? (modelsRaw as RouterModelRow[])
    : ((modelsRaw as { models?: RouterModelRow[] })?.models ?? []);
  const statRows: { model?: string; graded?: number; runs?: number }[] = Array.isArray(statsRaw)
    ? (statsRaw as never)
    : (((statsRaw as { models?: unknown[] })?.models ?? []) as never);
  const graded = new Map(statRows.map((s) => [canonical(String(s.model ?? "")), Number(s.graded ?? s.runs ?? 0)]));
  const banned = new Set(opts.banned ?? []);
  const proven = new Set((opts.proven ?? []).map(canonical));
  const exclude = new Set((opts.exclude ?? []).map(canonical));
  const eligible = rows.filter((m) => {
    const id = String(m.model ?? "").trim();
    if (!id || m.excluded) return false;
    if (m.free !== true) return false; // free tier only; contributor/training-data models stay eligible
    if (banned.has(id) || banned.has(canonical(id))) return false;
    if (proven.has(canonical(id)) || exclude.has(canonical(id))) return false;
    const underTried = m.confidence === "unrated" || !graded.has(canonical(id)) || (graded.get(canonical(id)) ?? 0) < 3;
    return underTried;
  });
  // Best public-benchmark evidence first: intelligence index, then quality, then context.
  eligible.sort((a, b) =>
    ((b.intelligenceIndex ?? -1) - (a.intelligenceIndex ?? -1))
    || ((b.quality ?? b.score ?? 0) - (a.quality ?? a.score ?? 0))
    || ((b.context ?? 0) - (a.context ?? 0)));
  return eligible.slice(0, Math.max(0, opts.limit)).map((m) => String(m.model));
}

// ---------------------------------------------------------------------------
// The trial itself
// ---------------------------------------------------------------------------

export interface TryoutDeps {
  launcher: Launcher;
  grade?: (g: { model: string; role: string; score: number; difficulty: string; note: string; stageKey?: string }) => Promise<void>;
  routerJson?: (args: string[]) => Promise<unknown>;
  routerText?: (args: string[]) => Promise<string>;
  now?: () => Date;
}
interface RouterExec { (args: string[]): Promise<string> }
function defaultRouterText(routerCli: string): RouterExec {
  return async (args) => {
    const { stdout } = await execFileP("node", [routerCli, ...args], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  };
}
/** Does the configured router CLI accept `<pack>:<stage>` on pick/feedback? */
export async function routerSupportsStageFlag(exec: RouterExec): Promise<boolean> {
  try {
    const text = `${await exec(["--help"]).catch(() => "")}\n${await exec(["pick", "--help"]).catch(() => "")}`;
    return /(^|\s)--stage\b/.test(text);
  } catch { return false; }
}

async function runShellGates(commands: string[], vars: Record<string, string>, cwd: string): Promise<GateResult[]> {
  const out: GateResult[] = [];
  for (const cmd of commands) {
    const filled = fill(cmd, vars);
    try {
      await execFileP("sh", ["-c", filled], { cwd, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 });
      out.push({ name: `gate:${filled.slice(0, 80)}`, ok: true, detail: "exit 0" });
    } catch (e) {
      const x = e as { stdout?: string; stderr?: string; message?: string };
      out.push({
        name: `gate:${filled.slice(0, 80)}`, ok: false,
        detail: `${x.stdout ?? ""}${x.stderr ?? ""}${x.message ?? e}`.trim().slice(0, 300),
      });
    }
  }
  return out;
}

export interface RunTryoutOpts {
  stage: string;
  model: string;
  pack: string;
  caseId?: string;
  judgeModel?: string;
  agent?: string;
  /** agents.yaml to append promotions to; omit/"" = never write it. */
  agentsPath?: string;
  promotion?: boolean;
  dryRun?: boolean;
}

export async function runOneTryout(
  deps: TryoutDeps & { roots: EngineRoots; config: EngineConfig },
  opts: RunTryoutOpts,
): Promise<TryoutRecord> {
  const { roots, config } = deps;
  const started = Date.now();
  const startedAt = deps.now?.() ?? new Date();
  const graph = loadStageGraph(roots.pipelineDir, { enableOptional: config.optionalStages });
  const defs = graph.allStages;
  const def: StageDef | undefined = defs.find((d) => d.id === opts.stage);
  if (!def) throw new Error(`unknown stage ${opts.stage}`);
  if (def.kind === "gate" || def.kind === "tool") throw new Error(`stage ${opts.stage} is kind ${def.kind}; tryouts run agent/panel stages`);
  const fixtureDir = tryoutFixtureDir(roots, opts.pack, opts.stage);
  const manifest = loadTryoutManifest(fixtureDir);
  if (!manifest) throw new Error(`no tryout fixture for stage ${opts.stage} (expected ${join(fixtureDir, "manifest.json")})`);
  const kase = selectCase(manifest, opts.model, opts.caseId);
  const agents = loadAgentsConfig(roots);
  const agentsPath = resolveAgentsPath(roots);
  const agentsText = agentsPath ? readText(agentsPath) : null;
  const agent = opts.agent
    ?? (def.kind === "panel" ? (manifest.outputs ? (def.agents ?? [])[0] : (def.agents ?? [])[0]) : def.agent);
  if (!agent) throw new Error(`stage ${opts.stage} names no agent`);
  const judge = chooseJudgeModel({
    explicit: opts.judgeModel, manifest, agentsText, agents,
    stage: opts.stage, cfgKey: def.config_key, candidate: opts.model,
  });

  const stamp = `${today(startedAt)}-${opts.stage}-${sanitize(opts.model.split("/").pop() ?? opts.model)}-${kase.id}`;
  let sandbox = join(roots.contentRoot, ".state", "tryouts", stamp);
  if (existsSync(sandbox)) sandbox = `${sandbox}-${Date.now()}`;
  const reelDir = join(sandbox, "reel");
  const refDir = join(sandbox, "reference");
  const base: TryoutRecord = {
    date: today(startedAt), model: opts.model, stage: opts.stage, pack: opts.pack, case: kase.id,
    outcome: "dry-run", score: null, judge: judge ?? null, judge_score: null, reasons: [],
    gates: [], gates_passed: false, candidate_verdict: null, duration_ms: 0, sandbox,
  };
  if (opts.dryRun) {
    base.reasons.push(
      `dry run: agent ${agent}, judge ${judge ?? "(none)"}, sandbox ${sandbox}`,
      `inputs: ${Object.keys(kase.inputs ?? {}).join(", ") || "(none)"}`,
    );
    return base;
  }
  if (!judge) throw new Error(`no proven judge model from a different family than ${opts.model} for ${opts.stage} (set --judge or proven_models in the agents config)`);
  mkdirSync(reelDir, { recursive: true });
  mkdirSync(refDir, { recursive: true });
  const copyMap = (map: Record<string, string> | undefined, into: string) => {
    for (const [rel, src] of Object.entries(map ?? {})) {
      const from = join(fixtureDir, src);
      if (!existsSync(from)) throw new Error(`fixture file missing: ${from}`);
      const to = join(into, rel);
      mkdirSync(dirname(to), { recursive: true });
      cpSync(from, to, { recursive: true });
    }
  };
  copyMap(kase.inputs, reelDir);
  copyMap(kase.reference, refDir);

  const packDir = packDirOf(roots, opts.pack);
  const vars: Record<string, string> = {
    reel: stamp, pack: opts.pack, reelDir, contentRoot: roots.contentRoot,
    projectRoot: roots.projectRoot, pluginRoot: roots.pluginRoot, repoRoot: roots.projectRoot,
    skillsDir: roots.skillsDir, packDir, concept: join(reelDir, "concept.md"),
    toolsDir: join(roots.pluginRoot, "tools"), ttsDir: join(roots.pluginRoot, "tools", "tts"),
    videoDir: join(roots.pluginRoot, "templates", "remotion-project"),
    engineDir: join(roots.pluginRoot, "engine"),
  };
  for (const [k, v] of Object.entries(graph.vars)) vars[k] = resolveConfiguredDir(v, roots.projectRoot, vars);
  for (const [k, v] of Object.entries(config.dirs ?? {})) vars[k] = resolveConfiguredDir(v, roots.projectRoot, vars);

  const resolveRel = (p: string, kind: "input" | "output") =>
    resolveWithinRoots(roots, reelDir, fill(p, vars), { kind, conceptPath: vars.concept, extraAllowed: [reelDir, refDir, sandbox] });
  const inputPaths = fillAll(def.inputs, vars).map((i) => {
    try { return resolveRel(i, "input"); } catch { return resolve(reelDir, i); }
  });
  let outputSpecs = manifest.outputs ?? def.outputs;
  if (!manifest.outputs && def.kind === "panel") {
    outputSpecs = def.outputs.filter((o) => o.endsWith(`${agent}.json`) || (agent === "review-listener" && o.endsWith("comprehension.md")));
  }
  const outputsAbs = outputSpecs.map((o) => {
    try { return resolveRel(o, "output"); } catch { return resolve(reelDir, fill(o, vars)); }
  });

  const promptPath = writePrompt({
    roots, skillsDir: roots.skillsDir, packDir, pack: opts.pack, reelId: stamp,
    stageId: def.id, agent, round: 1, model: opts.model, inputs: inputPaths, outputs: outputsAbs,
    feedback: null, includeGolden: def.include_golden, acceptanceFromPack: def.acceptance_from_pack,
    inlineCap: config.inlineCap, maxPromptChars: config.maxPromptChars,
  }, reelDir);
  const promptText = readFileSync(promptPath, "utf8");

  const record: TryoutRecord = { ...base, outcome: "judge-error" };
  let launchError: string | null = null;
  try {
    await deps.launcher.launch({
      stageId: def.id, agent, round: 1, model: opts.model, name: `${stamp} ${def.id} tryout`,
      promptText, promptPath, reelDir, cwd: roots.projectRoot, outputs: outputsAbs,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    record.duration_ms = Date.now() - started;
    const written = outputsAbs.filter((p) => existsSync(p)).length;
    // Unscored class (same treatment as a provider error): the candidate never
    // got to write anything — quota/rate-limit, an instant death (DEGRADED,
    // "ended in error" within seconds), a manual-launcher stop, or any other
    // launch failure with zero outputs written. That is a harness/provider
    // problem, not evidence about the model's work: no judge, no score, no
    // router feedback, no ban. A failure AFTER partial outputs exist is graded
    // below (gates + judge see the partial work).
    const providerish = e instanceof RateLimitError || isProviderError(msg) || /degraded/i.test(msg);
    if (providerish || written === 0) {
      record.outcome = providerish ? "provider-error" : "launch-error";
      const lines = msg.split("\n").map((l) => l.trim()).filter(Boolean);
      const pick = lines.find((l) => /rate.?limit|quota|usage limit|unavailable|overloaded|too many requests|429|degraded/i.test(l)) ?? lines[lines.length - 1] ?? msg;
      const instant = record.duration_ms < 10_000 ? " (instant death, no outputs written)" : " (no outputs written)";
      record.reasons = [
        `${record.outcome === "provider-error" ? "provider error" : "launch failure"}: ${pick.slice(0, 300)}${e instanceof ManualLaunchError ? " (manual launcher: prompt prepared, nothing run)" : instant} — unscored`,
      ];
      record.gates = [{ name: "provider", ok: false, detail: `${record.outcome} (not scored)` }];
      return record;
    }
    // Partial work exists: fall through to the mechanical gates and judge so
    // the partial outputs are graded on what they actually contain.
    launchError = msg.split("\n").find((l) => l.trim())?.slice(0, 300) ?? msg;
    record.reasons = [`candidate launch failed after writing ${written} output(s): ${launchError}`];
  }

  const gates = mechanicalGates(reelDir, outputsAbs, manifest.limits);
  if (manifest.gates !== false && def.gates?.length && !deps.launcher.isFake) {
    gates.push(...await runShellGates(fillAll(def.gates, vars), vars, roots.projectRoot));
  }
  record.gates = gates;
  record.gates_passed = gates.length > 0 && gates.every((g) => g.ok);
  record.candidate_verdict = candidateVerdict(outputsAbs);

  // Judge tier: proven model, different family, sees candidate vs reference.
  const rubricFile = readText(join(fixtureDir, "rubric.md"))
    ?? readText(join(roots.skillsDir, agent, "references", "rubric.md"))
    ?? readText(join(roots.skillsDir, agent, "rubric.md"));
  const judgePath = join(sandbox, "judge.json");
  const refText = Object.keys(kase.reference ?? {}).map((rel) => `### reference ${rel}\n${excerpt(join(refDir, rel))}`).join("\n\n") || "(no reference files)";
  const candText = outputsAbs.map((p) => `### candidate ${p.startsWith(reelDir) ? p.slice(reelDir.length + 1) : basename(p)}\n${excerpt(p)}`).join("\n\n");
  const judgePrompt = [
    `# Tryout judge: stage ${def.id} (${agent})`,
    `Grade the CANDIDATE output against the REFERENCE (accepted output from a proven model) and the rubric.`,
    `Score 1-10 (6 = acceptable, 8 = matches the reference, 10 = better than the reference). Judge only what is below.`,
    def.checks?.length ? `\n## Stage checks\n${def.checks.map((c) => `- ${c}`).join("\n")}` : "",
    rubricFile ? `\n## Rubric\n${rubricFile.slice(0, 12000)}` : "",
    kase.bad ? `\n## Known-bad case\nThis input is KNOWN BAD (rejected writing). A good reviewer must FAIL it (REVISE or DROP). PASS here is a failure. Expected: ${kase.expected_verdict ?? "REVISE/DROP"}.` : "",
    launchError ? `\n## Candidate launch failure\nThe candidate run ended with an error before/while writing outputs: ${launchError}. Missing outputs score at the bottom.\n` : "",
    `## Candidate outputs\n${candText}`,
    `## Reference outputs\n${refText}`,
    `Write ONLY this JSON object to ${judgePath} (no prose, no markdown fence):`,
    `{"score": <1-10>, "reasons": ["<short reason>", ...]}`,
  ].filter(Boolean).join("\n");
  try {
    await deps.launcher.launch({
      stageId: def.id, agent: "tryout-judge", round: 1, model: judge, name: `${stamp} ${def.id} judge`,
      promptText: judgePrompt, promptPath: judgePath, reelDir: sandbox, cwd: roots.projectRoot, outputs: [judgePath],
    });
    const judged = parseJudgeOutput(readFileSync(judgePath, "utf8"));
    record.judge_score = judged.score;
    record.reasons = [...record.reasons, ...judged.reasons];
    let score = judged.score;
    if (!record.gates_passed) { score = Math.min(score, 3); record.reasons.push(`mechanical gates failed (${gates.filter((g) => !g.ok).map((g) => g.name).join(", ")}); score capped at 3`); }
    if (kase.bad && record.candidate_verdict === "PASS") {
      score = 2;
      record.reasons.push("known-bad case PASSED by the candidate reviewer; capped at 2");
    }
    record.score = score;
    record.outcome = "scored";
  } catch (e) {
    record.reasons = [...record.reasons, `judge failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`];
  }
  record.duration_ms = Date.now() - started;
  return record;
}

function resolveAgentsPath(roots: EngineRoots): string | null {
  const preferred = join(roots.projectRoot, "config", "agents.yaml");
  if (existsSync(preferred)) return preferred;
  const any = roots.agentsConfigPath ?? null;
  return any && existsSync(any) ? any : null;
}

/** Persist one trial: record, summary, router feedback, ban/promotion bookkeeping. */
export async function persistTryout(
  roots: EngineRoots,
  record: TryoutRecord,
  deps: { grade?: TryoutDeps["grade"]; role?: string; stageKey?: string; agentsPath?: string | null; promote?: boolean },
): Promise<TryoutRecord> {
  appendTryoutRecord(roots.contentRoot, record);
  const records = readTryoutRecords(roots.contentRoot);
  const out = { ...record };
  if (record.outcome === "scored" && typeof record.score === "number") {
    if (deps.grade) {
      try {
        await deps.grade({
          model: record.model, role: deps.role ?? "general", score: record.score,
          difficulty: "standard",
          note: `tryout ${record.stage}: ${record.case} score ${record.score} judge ${record.judge ?? "?"} gates ${record.gates_passed ? "pass" : "fail"}`,
          stageKey: deps.stageKey,
        });
      } catch { /* grading must never break recording */ }
    }
    const lowScore = record.score <= 3;
    const gateFails = records.filter((r) => r.stage === record.stage && sameModel(r.model, record.model) && r.outcome === "scored" && !r.gates_passed).length;
    if (lowScore || gateFails >= 2) {
      writeTryoutBan(roots.contentRoot, {
        model: record.model, stage: record.stage,
        reason: lowScore ? `tryout score ${record.score} <= 3` : `mechanical gates failed ${gateFails} times`,
        score: record.score, at: new Date().toISOString(),
      });
      out.banned = true;
    }
    if (deps.promote !== false && deps.agentsPath) {
      const decision = promotionDecision(records, record.stage, record.model);
      if (decision.eligible && appendProvenModel(deps.agentsPath, record.stage, record.model)) out.promoted = true;
    }
  }
  writeTryoutSummary(roots.contentRoot, records);
  return out;
}

export interface RunTryoutsOpts {
  pack: string;
  stage?: string;
  model?: string;
  auto?: number;
  caseId?: string;
  judgeModel?: string;
  agent?: string;
  maxTrials?: number;
  dryRun?: boolean;
  promote?: boolean;
}

/** Run explicit trials or `--auto N` trials; stops the whole batch on a provider error. */
export async function runTryouts(
  deps: TryoutDeps & { roots: EngineRoots; config: EngineConfig },
  opts: RunTryoutsOpts,
): Promise<TryoutRecord[]> {
  const { roots, config } = deps;
  const routerExec: RouterExec = deps.routerText ?? (config.routerCli ? defaultRouterText(config.routerCli) : async () => { throw new Error("no router CLI configured"); });
  const stageFlag = config.routerCli ? await routerSupportsStageFlag(routerExec).catch(() => false) : false;
  const graph = loadStageGraph(roots.pipelineDir, { enableOptional: config.optionalStages });
  const agentsPath = resolveAgentsPath(roots);
  const records: TryoutRecord[] = [];

  const grade: TryoutDeps["grade"] = deps.grade ?? (async (g) => {
    if (!config.routerCli) return;
    const args = ["feedback", g.model, "--role", g.role, "--score", String(g.score), "--difficulty", g.difficulty, "--note", g.note];
    if (g.stageKey && stageFlag) args.push("--stage", g.stageKey);
    await routerExec(args);
  });

  const doOne = async (stage: string, model: string): Promise<TryoutRecord> => {
    const def = graph.allStages.find((d) => d.id === stage);
    const role = (def?.config_key && loadAgentsConfig(roots).stages[def.config_key]?.router_role) || "general";
    const agentsText = agentsPath ? readText(agentsPath) : null;
    const judge = chooseJudgeModel({
      explicit: opts.judgeModel, manifest: loadTryoutManifest(tryoutFixtureDir(roots, opts.pack, stage)),
      agentsText, agents: loadAgentsConfig(roots), stage, cfgKey: def?.config_key, candidate: model,
    });
    const rec = await runOneTryout(deps, {
      stage, model, pack: opts.pack, caseId: opts.caseId, judgeModel: judge ?? undefined,
      agent: opts.agent, agentsPath, dryRun: opts.dryRun,
    });
    if (opts.dryRun || rec.outcome === "dry-run") return rec;
    if ((rec.outcome === "provider-error" || rec.outcome === "launch-error") && config.routerCli) {
      try { await routerExec(["health", "down", model, "--minutes", String(providerDownMinutes(rec.reasons.join(" "))), "--note", `tryout ${stage} provider error`]); } catch { /* best effort */ }
    }
    return persistTryout(roots, rec, {
      grade, role, stageKey: stageFlag ? `${opts.pack}:${stage}` : undefined,
      agentsPath, promote: opts.promote,
    });
  };

  if (!opts.auto) {
    if (!opts.stage || !opts.model) throw new Error("tryout needs --stage and --model, or --auto N");
    return [await doOne(opts.stage, opts.model)];
  }

  const wanted = Math.max(1, opts.auto);
  const cap = Math.min(opts.maxTrials ?? wanted, wanted);
  const stages = opts.stage ? [opts.stage] : listTryoutStages(roots, opts.pack);
  if (!stages.length) throw new Error(`no tryout fixtures under ${join(packDirOf(roots, opts.pack), "tryouts")} (build packs/<pack>/tryouts/<stage>/manifest.json first)`);
  // Nightly rotation: no-stage auto starts at a different stage each day.
  const dayIdx = Math.floor((deps.now?.() ?? new Date()).getTime() / 86_400_000) % stages.length;
  const rotated = stages.map((_, i) => stages[(dayIdx + i) % stages.length]);

  let modelsRaw: unknown = null; let statsRaw: unknown = null;
  if (!opts.dryRun || true) {
    try { modelsRaw = JSON.parse(await routerExec(["models", "--json"])); } catch { modelsRaw = null; }
    try { statsRaw = JSON.parse(await routerExec(["stats", "--json"])); } catch { statsRaw = null; }
  }
  if (!modelsRaw && !deps.routerJson) throw new Error("--auto needs a router CLI (config routerCli / --router-cli) to list free models");

  const nextForStage = new Map<string, string[]>();
  const candidatesFor = (stage: string): string[] => {
    if (!nextForStage.has(stage)) {
      const agentsText = agentsPath ? readText(agentsPath) : null;
      const def = graph.allStages.find((d) => d.id === stage);
      nextForStage.set(stage, rankAutoCandidates(modelsRaw, statsRaw, {
        stage,
        banned: bannedModels(roots.contentRoot, stage),
        proven: provenModelsFromAgentsYaml(agentsText, stage, def?.config_key),
        limit: 50,
      }));
    }
    return nextForStage.get(stage)!;
  };

  let stopped = false;
  while (records.length < cap && !stopped) {
    let progressed = false;
    for (const stage of rotated) {
      if (records.length >= cap || stopped) break;
      const pool = candidatesFor(stage);
      const usedHere = new Set(records.filter((r) => r.stage === stage).map((r) => canonical(r.model)));
      const model = pool.find((m) => !usedHere.has(canonical(m)));
      if (!model) continue;
      progressed = true;
      const rec = await doOne(stage, model);
      records.push(rec);
      if (rec.outcome === "provider-error" || rec.outcome === "launch-error") stopped = true; // quota/provider: stop early, resume tomorrow
    }
    if (!progressed) break;
  }
  return records;
}
