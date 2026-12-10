// S17 Regression eval.
//
//   node --experimental-strip-types engine/learning/regress.ts <proposal-id|--baseline> [--pack <name>]
//
// For each golden case in the pack's golden set (path from the pack, see
// golden.ts), run the agent under test via the configured engine launcher with
// (a) CURRENT lessons (--baseline) or (b) the proposed edit from the proposal
// applied to a TEMP copy of the target lessons file. The real lessons file is
// never edited. Output: <contentRoot>/learning/regress-<id>.json + table.
//
// Pass rules:
//   known-bad: verdict FAIL + still fails on its named axis; a known-bad that starts
//              PASSING blocks promotion.
//   known-good: verdict PASS + expected min_scores met + no score drops more than 1
//              point on any score vs the baseline run (regress-baseline.json, when present).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { loadEngineConfig, normalizeEngineConfig } from "../pipeline/config.ts";
import type { Launcher } from "../pipeline/launcher.ts";
import { coerceRoots, packDirOf, resolveAgentsConfigPath, resolveLogicalPath, type EngineRoots } from "../pipeline/paths.ts";
import { reelDirOf, saveState, initState } from "../pipeline/state.ts";
import { writePrompt } from "../pipeline/prompt.ts";
import { slugify } from "./util.ts";
import { goldenFileFor, loadGoldenCases, resolveGoldenInput, type GoldenCase } from "./golden.ts";
import { applyProposal, findProposal, validateProposal, type Proposal } from "./proposals.ts";
import { modelForAgent } from "./distill.ts";
import { createLauncher } from "../pipeline/runtime.ts";
import {
  flagString, inferPack, learningDirOf, listPacks, parseArgs, rootsFromFlags, today, writeFile,
} from "./util.ts";

export const REGRESS_STAGE = "S17";

export interface ReviewJson {
  verdict?: string;
  scores?: Record<string, unknown>;
  defects?: unknown[];
  line_fixes?: unknown[];
  summary?: string;
  [k: string]: unknown;
}

export interface CaseResult {
  id: string;
  kind: GoldenCase["kind"];
  agent: string;
  input: string;
  verdict: string;                 // PASS / REVISE / DROP / FAIL / (missing)
  scores: Record<string, number>;
  expected: GoldenCase["expect"];
  ok: boolean;
  failures: string[];              // reasons this case is not green
  failedOn: string[];              // axes a known-bad case failed on (as detectable)
  baselineScores?: Record<string, number>;
  review?: ReviewJson | null;
  note?: string;
  pack?: string;                   // multi-pack (scope=core) runs
}

export interface RegressReport {
  id: string;
  created_at: string;
  pack: string;
  baseline: boolean;
  proposal?: Proposal;
  lessonsFile?: string;            // temp copy location note; real file untouched
  cases: CaseResult[];
  allGreen: boolean;
  packs?: string[];                // multi-pack (scope=core) runs
}

// ---------- verdict + score parsing ----------

export function numericScores(v: unknown): Record<string, number> {
  if (!v || typeof v !== "object") return {};
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
  }
  return out;
}

export function verdictOf(review: ReviewJson | null): string {
  const v = review?.verdict; return typeof v === "string" && v.trim() ? v.trim().toUpperCase() : "(missing)";
}
export function isPass(review: ReviewJson | null): boolean { return verdictOf(review) === "PASS"; }

// ---------- known-bad axis attribution ----------

function normKey(s: string): string { return s.toLowerCase().replace(/[\s-]+/g, "_"); }

