// Analyst output schema, merge, promotion and decay rules for learnings.
//
// The analyst (an LLM skill) proposes; this deterministic code decides status:
//   - human-sourced learnings are active immediately and never decay or get
//     down-weighted; a "human" claim must cite a reel that has manual feedback;
//   - any other learning becomes active only when it holds on at least
//     `min_reels_for_active` distinct reels; until then it is "proposed";
//   - confidence is capped by the evidence: under the reel minimum it is "low",
//     and below `min_n_for_lift` reels with data it is at most "medium";
//   - a non-human learning not reconfirmed in `decay_after_analyses`
//     consecutive analyses is retired (a later reconfirmation revives it).
import { createHash } from "node:crypto";
import type {
  InsightsConfig, Learning, LearningConfidence, LearningEvidence, LearningKind, LearningSource, LearningsFile,
  NextTest, NoiseItem,
} from "./types.ts";

const KINDS: LearningKind[] = ["do", "avoid", "test"];
const CONFIDENCES: LearningConfidence[] = ["low", "medium", "high"];
const SOURCES: LearningSource[] = ["metrics", "comments", "human", "mixed"];
const TOP_KEYS = new Set(["summary", "sample_note", "per_reel", "learnings", "noise", "next_tests"]);
const LEARNING_KEYS = new Set(["id", "statement", "kind", "evidence", "confidence", "source"]);

export interface AnalystLearning {
  id?: string;
  statement: string;
  kind: LearningKind;
  evidence: LearningEvidence[];
  confidence: LearningConfidence;
  source: LearningSource;
}

