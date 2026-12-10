// Proposal parsing + edit application for S16/S17/S-promote.
//
// Proposal blocks in a `*-proposed-lessons.md` file:
//
//   ## P1
//   - scope: core | pack | character
//   - stage: <agent-under-test / stage name>
//   - target file: <logical path to the lessons file, e.g. skills/<stage>/references/lessons.md or packs/<pack>/lessons/<stage>.md>
//   - change: add | remove
//   - line: <the exact line to add or remove, verbatim>
//   - evidence: <dated, quotable evidence with source>
//   - pack: <pack name, optional>
//
// One proposal = one small edit: add exactly one line, or remove one existing line.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { coerceRoots, resolveLogicalPath, type EngineRoots } from "../pipeline/paths.ts";

export type ProposalScope = "core" | "pack" | "character";
export type ProposalChange = "add" | "remove";

export interface Proposal {
  id: string;
  scope: ProposalScope;
  stage: string;
  target: string;      // repo-relative file
  change: ProposalChange;
  line: string;        // exact line to add / remove
  evidence: string;
  pack?: string;
  sourceFile: string;  // proposal markdown file (repo-relative or absolute)
  /** extra unrecognised fields, preserved */
  extra?: Record<string, string>;
}

const SCOPES = new Set(["core", "pack", "character"]);
const CHANGES = new Set(["add", "remove"]);

function fieldKey(raw: string): string {
  const k = raw.trim().toLowerCase();
  if (k === "target" || k === "file" || k === "target-file" || k === "target file") return "target";
  if (k === "exact added or removed line" || k === "exact line") return "line";
  return k.replace(/[_\s]+/g, "-").replace(/^target-file$/, "target");
}

export function parseProposals(markdown: string, sourceFile = ""): Proposal[] {
  const lines = markdown.split("\n");
  const blocks: { id: string; body: string[] }[] = [];
  let current: { id: string; body: string[] } | null = null;
  for (const line of lines) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) {
      if (current) blocks.push(current);
      let id = h[1].trim();
      id = id.replace(/^proposal\s+/i, "").trim();
      current = { id, body: [] };
    } else if (current) current.body.push(line);
  }
  if (current) blocks.push(current);

  const proposals: Proposal[] = [];
  for (const b of blocks) {
    if (!b.body.some((l) => /^-\s+(scope|stage|target|target file|change|line)\s*:/i.test(l))) continue; // prose section
    const fields = new Map<string, string>();
    for (const l of b.body) {
      const m = l.match(/^-\s+([A-Za-z _-]+?)\s*:\s*(.*)$/);
      if (!m) continue;
      fields.set(fieldKey(m[1]), m[2].trim());
    }
    const scope = (fields.get("scope") ?? "").toLowerCase();
    const change = (fields.get("change") ?? "").toLowerCase();
    proposals.push({
      id: b.id,
      scope: (SCOPES.has(scope) ? scope : scope ? "" : "pack") as ProposalScope,
      stage: fields.get("stage") ?? fields.get("agent") ?? "",
      target: fields.get("target") ?? "",
      change: (CHANGES.has(change) ? change : change ? "" : inferChange(fields)) as ProposalChange,
      line: fields.get("line") ?? "",
      evidence: fields.get("evidence") ?? "",
      pack: fields.get("pack"),
      sourceFile,
      extra: Object.fromEntries([...fields.entries()].filter(([k]) => !["scope", "stage", "target", "change", "line", "evidence", "pack"].includes(k))),
    });
  }
  return proposals;
}

function inferChange(fields: Map<string, string>): string {
  if (fields.has("add")) return "add";
  if (fields.has("remove")) return "remove";
  return "add";
}

/** Strict validation; throws listing every problem. */
export function validateProposal(p: Proposal): string[] {
  const errs: string[] = [];
  if (!p.id) errs.push("missing proposal id");
  if (!SCOPES.has(p.scope)) errs.push(`scope must be core|pack|character, got "${p.scope}"`);
  if (!p.stage) errs.push("missing stage");
  if (!p.target) errs.push("missing target file");
  if (!CHANGES.has(p.change)) errs.push(`change must be add|remove, got "${p.change}"`);
  if (!p.line) errs.push("missing exact line");
  if (!p.evidence) errs.push("missing evidence");
  return errs;
}

export function proposedLessonsFiles(learningDir: string): string[] {
  if (!existsSync(learningDir)) return [];
  return readdirSync(learningDir)
    .filter((n) => n.endsWith("-proposed-lessons.md"))
    .sort()
    .map((n) => join(learningDir, n));
}

export function findProposal(learningDir: string, id: string): Proposal {
  const wanted = id.trim();
  for (const file of proposedLessonsFiles(learningDir)) {
    const text = readFileSync(file, "utf8");
    for (const p of parseProposals(text, file)) {
      if (p.id === wanted || p.id.replace(/^proposal\s+/i, "") === wanted) return p;
    }
  }
  const available: string[] = [];
  for (const file of proposedLessonsFiles(learningDir)) {
    for (const p of parseProposals(readFileSync(file, "utf8"), file)) available.push(`${p.id} (${file})`);
  }
  throw new Error(`no proposal "${id}" found in ${learningDir}` +
    (available.length ? `\navailable:\n${available.map((a) => `- ${a}`).join("\n")}` : "\nno *-proposed-lessons.md files"));
}

/** Apply one proposal's edit to `content`. Returns unchanged content when an add is already present. */
export function applyProposal(content: string, p: Proposal): string {
  const lines = content.split("\n");
  if (p.change === "add") {
    if (lines.includes(p.line)) return content;
    const endsWithNl = content.endsWith("\n");
    const body = endsWithNl ? content.slice(0, -1) : content;
    return body + (body.length ? "\n" : "") + p.line + "\n";
  }
  // remove
  const i = lines.findIndex((l) => l === p.line);
  if (i < 0) throw new Error(`cannot remove line; not found verbatim in target:\n${p.line}`);
  lines.splice(i, 1);
  return lines.join("\n");
}

/** Resolve a proposal target (logical path) to an absolute filesystem path. */
export function proposalTargetPath(input: EngineRoots | string, p: Proposal): string {
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  return resolveLogicalPath(roots, p.target);
}

export function proposalTargetExists(repoRoot: string, p: Proposal): boolean {
  try { return existsSync(proposalTargetPath(repoRoot, p)); } catch { return false; }
}
