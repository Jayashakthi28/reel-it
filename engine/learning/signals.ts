// Signal collection for the distiller. Channel-neutral.
//
// Sources:
//   - human feedback files (feedback/ or docs/feedback/ in the project, verbatim)
//   - every reviews/*.json verdict under the content root
//   - every comprehension*.md verdict under the content root
// Grouped by the agent that produced / must fix the signal.
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { coerceRoots, packDirOf, type EngineRoots as Roots } from "../pipeline/paths.ts";
import { loadStages } from "../pipeline/stages.ts";
import { rel, walk } from "./util.ts";

export type SignalKind = "human-feedback" | "review" | "comprehension";

export interface Signal {
  kind: SignalKind;
  source: string;      // logical path
  agent: string;       // grouping key
  verdict?: string;    // verdict if discoverable
  scores?: Record<string, number>;
  defects?: unknown[];
  lineFixes?: unknown[];
  summary?: string;
  body: string;        // verbatim content (or extracted excerpt for reviews)
}

export interface SignalGroup { agent: string; signals: Signal[] }

// ---------- reviews/*.json ----------

export function findReviewJson(contentRoot: string): string[] {
  return walk(contentRoot, (p) => p.endsWith(".json") && basename(join(p, "..")) === "reviews");
}

function numericScores(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== "object") return undefined;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

export function reviewVerdictOf(json: unknown): string | undefined {
  const v = (json as { verdict?: unknown })?.verdict;
  return typeof v === "string" ? v.toUpperCase() : undefined;
}

/** Map a reviews/<name>.json file name (or stage id) to an agent name. */
export function agentForReviewFile(file: string, stageAgents: Map<string, string[]> = new Map()): string {
  const base = basename(file, ".json");
  const mapped = stageAgents.get(base);
  if (mapped?.length) return mapped[0];
  return base;
}

// ---------- comprehension*.md ----------

export function findComprehension(contentRoot: string): string[] {
  return walk(contentRoot, (p) => basename(p).startsWith("comprehension") && p.endsWith(".md"));
}

export function comprehensionVerdict(text: string): string | undefined {
  const plain = text.replace(/\*\*/g, "");   // strip markdown bold; keep verbatim quotes intact
  const m = plain.match(/\bverdict\b\s*[:\-]\s*(PASS|REVISE|DROP|FAIL)\b/i)
    ?? plain.match(/\bverdict\s+(PASS|REVISE|DROP|FAIL)\b/i);
  return m ? m[1].toUpperCase() : undefined;
}

// ---------- human feedback ----------

/** Feedback directories searched by default, in order. */
export function defaultFeedbackDirs(roots: Roots, pack?: string | null): string[] {
  const dirs = [
    join(roots.projectRoot, "feedback"),
    join(roots.projectRoot, "docs", "feedback"),
  ];
  if (pack) dirs.push(join(packDirOf(roots, pack), "feedback"));
  return dirs;
}

export function findHumanFeedback(roots: Roots | string, opts: { feedbackDir?: string; feedbackDirs?: string[]; pack?: string | null } = {}): string[] {
  const r = typeof roots === "string" ? coerceRoots({ projectRoot: roots, pluginRoot: roots }) : roots;
  const dirs = opts.feedbackDir ? [opts.feedbackDir]
    : opts.feedbackDirs ?? defaultFeedbackDirs(r, opts.pack);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const f of walk(dir, (p) => p.endsWith(".md"))) {
      if (!seen.has(f)) { seen.add(f); out.push(f); }
    }
  }
  return out.sort();
}

/**
 * Agents named in markdown tables: a header cell containing `agent`, then `| a, b |` cells.
 * Returns [] when no table names agents.
 */