export interface AnalystOutput {
  summary: string;
  sample_note: string;
  per_reel?: Array<{ reel_id: string; worked: string[]; didnt: string[]; why: string }>;
  learnings: AnalystLearning[];
  noise: NoiseItem[];
  next_tests: NextTest[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function str(v: unknown, max: number): boolean {
  return typeof v === "string" && v.trim().length > 0 && v.length <= max;
}

/** Validate the analyst's JSON. Returns a list of problems (empty = valid). */
export function validateAnalystOutput(raw: unknown): string[] {
  const errors: string[] = [];
  if (!isRecord(raw)) return ["output must be a JSON object"];
  for (const key of Object.keys(raw)) if (!TOP_KEYS.has(key)) errors.push(`unknown top-level key "${key}"`);
  if (!str(raw.summary, 4000)) errors.push("summary must be a non-empty string (<= 4000 chars)");
  if (!str(raw.sample_note, 1000)) errors.push("sample_note must be a non-empty string stating the sample size honestly");
  if (raw.per_reel !== undefined) {
    if (!Array.isArray(raw.per_reel)) errors.push("per_reel must be an array");
    else raw.per_reel.forEach((r, i) => {
      if (!isRecord(r) || !str(r.reel_id, 200) || !Array.isArray(r.worked) || !Array.isArray(r.didnt) || typeof r.why !== "string") {
        errors.push(`per_reel[${i}] must be {reel_id, worked[], didnt[], why}`);
      }
    });
  }
  if (!Array.isArray(raw.learnings)) errors.push("learnings must be an array");
  else {
    if (raw.learnings.length > 40) errors.push("learnings has more than 40 entries; keep only the strongest");
    raw.learnings.forEach((l, i) => {
      const at = `learnings[${i}]`;
      if (!isRecord(l)) { errors.push(`${at} must be an object`); return; }
      for (const key of Object.keys(l)) if (!LEARNING_KEYS.has(key)) errors.push(`${at}: unknown key "${key}"`);
      if (l.id !== undefined && !(typeof l.id === "string" && /^[a-z0-9][a-z0-9-]{0,63}$/.test(l.id))) errors.push(`${at}.id must be a kebab id`);
      if (!str(l.statement, 400)) errors.push(`${at}.statement must be a non-empty string (<= 400 chars)`);
      if (!KINDS.includes(l.kind as LearningKind)) errors.push(`${at}.kind must be one of ${KINDS.join(", ")}`);
      if (!CONFIDENCES.includes(l.confidence as LearningConfidence)) errors.push(`${at}.confidence must be one of ${CONFIDENCES.join(", ")}`);
      if (!SOURCES.includes(l.source as LearningSource)) errors.push(`${at}.source must be one of ${SOURCES.join(", ")}`);
      if (!Array.isArray(l.evidence) || !l.evidence.length) errors.push(`${at}.evidence must be a non-empty array`);
      else l.evidence.forEach((e, j) => {
        if (!isRecord(e) || !str(e.reel_id, 200) || !str(e.why, 600)) errors.push(`${at}.evidence[${j}] must be {reel_id, why}`);
      });
    });
  }
  for (const key of ["noise", "next_tests"] as const) {
    if (!Array.isArray(raw[key])) { errors.push(`${key} must be an array (may be empty)`); continue; }
  }
  if (Array.isArray(raw.noise)) raw.noise.forEach((n, i) => {
    if (!isRecord(n) || !str(n.statement, 400) || typeof n.why !== "string") errors.push(`noise[${i}] must be {statement, why}`);
  });
  if (Array.isArray(raw.next_tests)) raw.next_tests.forEach((t, i) => {
    if (!isRecord(t) || !str(t.change, 400) || !str(t.variable, 100) || !str(t.hypothesis, 400)) {
      errors.push(`next_tests[${i}] must be {change, variable, hypothesis}`);
    }
  });
  return errors;
}

export function statementKey(statement: string): string {
  return statement.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
}

export function learningId(statement: string): string {
  return `lrn-${createHash("sha1").update(statementKey(statement)).digest("hex").slice(0, 10)}`;
}

export interface MergeContext {
  now: Date;
  config: InsightsConfig;
  /** Reel ids the analyst was shown; evidence citing anything else is dropped. */
  knownReels: Set<string>;
  /** Reels that have at least one manual feedback entry. */
  feedbackReels: Set<string>;
  n_reels: number;
  n_with_data: number;
}

export interface MergeResult { file: LearningsFile; dropped: string[] }

function distinctReels(evidence: LearningEvidence[]): number {
  return new Set(evidence.map((e) => e.reel_id)).size;
}

function capConfidence(c: LearningConfidence, l: Pick<Learning, "source" | "evidence">, ctx: MergeContext): LearningConfidence {
  if (l.source === "human") return c;
  if (distinctReels(l.evidence) < ctx.config.min_reels_for_active) return "low";
  if (ctx.n_with_data < ctx.config.min_n_for_lift && c === "high") return "medium";
  return c;
}

function statusFor(l: Pick<Learning, "source" | "evidence">, ctx: MergeContext): "active" | "proposed" {
  if (l.source === "human") return "active";
  return distinctReels(l.evidence) >= ctx.config.min_reels_for_active ? "active" : "proposed";
}

/** Merge one validated analysis into the previous learnings file. Pure: no IO. */
export function mergeLearnings(prev: LearningsFile, analysis: AnalystOutput, ctx: MergeContext): MergeResult {
  const today = ctx.now.toISOString().slice(0, 10);
  const dropped: string[] = [];
  const learnings: Learning[] = prev.learnings.map((l) => ({ ...l, evidence: [...l.evidence] }));
  const confirmed = new Set<string>();

  for (const proposed of analysis.learnings) {
    const evidence = proposed.evidence
      .filter((e) => ctx.knownReels.has(e.reel_id))
      .map((e) => ({ reel_id: e.reel_id, why: e.why.trim() }));
    if (!evidence.length) {
      dropped.push(`"${proposed.statement.slice(0, 80)}": no evidence cites a known reel`);
      continue;
    }
    let source = proposed.source;
    if (source === "human" && !evidence.some((e) => ctx.feedbackReels.has(e.reel_id))) {
      source = "mixed";
      dropped.push(`"${proposed.statement.slice(0, 80)}": claimed source human without a cited reel that has manual feedback; treated as mixed`);
    }
    const key = statementKey(proposed.statement);
    const existing = learnings.find((l) => (proposed.id && l.id === proposed.id) || statementKey(l.statement) === key);
    if (existing) {
      const byReel = new Map(existing.evidence.map((e) => [e.reel_id, e]));
      for (const e of evidence) byReel.set(e.reel_id, e);
      existing.evidence = [...byReel.values()];
      if (existing.source !== "human") {
        existing.source = source === existing.source ? source : source === "human" ? "human" : "mixed";
        existing.kind = proposed.kind;
      }
      existing.last_confirmed = today;
      existing.unconfirmed_runs = 0;
      // A human learning's confidence is never lowered by the analyst.
      if (existing.source !== "human") existing.confidence = capConfidence(proposed.confidence, existing, ctx);
      existing.status = statusFor(existing, ctx);
      confirmed.add(existing.id);
      continue;
    }
    const fresh: Learning = {
      id: learningId(proposed.statement),
      statement: proposed.statement.trim(),
      kind: proposed.kind,
      evidence,
      confidence: proposed.confidence,
      source,
      first_seen: today,
      last_confirmed: today,
      status: "proposed",
      unconfirmed_runs: 0,
    };
    if (learnings.some((l) => l.id === fresh.id)) fresh.id = `${fresh.id}-${learnings.length}`;
    fresh.confidence = capConfidence(fresh.confidence, fresh, ctx);
    fresh.status = statusFor(fresh, ctx);
    learnings.push(fresh);
    confirmed.add(fresh.id);
  }

  for (const l of learnings) {
    if (confirmed.has(l.id)) continue;
    // Manual human feedback is never down-weighted or decayed by the analyst.
    if (l.source === "human") continue;
    l.unconfirmed_runs = (l.unconfirmed_runs ?? 0) + 1;
    if (l.unconfirmed_runs >= ctx.config.decay_after_analyses) l.status = "retired";
  }

  const order: Record<string, number> = { active: 0, proposed: 1, retired: 2 };
  learnings.sort((a, b) => order[a.status] - order[b.status] || a.first_seen.localeCompare(b.first_seen) || a.id.localeCompare(b.id));
  return {
    file: {
      generated_at: ctx.now.toISOString(),
      n_reels: ctx.n_reels,
      n_with_data: ctx.n_with_data,
      analyses: (prev.analyses ?? 0) + 1,
      summary: analysis.summary.trim(),
      sample_note: analysis.sample_note.trim(),
      learnings,
      noise: analysis.noise,
      next_tests: analysis.next_tests,
    },
    dropped,
  };
}

function bullet(l: Learning): string {
  const reels = [...new Set(l.evidence.map((e) => e.reel_id))];
  return `- **${l.kind.toUpperCase()}**: ${l.statement} _(id ${l.id}; ${l.source}; confidence ${l.confidence}; ${reels.length} reel(s): ${reels.join(", ")}; last confirmed ${l.last_confirmed})_`;
}

/** Human-readable learnings.md. Labelled as soft guidance so packs can include it safely. */
export function renderLearningsMarkdown(file: LearningsFile): string {
  const active = file.learnings.filter((l) => l.status === "active");
  const proposed = file.learnings.filter((l) => l.status === "proposed");
  const retired = file.learnings.filter((l) => l.status === "retired");
  const lines = [
    "# Performance learnings (soft guidance)",
    "",
    `Generated ${file.generated_at || "(never)"} from ${file.n_with_data} reel(s) with platform data (${file.n_reels} reel(s) total), ${file.analyses} analysis run(s).`,
    "",
    "These are SOFT, evidence-backed suggestions from published-reel performance, comments and human feedback.",
    "Binding pack rules and lessons always win over anything here. Treat \"proposed\" items as hypotheses, not rules.",
    "",
    `**Sample:** ${file.sample_note || "(none)"}`,
    "",
    "## Active",
    "",
    ...(active.length ? active.map(bullet) : ["- (none yet)"]),
    "",
    "## Proposed (not yet confirmed on enough reels)",
    "",
    ...(proposed.length ? proposed.map(bullet) : ["- (none)"]),
    "",
    "## Next tests (change one variable per reel)",
    "",
    ...(file.next_tests.length
      ? file.next_tests.map((t) => `- Change: ${t.change} (variable: ${t.variable}). Hypothesis: ${t.hypothesis}`)
      : ["- (none)"]),
    "",
    "## Noise / unknown",
    "",
    ...(file.noise.length ? file.noise.map((n) => `- ${n.statement}${n.why ? ` (${n.why})` : ""}`) : ["- (nothing flagged)"]),
    "",
    `Retired learnings: ${retired.length} (kept in learnings.json for history).`,
    "",
  ];
  return lines.join("\n");
}