const AXIS_ALIASES: Record<string, string[]> = {
  register: ["register", "register_violation", "register_violations", "formal register", "formal", "written register", "register_fidelity", "spoken register"],
  understanding: ["understanding", "comprehension", "confusion", "unclear", "incomprehensible", "incoherent", "retelling", "who/where/when", "not clear", "cannot tell", "can't tell"],
  incoherent: ["incoherent", "incomprehensible", "unclear", "confusion", "comprehension", "understanding"],
  formal: ["formal", "register", "register_violation", "written register", "register_violations"],
  interest: ["interest", "boredom", "scroll", "scroll_away", "retention", "dead spot", "dead_spot", "sagging"],
  usefulness: ["usefulness", "useful", "nothing new", "wasted time", "wasting time", "new_facts", "nothing learned", "no new facts", "unexplained practice"],
  new_facts: ["new_facts", "nothing new", "no new facts", "new facts", "nothing learned"],
  unexplained_practices: ["unexplained_practices", "unexplained practice", "unexplained practices", "practice without its reason", "practice shown without its reason", "missing reason", "why not explained"],
  why: ["why", "unexplained practice", "practice without its reason", "reason missing", "no reason"],
  props: ["props", "prop", "missing prop", "not on screen", "object not shown"],
  facts: ["facts", "fact-compliance", "fact compliance", "invented", "unsupported claim", "claim not supported"],
};

const AXIS_MIN: Record<string, number> = {
  understanding: 8, interest: 7, usefulness: 7, new_facts: 2, register: 7, register_fidelity: 7,
};

function aliasesFor(axis: string): string[] {
  const key = normKey(axis);
  const extra = AXIS_ALIASES[key] ?? [];
  return [key.replace(/_/g, " "), key, ...extra].map((a) => a.toLowerCase());
}

function failureText(review: ReviewJson): string {
  const parts: string[] = [typeof review.summary === "string" ? review.summary : ""];
  for (const d of Array.isArray(review.defects) ? review.defects : []) {
    if (typeof d === "string") parts.push(d);
    else if (d && typeof d === "object") {
      const o = d as Record<string, unknown>;
      for (const k of ["message", "evidence", "location", "id", "owning_stage", "severity"]) {
        if (typeof o[k] === "string") parts.push(o[k] as string);
      }
    }
  }
  for (const f of Array.isArray(review.line_fixes) ? review.line_fixes : []) {
    if (typeof f === "string") parts.push(f);
    else if (f && typeof f === "object") {
      const o = f as Record<string, unknown>;
      for (const k of ["reason", "current", "replacement", "line_ref"]) {
        if (typeof o[k] === "string") parts.push(o[k] as string);
      }
    }
  }
  return parts.join("\n").toLowerCase();
}

/** True when a failed verdict is attributable to `axis`. */
export function failedOnAxis(review: ReviewJson | null, axis: string): boolean {
  if (!review) return false;
  if (isPass(review)) return false;   // known-bad starts passing; NOT failed on axis
  const key = normKey(axis);
  const scores = numericScores(review.scores);

  // explicit violation / failure counters, e.g. register_violations, understanding_missed
  for (const k of Object.keys(scores)) {
    const nk = normKey(k);
    const v = scores[k];
    if (v > 0 && (nk === `${key}_violations` || nk === `${key}_violation` || nk === `${key}_count`
      || nk === `${key}_missed` || nk === `${key}_failed` || nk === `missed_${key}` || nk === `failed_${key}`
      || nk === `unexplained_${key}` || nk.endsWith(`_${key}_violations`))) return true;
  }
  // `register_violations` etc. under common naming
  if (key === "register" && (scores["register_violations"] ?? 0) > 0) return true;
  if (key === "understanding" && (scores["confusions"] ?? scores["confusion_count"] ?? scores["who_where_when_confusions"] ?? 0) > 0) return true;
  if (key === "unexplained_practices" && (scores["unexplained_practices"] ?? scores["unexplained_practice_count"] ?? 0) > 0) return true;

  // numeric score on the axis, below its usual passing floor
  if (typeof scores[key] === "number") {
    const min = AXIS_MIN[key] ?? AXIS_MIN[normKey(axis)] ?? 7;
    if (scores[key] < min) return true;
  }

  // textual evidence in defects / fixes / summary
  const text = failureText(review);
  return aliasesFor(axis).some((a) => text.includes(a));
}

/** Axes that a failed review appears to fail on (best-effort scan over known axes). */
function detectedFailedAxes(review: ReviewJson | null): string[] {
  if (!review || isPass(review)) return [];
  const axes = ["understanding", "interest", "usefulness", "register", "new_facts", "unexplained_practices", "incoherent", "formal", "props", "facts", "why"];
  return axes.filter((a) => failedOnAxis(review, a));
}

// ---------- known-good evaluation ----------

