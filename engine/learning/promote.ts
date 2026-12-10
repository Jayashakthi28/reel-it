// Promotion flow (distill + regress -> promote). Project-owner approval is mandatory.
//
//   node --experimental-strip-types engine/learning/promote.ts <proposal-id> --approved-by <name>
//
// Refuses unless <contentRoot>/learning/regress-<id>.json is all-green AND an approver
// name is given. Applies the proposal's single-line edit to its target lessons file
// (resolved through the engine roots: skills/... in the plugin, packs/... in the
// project) and appends an entry to <contentRoot>/learning/promotions.md.
// Does NOT run git; the coordinator commits.
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { coerceRoots, resolveLogicalPath, type EngineRoots } from "../pipeline/paths.ts";
import { applyProposal, findProposal, validateProposal, type Proposal } from "./proposals.ts";
import type { RegressReport } from "./regress.ts";
import { flagString, learningDirOf, parseArgs, rel, rootsFromFlags, today } from "./util.ts";

export interface PromotionRecord {
  date: string;
  id: string;
  proposal: Proposal;
  evidence: string;
  regressFile: string;   // repo-relative
  approvedBy: string;
  target: string;        // repo-relative target file
  change: "add" | "remove";
  line: string;
}

export interface PromoteOpts {
  roots?: EngineRoots;
  /** Legacy unified root (= both roots). */
  repoRoot?: string;
  projectRoot?: string;
  pluginRoot?: string;
  contentRoot?: string;
  skillsDir?: string;
  id: string;
  approvedBy: string | null | undefined;
  learningDir?: string;   // default <contentRoot>/learning
  date?: string;          // YYYY-MM-DD; default today
}

function rootsOf(opts: PromoteOpts): EngineRoots {
  return opts.roots ?? coerceRoots({
    pluginRoot: opts.pluginRoot ?? opts.repoRoot,
    projectRoot: opts.projectRoot ?? opts.repoRoot,
    contentRoot: opts.contentRoot,
    skillsDir: opts.skillsDir,
  });
}

export function promotionsFile(learningDir: string): string { return join(learningDir, "promotions.md"); }
export function regressFileFor(learningDir: string, id: string): string { return join(learningDir, `regress-${id}.json`); }

function checkId(id: string): string {
  const v = (id ?? "").trim();
  if (!v || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(v)) throw new Error(`invalid proposal id "${id}"`);
  return v;
}

function relpath(roots: EngineRoots, p: string): string {
  const abs = p.startsWith("/") ? p : join(roots.projectRoot, p);
  const logical = rel(roots, abs);
  if (logical && !logical.startsWith("/") && !logical.startsWith("..")) return logical;
  const r = relative(roots.projectRoot, abs);
  return r && !r.startsWith("..") ? r.split("\\").join("/") : p;
}

export function promoteProposal(opts: PromoteOpts): PromotionRecord {
  const roots = rootsOf(opts);
  const id = checkId(opts.id);
  const learningDir = opts.learningDir ?? learningDirOf(roots);

  // --- approver (project-owner approval, mandatory) ---
  const approvedBy = (opts.approvedBy ?? "").trim();
  if (!approvedBy) throw new Error("refused: promotion requires an approver name (--approved-by <name>); project-owner approval is mandatory");

  // --- proposal ---
  const proposal = findProposal(learningDir, id);
  const errs = validateProposal(proposal);
  if (errs.length) throw new Error(`proposal ${id} invalid:\n${errs.map((e) => `- ${e}`).join("\n")}`);

  // --- regression eval must be all-green ---
  const regressFile = regressFileFor(learningDir, id);
  if (!existsSync(regressFile)) throw new Error(`refused: regression eval file not found: ${regressFile}; run regress.ts ${id} first`);
  let report: RegressReport;
  try { report = JSON.parse(readFileSync(regressFile, "utf8")) as RegressReport; }
  catch (e) { throw new Error(`refused: cannot parse ${regressFile}: ${e instanceof Error ? e.message : String(e)}`); }
  if (report.allGreen !== true) {
    const red = (report.cases ?? []).filter((c) => !c.ok);
    const detail = red.length
      ? `\nfailing cases:\n${red.map((c) => `- ${c.id} (${c.kind}): ${(c.failures ?? []).join("; ") || "not ok"}`).join("\n")}`
      : "";
    throw new Error(`refused: ${regressFile} is not all-green${detail}`);
  }

  // --- apply the edit to the real target; proposals carry logical targets ---
  const targetAbs = resolveLogicalPath(roots, proposal.target);
  if (!existsSync(targetAbs)) throw new Error(`proposal target file not found: ${proposal.target}`);
  const original = readFileSync(targetAbs, "utf8");
  const updated = applyProposal(original, proposal);
  if (proposal.change === "add" && updated === original) throw new Error(`refused: line already present in ${proposal.target}`);
  writeFileSync(targetAbs, updated);

  // --- append promotion log ---
  const date = opts.date ?? today();
  mkdirSync(learningDir, { recursive: true });
  const pFile = promotionsFile(learningDir);
  const sourceFile = proposal.sourceFile ? relpath(roots, proposal.sourceFile) : `content/learning/*-proposed-lessons.md`;
  const regressRel = relpath(roots, regressFile);

  const entry = [
    `## ${date} · ${id}`,
    "",
    `- **Date:** ${date}`,
    `- **Proposal:** ${id} — \`change=${proposal.change}\` · scope=${proposal.scope} · stage=${proposal.stage}`,
    `  - target file: \`${proposal.target}\``,
    `  - line: \`${proposal.line}\``,
    `  - source proposal file: \`${sourceFile}\``,
    `- **Evidence:** ${proposal.evidence || "(see proposal file)"}`,
    `- **Regress:** \`${regressRel}\` (allGreen=true, ${report.cases?.length ?? 0} cases)`,
    `- **Approved by:** ${approvedBy}`,
    "",
  ].join("\n");

  if (!existsSync(pFile)) writeFileSync(pFile, `# Promotions\n\nLesson proposals promoted after regression eval + project-owner approval.\n\n`);
  appendFileSync(pFile, entry + "\n");

  return {
    date, id, proposal, evidence: proposal.evidence, regressFile: regressRel, approvedBy,
    target: proposal.target, change: proposal.change, line: proposal.line,
  };
}

// ---------- CLI ----------

async function main(argv: string[]): Promise<number> {
  const { positionals, flags } = parseArgs(argv);
  const id = positionals[0];
  if (!id) { console.error("usage: promote.ts <proposal-id> --approved-by <name> [--project-root <path>] [--content-root <path>]"); return 2; }
  const approvedBy = flagString(flags, "approved-by");
  const roots = rootsFromFlags(flags);
  try {
    const rec = promoteProposal({ roots, id, approvedBy });
    console.log(`promoted ${id}`);
    console.log(`  target:  ${rec.target}`);
    console.log(`  change:  ${rec.change} ${JSON.stringify(rec.line)}`);
    console.log(`  regress: ${rec.regressFile} (allGreen)`);
    console.log(`  approved by: ${rec.approvedBy}`);
    console.log(`  log: ${relpath(roots, promotionsFile(learningDirOf(roots)))}`);
    console.log(`\nNo git was run; the coordinator commits.`);
    return 0;
  } catch (e) { console.error(e instanceof Error ? e.message : String(e)); return 1; }
}

if (process.argv[1]?.endsWith("promote.ts")) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}