export function extractFeedbackAgents(text: string): string[] {
  const lines = text.split("\n");
  let agentCol = -1; let inTable = false;
  const agents = new Set<string>();
  for (const line of lines) {
    if (!line.trimStart().startsWith("|")) { inTable = false; agentCol = -1; continue; }
    const cells = line.split("|").slice(1, -1).map((c) => c.trim());
    if (!inTable) {
      agentCol = cells.findIndex((c) => /agent/i.test(c));
      inTable = true;
      if (agentCol >= 0) continue;
      continue;
    }
    if (agentCol < 0) continue;
    if (cells.every((c) => /^[-:\s]+$/.test(c))) continue;
    const cell = cells[agentCol] ?? "";
    for (const name of cell.split(/[,;/+&]| and /).map((s) => s.replace(/[*_`]/g, "").trim()).filter(Boolean)) {
      if (/^[-:\s]+$/.test(name)) continue;
      agents.add(name.toLowerCase());
    }
  }
  return [...agents].sort();
}

// ---------- stage -> agent mapping ----------

/** Stage id -> agent name(s), read from the engine pipeline stages.yaml when available. */
export function stageAgentMap(input: Roots | string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  for (const pipelineDir of [roots.pipelineDir, join(roots.projectRoot, "engine", "pipeline"), join(roots.pluginRoot, "engine", "pipeline")]) {
    try {
      for (const s of loadStages(pipelineDir)) {
        if (s.agents?.length) map.set(s.id, s.agents);
        else if (s.agent) map.set(s.id, [s.agent]);
      }
      if (map.size) break;
    } catch { /* try next candidate, else fall back to filename */ }
  }
  return map;
}

// ---------- collection ----------

export function collectSignals(
  input: Roots | string,
  opts: { feedbackDir?: string; feedbackDirs?: string[]; contentRoot?: string; pack?: string | null } = {},
): SignalGroup[] {
  const roots: Roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  const contentRoot = opts.contentRoot ?? roots.contentRoot;
  const groups = new Map<string, Signal[]>();
  const add = (agent: string, s: Signal): void => {
    const key = (agent || "(unknown)").trim().toLowerCase() || "(unknown)";
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(s);
  };

  // 1. human feedback (verbatim)
  for (const file of findHumanFeedback(roots, opts)) {
    const body = readFileSync(file, "utf8");
    const source = rel(roots, file);
    add("(human-feedback)", { kind: "human-feedback", source, agent: "(human-feedback)", body });
  }

  // 2. reviews/*.json
  const stageAgents = stageAgentMap(roots);
  for (const file of findReviewJson(contentRoot)) {
    let json: Record<string, unknown> | null = null;
    let body = "";
    try { body = readFileSync(file, "utf8"); json = JSON.parse(body) as Record<string, unknown>; } catch { /* invalid json still cites source */ }
    const source = rel(roots, file);
    const agent = agentForReviewFile(file, stageAgents);
    const verdict = json ? reviewVerdictOf(json) : undefined;
    const defects = Array.isArray(json?.defects) ? json.defects : undefined;
    const lineFixes = Array.isArray(json?.line_fixes) ? json.line_fixes : undefined;
    const summary = typeof json?.summary === "string" ? json.summary : undefined;
    const rendered = json ? JSON.stringify({
      stage: json.stage, verdict, scores: json.scores, defects, line_fixes: lineFixes, summary,
    }, null, 1) : body.slice(0, 4000);
    add(agent, { kind: "review", source, agent, verdict, scores: numericScores(json?.scores), defects, lineFixes, summary, body: rendered });
  }

  // 3. comprehension*.md verdicts
  for (const file of findComprehension(contentRoot)) {
    if (file.includes(join(contentRoot, "learning"))) continue;
    const body = readFileSync(file, "utf8");
    const source = rel(roots, file);
    const excerpt = excerptForComprehension(body);
    add("review-listener", { kind: "comprehension", source, agent: "review-listener", verdict: comprehensionVerdict(body), body: excerpt });
  }

  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([agent, signals]) => ({ agent, signals }));
}

/** Verdict + short evidence excerpt from a comprehension*.md file. */
export function excerptForComprehension(text: string, maxChars = 1500): string {
  const lines = text.split("\n");
  const keep: string[] = [];
  for (const l of lines) {
    if (/verdict|register|unexplained|confusion|defect|missed|fail/i.test(l)) keep.push(l);
    if (keep.length >= 12) break;
  }
  const excerpt = (keep.length ? keep.join("\n") : text.slice(0, maxChars)).slice(0, maxChars);
  return `verdict=${comprehensionVerdict(text) ?? "(not stated)"}\n${excerpt}`;
}

export function renderSignal(s: Signal): string {
  const head = `#### ${s.source} · kind=${s.kind}` + (s.verdict ? ` · verdict=${s.verdict}` : "") ;
  return `${head}\n\n${s.body}`;
}