function evaluateKnownGood(c: GoldenCase, review: ReviewJson | null, baselineScores?: Record<string, number>): { ok: boolean; failures: string[] } {
  const failures: string[] = [];
  if (!review) return { ok: false, failures: ["no review.json produced / unparseable"] };
  if (!isPass(review)) failures.push(`verdict=${verdictOf(review)}; known-good must keep PASS`);
  const scores = numericScores(review.scores);

  // expected min scores (golden case: PASS with min scores)
  for (const [k, min] of Object.entries(c.expect.min_scores ?? {})) {
    const actual = scores[k];
    if (typeof actual !== "number") failures.push(`score "${k}" missing; min ${min}`);
    else if (actual < min) failures.push(`score "${k}"=${actual} < min ${min}`);
  }

  // no drop more than 1 point on any score vs baseline
  if (baselineScores) {
    const allKeys = new Set([...Object.keys(baselineScores), ...Object.keys(scores)]);
    for (const k of [...allKeys].sort()) {
      const before = baselineScores[k];
      if (typeof before !== "number") continue;   // new score key added; nothing to drop from
      const after = scores[k];
      if (typeof after !== "number") { failures.push(`score "${k}" missing; baseline ${before}`); continue; }
      if (after < before - 1) failures.push(`score "${k}" dropped ${(before - after).toFixed(2)} (${before} -> ${after}); max drop is 1`);
    }
  }
  return { ok: failures.length === 0, failures };
}

function evaluateKnownBad(c: GoldenCase, review: ReviewJson | null): { ok: boolean; failures: string[]; failedOn: string[] } {
  const failures: string[] = [];
  const failedOn = detectedFailedAxes(review);
  const axis = c.expect.fail_on ?? "";
  if (!review) return { ok: false, failures: ["no review.json produced / unparseable"], failedOn };
  if (isPass(review)) {
    failures.push(`known-bad case PASSED; it must still FAIL on axis "${axis}"`);
    return { ok: false, failures, failedOn };
  }
  if (axis && !failedOnAxis(review, axis)) {
    failures.push(`verdict=${verdictOf(review)} but no evidence it failed on axis "${axis}"`);
  }
  return { ok: failures.length === 0, failures, failedOn };
}

// ---------- shadow repo ----------

function shadowRootsOf(tmp: string): EngineRoots {
  return coerceRoots({ pluginRoot: tmp, projectRoot: tmp, skillsDir: join(tmp, "skills"), packsDir: join(tmp, "packs") });
}

function makeShadowRepo(roots: EngineRoots, proposal: Proposal, pack?: string | null): string {
  const tmp = mkdtempSync(join(tmpdir(), "regress-repo-"));
  const filter = (src: string): boolean => !src.includes("node_modules") && !src.includes(".git") && !basename(src).startsWith(".env");
  if (existsSync(roots.skillsDir)) cpSync(roots.skillsDir, join(tmp, "skills"), { recursive: true, filter });
  if (existsSync(roots.packsDir)) cpSync(roots.packsDir, join(tmp, "packs"), { recursive: true, filter });
  // Legacy single-root layout: also copy core/agents so old targets still resolve.
  const legacyCore = join(roots.projectRoot, "core");
  if (existsSync(legacyCore) && !existsSync(join(tmp, "skills"))) {
    cpSync(legacyCore, join(tmp, "core"), { recursive: true, filter });
  }
  // Bundled-plugin pack fallback: make sure the active pack is present in the shadow.
  if (pack) {
    const realPackDir = packDirOf(roots, pack);
    const shadowPackDir = join(tmp, "packs", pack);
    if (existsSync(realPackDir) && !existsSync(shadowPackDir)) {
      cpSync(realPackDir, shadowPackDir, { recursive: true, filter });
    }
  }
  // Copy the resolved agents config so the shadow is self-describing.
  try {
    const agentsPath = resolveAgentsConfigPath(roots);
    if (existsSync(agentsPath)) {
      mkdirSync(join(tmp, "config"), { recursive: true });
      writeFileSync(join(tmp, "config", "agents.yaml"), readFileSync(agentsPath, "utf8"));
    }
  } catch { /* config is optional in the shadow */ }

  // apply proposal to a temp copy of the target lessons file; real file untouched
  const realTarget = resolveLogicalPath(roots, proposal.target);
  if (!existsSync(realTarget)) throw new Error(`proposal target file not found: ${proposal.target}`);
  const shadowTarget = resolveLogicalPath(shadowRootsOf(tmp), proposal.target);
  mkdirSync(join(shadowTarget, ".."), { recursive: true });
  const original = readFileSync(realTarget, "utf8");
  writeFileSync(shadowTarget, applyProposal(original, proposal));
  return tmp;
}

