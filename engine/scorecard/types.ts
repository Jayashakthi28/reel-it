// Shared types for the model scorecard (run ledger, metrics, selection policy).
//
// A RunRecord is one attempt at one unit of work: a stage in the pipeline or one
// reviewer inside a panel. Records are appended as JSONL under the content root,
// so the scorecard is derived data — delete the file and it rebuilds from the next
// runs, never from a vendor's opinion.

/** Outcome of one attempt, as the gate that owns that work unit judged it. */
export type RunVerdict = "pass" | "revise" | "fail" | "skipped" | "error";

/** How risky a stage is: exploration is limited to low and standard. */
export type Difficulty = "low" | "standard" | "high" | "critical";

/** Why an attempt did not produce work. `null` means no error. */
export type ErrorKind = "quota" | "rate-limit" | "refusal" | "timeout" | "gate" | "other";

export interface TokenCounts {
  input: number | null;
  output: number | null;
}

export interface RunRecord {
  /** Stable id: timestamp + reel/stage/agent/round. */
  id: string;
  /** ISO timestamp of when the attempt finished. */
  ts: string;
  reel: string;
  pack: string;
  stage: string;
  /** Role the stage config assigns (write, review, implement, tool, analyze, general). */
  role: string;
  difficulty: Difficulty;
  model: string;
  /** Provider prefix of the model id, or "local" when there is none. */
  provider: string;
  /** Launcher kind that ran the attempt (manual, command, tool, fake, ...). */
  launcher: string;
  /** Stage round this attempt belongs to (1 = first try). */
  attempt: number;
  verdict: RunVerdict;
  /** The review verdict written by the gate, when there was one (PASS/REVISE/DROP). */
  review_verdict: string | null;
  /** Reviewer score 1-10 derived from that gate's rubric, when it reported scores. */
  reviewer_score: number | null;
  /** Rounds before this attempt (attempt - 1): how much rework it took to get here. */
  rework_rounds: number;
  tokens_in: number | null;
  tokens_out: number | null;
  /** USD for this attempt from the price table; null when unknown. */
  cost_usd: number | null;
  wall_sec: number;
  error_kind: ErrorKind | null;
  error: string | null;
  /** Panel member, routed rejection, or other human-readable context. */
  note: string | null;
  /** True when the attempt is the one that passed its gate. */
  final: boolean;
}
