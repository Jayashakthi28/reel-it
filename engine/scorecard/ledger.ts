// Run ledger: one JSONL record per attempt, stored under the content root.
//
// Why JSONL next to the reel state instead of a database: it survives crashes with
// no schema migration, a user can read it, diff it, or delete it, and the scorecard
// rebuilds from it deterministically. It is append-only; nothing rewrites history.
//
// Location: <content-root>/ledger/runs.jsonl
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PriceTable } from "./prices.ts";
import { costOf } from "./prices.ts";
import type { Difficulty, ErrorKind, RunRecord, RunVerdict, TokenCounts } from "./types.ts";

export const RUNS_REL = join("ledger", "runs.jsonl");

export function runsPath(contentRoot: string): string {
  return join(contentRoot, RUNS_REL);
}

/** Provider prefix of a model id; "local" when the id has no provider segment. */
export function providerOf(model: string): string {
  const slash = model.indexOf("/");
  return slash > 0 ? model.slice(0, slash) : "local";
}

/**
 * Classify a launcher or gate error message into a metric-friendly kind.
 * Free text is matched loosely on purpose: launchers word quota errors differently.
 */
export function classifyError(message: string | null | undefined): ErrorKind | null {
  if (!message) return null;
  if (/rate.?limit|too many requests|429|free usage limit|usage limit|max_wait_ms/i.test(message)) return "rate-limit";
  if (/quota|budget spent|daily .*limit|out of credit|insufficient .*balance/i.test(message)) return "quota";
  if (/model unavailable|temporarily overloaded|service (?:temporarily )?(?:unavailable|overloaded)|trains on request data/i.test(message)) return "other";
  if (/refus|declin|blocked by (safety|policy)|safety (filter|policy)/i.test(message)) return "refusal";
  if (/time.?out|timed out|deadline exceeded/i.test(message)) return "timeout";
  if (/gate|missing outputs|no usable model|all model candidates|check .* failed/i.test(message)) return "gate";
  return "other";
}

export interface AttemptInput {
  reel: string;
  pack: string;
  stage: string;
  role: string;
  difficulty: Difficulty;
  model: string;
  launcher: string;
  attempt: number;
  verdict: RunVerdict;
  reviewVerdict?: string | null;
  reviewerScore?: number | null;
  tokens?: TokenCounts | null;
  /** Cost the launcher reported for the session; wins over the price-table estimate. */
  reportedCostUsd?: number | null;
  wallSec?: number;
  errorKind?: ErrorKind | null;
  error?: string | null;
  note?: string | null;
  prices?: PriceTable | null;
  now?: Date;
}

/** Build a record (pure): computes id, provider, rework rounds and cost. */
export function buildRecord(input: AttemptInput): RunRecord {
  const now = input.now ?? new Date();
  const ts = now.toISOString();
  const tokensIn = input.tokens?.input ?? null;
  const tokensOut = input.tokens?.output ?? null;
  const attempt = Math.max(1, Math.floor(input.attempt || 1));
  return {
    id: `${ts}#${input.reel}:${input.stage}:${input.model}:r${attempt}`,
    ts,
    reel: input.reel,
    pack: input.pack,
    stage: input.stage,
    role: input.role,
    difficulty: input.difficulty,
    model: input.model,
    provider: providerOf(input.model),
    launcher: input.launcher,
    attempt,
    verdict: input.verdict,
    review_verdict: input.reviewVerdict ?? null,
    reviewer_score: input.reviewerScore ?? null,
    rework_rounds: attempt - 1,
    tokens_in: tokensIn,
    tokens_out: tokensOut,
    // A launcher-reported cost is authoritative; otherwise estimate from the
    // price table when tokens are known. Free models price at zero.
    cost_usd: input.reportedCostUsd ?? costOf(input.prices ?? null, input.model, tokensIn, tokensOut),
    wall_sec: Math.max(0, Number(input.wallSec ?? 0)),
    error_kind: input.errorKind ?? null,
    error: input.error ?? null,
    note: input.note ?? null,
    final: input.verdict === "pass",
  };
}

/** Append one record. Creates the ledger directory; never rewrites existing lines. */
export function appendRecord(contentRoot: string, record: RunRecord): void {
  const file = runsPath(contentRoot);
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(record) + "\n");
}

/** Read every record, skipping blank or unparsable lines (a truncated append is not fatal). */
export function readRecords(contentRoot: string): RunRecord[] {
  const file = runsPath(contentRoot);
  if (!existsSync(file)) return [];
  const out: RunRecord[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const r = JSON.parse(trimmed) as RunRecord;
      if (r && typeof r.model === "string" && typeof r.stage === "string") out.push(r);
    } catch { /* skip the damaged line, keep the rest */ }
  }
  return out;
}

/** Records that represent real, completed work (skipped stages teach nothing). */
export function scoredRecords(records: RunRecord[]): RunRecord[] {
  return records.filter((r) => r.verdict !== "skipped");
}