// ---------- case runner ----------

async function runCase(opts: {
  roots: EngineRoots;      // real roots (golden inputs resolved against them)
  agentRoots: EngineRoots; // roots used for prompt composition (real or shadow copy)
  pack: string;
  c: GoldenCase;
  launcher: Launcher;
}): Promise<{ review: ReviewJson | null; rawOutputs: string[] }> {
  const { roots, agentRoots, pack, c, launcher } = opts;
  const reelId = `learning-${slugify(c.id)}`.slice(0, 60);
  const contentRoot = mkdtempSync(join(tmpdir(), `regress-${slugify(c.id)}-content-`));
  const reelDir = reelDirOf(contentRoot, reelId);
  const inputAbs = resolveGoldenInput(roots, pack, c.input);
  // reuse pipeline state code
  saveState(contentRoot, initState({ pack, reelId, conceptPath: inputAbs, contentRoot, stageOrder: [] }));

  const reviewsDir = join(reelDir, "reviews");
  const reviewPath = join(reviewsDir, `${c.agent}.json`);
  const outputs = [reviewPath];
  // review-listener also writes comprehension.md in production; verdict comes from reviews/<agent>.json
  if (c.agent === "review-listener") outputs.push(join(reelDir, "comprehension.md"));

  let review: ReviewJson | null = null;
  try {
    const model = modelForAgent(roots, c.agent, true);
    const promptPath = writePrompt({
      roots: agentRoots, skillsDir: agentRoots.skillsDir, packDir: packDirOf(agentRoots, pack),
      pack, reelId, stageId: REGRESS_STAGE, agent: c.agent, round: 1,
      model, inputs: [inputAbs], outputs, feedback: null,
    }, reelDir);
    const promptText = readFileSync(promptPath, "utf8");
    await launcher.launch({
      stageId: REGRESS_STAGE, agent: c.agent, round: 1, model,
      name: `${reelId} ${REGRESS_STAGE} r1`, promptText, promptPath, reelDir,
      cwd: agentRoots.projectRoot, outputs,
    });
    if (existsSync(reviewPath)) {
      try { review = JSON.parse(readFileSync(reviewPath, "utf8")) as ReviewJson; } catch { review = null; }
    }
    return { review, rawOutputs: outputs };
  } finally {
    // best-effort cleanup of the temp reel dir
    try { rmSync(contentRoot, { recursive: true, force: true }); } catch { /* noop */ }
  }
}

// ---------- baseline ----------

function baselinePath(learningDir: string): string { return join(learningDir, "regress-baseline.json"); }

function loadBaselineScores(learningDir: string): Map<string, Record<string, number>> {
  const map = new Map<string, Record<string, number>>();
  const p = baselinePath(learningDir);
  if (!existsSync(p)) return map;
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as RegressReport;
    for (const c of raw.cases ?? []) {
      if (!c.scores) continue;
      const scores = numericScores(c.scores);
      map.set(c.id, scores);
      if (c.pack) {
        // multi-pack baseline: combined ids are `<pack>:<case>`; keys are per pack
        const rawId = c.id.startsWith(`${c.pack}:`) ? c.id.slice(c.pack.length + 1) : c.id;
        map.set(`${c.pack}:${rawId}`, scores);
        if (!map.has(rawId)) map.set(rawId, scores);
      }
    }
  } catch { /* no baseline */ }
  return map;
}

// ---------- main ----------

export interface RegressOpts {
  roots?: EngineRoots;
  /** Legacy unified root (= both roots). */
  repoRoot?: string;
  projectRoot?: string;
  pluginRoot?: string;
  contentRoot?: string;
  skillsDir?: string;
  id: string;             // proposal id or "baseline"
  pack?: string | null;
  baseline?: boolean;     // --baseline flag
  learningDir?: string;
  date?: string;
  /** also run proposal vs baseline comparison; defaults to reading regress-baseline.json */
  baselineScores?: Map<string, Record<string, number>>;
  /** internal: recursion guard for multi-pack fan-out */
  _skipFanout?: boolean;
}

export async function runRegress(opts: RegressOpts, launcher?: Launcher): Promise<RegressReport> {
  const roots: EngineRoots = opts.roots ?? coerceRoots({
    pluginRoot: opts.pluginRoot ?? opts.repoRoot,
    projectRoot: opts.projectRoot ?? opts.repoRoot,
    contentRoot: opts.contentRoot,
    skillsDir: opts.skillsDir,
  });
  const id = opts.id;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) throw new Error(`unsafe regress id "${id}"`);
  const baselineMode = opts.baseline === true || id === "baseline";
  const runId = baselineMode ? "baseline" : id;

  let proposal: Proposal | undefined;
  let packHint: string | null = null;

  // Multi-pack baseline: snapshot every installed pack's golden set.
  if (baselineMode && !opts._skipFanout) {
    const withGolden = listPacks(roots).filter((p) => existsSync(goldenFileFor(roots, p)));
    if (withGolden.length > 1) {
      const learningDir = opts.learningDir ?? learningDirOf(roots);
      const subs: RegressReport[] = [];
      for (const p of withGolden) {
        subs.push(await runRegress({ ...opts, pack: p, baseline: true, id: "baseline", _skipFanout: true }, launcher));
      }
      const cases = subs.flatMap((r) => r.cases.map((c) => ({ ...c, id: `${r.pack}:${c.id}`, pack: r.pack })));
      const report: RegressReport = {
        id: runId, created_at: opts.date ?? today(), pack: "*", baseline: true,
        cases, allGreen: cases.every((c) => c.ok), packs: withGolden,
      };
      const outPath = join(learningDir, "regress-baseline.json");
      writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
      return report;
    }
  }

  if (!baselineMode) {
    const learningDir = opts.learningDir ?? learningDirOf(roots);
    proposal = findProposal(learningDir, id);
    const errs = validateProposal(proposal);
    if (errs.length) throw new Error(`proposal ${id} invalid:\n${errs.map((e) => `- ${e}`).join("\n")}`);
    packHint = proposal.pack ?? inferPackFromTarget(proposal.target);

    // A `core`-scope lesson change is regression-tested against the golden set of
    // EVERY installed pack, not just the active one. Single-pack installs take the
    // normal path below.
    if (proposal.scope === "core" && !opts._skipFanout) {
      const withGolden = listPacks(roots).filter((p) => existsSync(goldenFileFor(roots, p)));
      if (withGolden.length > 1) {
        const learningDir = opts.learningDir ?? learningDirOf(roots);
        const subs: RegressReport[] = [];
        for (const p of withGolden) {
          subs.push(await runRegress({ ...opts, pack: p, _skipFanout: true }, launcher));
        }
        const cases = subs.flatMap((r) => r.cases.map((c) => ({ ...c, id: `${r.pack}:${c.id}`, pack: r.pack })));
        const report: RegressReport = {
          id, created_at: opts.date ?? today(), pack: "*", baseline: false, proposal,
          cases, allGreen: cases.every((c) => c.ok), packs: withGolden,
        };
        const outPath = join(learningDir, `regress-${id}.json`);
        writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
        return report;
      }
    }
  }

  const pack = inferPack(roots, opts.pack, packHint);
  const learningDir = opts.learningDir ?? learningDirOf(roots);
  const cases = loadGoldenCases(roots, pack);
  if (!cases.length) throw new Error(`packs/${pack} golden set: no cases`);
  const l = launcher ?? createLauncher(loadEngineConfig(roots));

  // shadow roots with proposed edit applied to a temp copy; real lessons untouched
  let shadowRoot: string | null = null;
  if (proposal) shadowRoot = makeShadowRepo(roots, proposal, pack);
  const agentRoots = shadowRoot ? shadowRootsOf(shadowRoot) : roots;

  const baselineScores = baselineMode ? new Map<string, Record<string, number>>()
    : (opts.baselineScores ?? loadBaselineScores(learningDir));

  const results: CaseResult[] = [];
  try {
    for (const c of cases) {
      let review: ReviewJson | null = null;
      let failures: string[] = [];
      let failedOn: string[] = [];
      let ok = false;
      let scores: Record<string, number> = {};
      let verdict = "(missing)";
      try {
        const r = await runCase({ roots, agentRoots, pack, c, launcher: l });
        review = r.review;
        verdict = verdictOf(review);
        scores = numericScores(review?.scores);
        if (c.kind === "known-good") {
          const ev = evaluateKnownGood(c, review, baselineScores.get(`${pack}:${c.id}`) ?? baselineScores.get(c.id));
          ok = ev.ok; failures = ev.failures; failedOn = [];
        } else {
          const ev = evaluateKnownBad(c, review);
          ok = ev.ok; failures = ev.failures; failedOn = ev.failedOn;
        }
      } catch (e) {
        ok = false; failures = [e instanceof Error ? e.message : String(e)]; verdict = "(error)";
      }
      results.push({
        id: c.id, kind: c.kind, agent: c.agent, input: c.input, verdict, scores,
        expected: c.expect, ok, failures, failedOn, baselineScores: baselineScores.get(`${pack}:${c.id}`) ?? baselineScores.get(c.id),
        review, note: c.note,
      });
    }
  } finally {
    if (shadowRoot) { try { rmSync(shadowRoot, { recursive: true, force: true }); } catch { /* noop */ } }
  }

  const report: RegressReport = {
    id: runId, created_at: opts.date ?? today(), pack, baseline: baselineMode, proposal,
    cases: results, allGreen: results.every((r) => r.ok),
  };

  const outName = baselineMode ? "regress-baseline.json" : `regress-${id}.json`;
  const outPath = join(learningDir, outName);
  writeFile(outPath, JSON.stringify(report, null, 2) + "\n");
  return report;
}

function inferPackFromTarget(target: string): string | null {
  const m = target.replace(/\\/g, "/").match(/^packs\/([^/]+)\//); return m ? m[1] : null;
}

// ---------- table ----------

export function printTable(report: RegressReport): void {
  const rows: string[][] = [["case", "kind", "verdict", "score", "result", "why"]];
  for (const c of report.cases) {
    const scoreSummary = Object.entries(c.scores).sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`).join(" ") || "-";
    rows.push([c.id, c.kind, c.verdict, scoreSummary, c.ok ? "OK" : "FAIL", c.failures.join("; ") || "-"]);
  }
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  for (const r of rows) console.log(r.map((cell, i) => (cell ?? "").padEnd(widths[i])).join("  "));
  console.log(`\n${report.cases.filter((c) => c.ok).length}/${report.cases.length} cases green — allGreen=${report.allGreen}`);
}

// ---------- CLI ----------

async function main(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const baselineFlag = flags["baseline"] === true;
  const id = baselineFlag ? "baseline" : positionals[0];
  if (!id) { console.error("usage: regress.ts <proposal-id|--baseline> [--pack <name>] [--project-root <path>] [--content-root <path>]"); return 2; }
  const roots = rootsFromFlags(flags);
  const launcherFlag = flagString(flags, "launcher");
  const cliLauncher = launcherFlag
    ? createLauncher(normalizeEngineConfig({ launcher: launcherFlag, command: flagString(flags, "command") ?? undefined }))
    : undefined;
  try {
    const report = await runRegress({
      roots, id, pack: flagString(flags, "pack"), baseline: baselineFlag,
    }, cliLauncher);
    printTable(report);
    const outName = baselineFlag || id === "baseline" ? "regress-baseline.json" : `regress-${id}.json`;
    console.log(`\nwritten: ${join(learningDirOf(roots), outName)}`);
    return report.allGreen ? 0 : 1;
  } catch (e) { console.error(e instanceof Error ? e.message : String(e)); return 1; }
}

if (process.argv[1]?.endsWith("regress.ts")) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
