// Launcher usage capture: turn whatever an agent CLI reports about a session
// into token counts and a cost, so the run ledger can price each attempt.
//
// This is best effort by design. Every field is nullable: a launcher that says
// nothing leaves the ledger row unknown, which the scoreboard treats as unknown
// (never as zero). Two shapes are understood:
//
//   1. structured JSON (one object, or a JSONL stream of session events such as
//      `step_finish`), where token and cost fields are found by name;
//   2. a plain-text `LastUsage: InputTokens: N, OutputTokens: N, CostUsd: N`
//      line, which some `inspect`-style commands print.
//
// Nothing here names a vendor: adapters pass their own text in.
import type { PriceTable } from "../scorecard/prices.ts";
import { costOf } from "../scorecard/prices.ts";

export interface UsageTokens {
  input: number | null;
  output: number | null;
  total: number | null;
}

export interface SessionUsage {
  tokens: UsageTokens;
  /** Cost the launcher itself reported, in USD; null when it did not. */
  costUsd: number | null;
}

export function emptyUsage(): SessionUsage {
  return { tokens: { input: null, output: null, total: null }, costUsd: null };
}

/**
 * Recursively collect token counts by key name (`input_tokens`, `tokens.total`,
 * or a nested `tokens: { input, output, total }` object).
 */
export function findTokens(
  obj: unknown,
  acc: UsageTokens = { input: null, output: null, total: null },
  tokenScope = false,
): UsageTokens {
  if (!obj || typeof obj !== "object") return acc;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = k.toLowerCase();
    const nestedTokenScope = tokenScope || key.includes("token");
    if (typeof v === "number" && Number.isFinite(v)) {
      if (key.includes("input") && nestedTokenScope) acc.input = v;
      else if (key.includes("output") && nestedTokenScope) acc.output = v;
      else if (key.includes("total") && nestedTokenScope) acc.total = v;
    } else if (v && typeof v === "object") findTokens(v, acc, nestedTokenScope);
  }
  return acc;
}

/** First numeric cost field in an object tree (`cost`, `cost_usd`, `costUsd`, ...). */
export function findCost(obj: unknown): number | null {
  if (!obj || typeof obj !== "object") return null;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = k.toLowerCase().replace(/[_-]/g, "");
    if (typeof v === "number" && Number.isFinite(v) && (key === "cost" || key === "costusd" || key === "totalcost")) {
      return v;
    }
    if (v && typeof v === "object") {
      const nested = findCost(v);
      if (nested !== null) return nested;
    }
  }
  return null;
}

function numberAfter(text: string, label: RegExp): number | null {
  const m = text.match(label);
  if (!m) return null;
  const n = Number(m[1].replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * Parse a plain-text usage line, for example:
 *
 *   LastUsage: InputTokens: 1200, OutputTokens: 340, CostUsd: 0.0042
 *
 * Deliberately tolerant: separators may be `:`, `=` or spaces, and the line
 * may be surrounded by any other output.
 */
export function parseUsageText(text: string): SessionUsage {
  const out = emptyUsage();
  const line = text.split(/\r?\n/).find((l) => /last.?usage|usage/i.test(l) && /token/i.test(l)) ?? text;
  out.tokens.input = numberAfter(line, /input\s*tokens?\s*[:=]?\s*([\d.,]+)/i);
  out.tokens.output = numberAfter(line, /output\s*tokens?\s*[:=]?\s*([\d.,]+)/i);
  out.tokens.total = numberAfter(line, /total\s*tokens?\s*[:=]?\s*([\d.,]+)/i);
  out.costUsd = numberAfter(line, /cost\s*(?:usd)?\s*[:=]?\s*\$?([\d.]+)/i);
  if (out.tokens.total === null && out.tokens.input !== null && out.tokens.output !== null) {
    out.tokens.total = out.tokens.input + out.tokens.output;
  }
  return out;
}

/** Add two usage readings; unknown stays unknown unless the other side reports it. */
export function addUsage(a: SessionUsage, b: SessionUsage): SessionUsage {
  const sum = (x: number | null, y: number | null): number | null =>
    x === null && y === null ? null : (x ?? 0) + (y ?? 0);
  return {
    tokens: {
      input: sum(a.tokens.input, b.tokens.input),
      output: sum(a.tokens.output, b.tokens.output),
      total: sum(a.tokens.total, b.tokens.total),
    },
    costUsd: sum(a.costUsd, b.costUsd),
  };
}

function isStepUsageEvent(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const type = String((value as { type?: unknown }).type ?? "");
  return /step_(finish|end)|session_(result|end)|usage/i.test(type);
}

/**
 * Parse an agent CLI's JSON output. Accepts a single JSON document or a JSONL
 * stream of session events; per-step usage events are summed, so a multi-step
 * session reports its full cost instead of only the last step.
 */
export function parseCliUsage(stdout: string): SessionUsage {
  const text = stdout.trim();
  if (!text) return emptyUsage();

  // One JSON document (pretty or compact).
  try {
    const whole = JSON.parse(text) as unknown;
    const usage = emptyUsage();
    usage.tokens = findTokens(whole);
    usage.costUsd = findCost(whole);
    if (usage.tokens.input !== null || usage.tokens.output !== null || usage.costUsd !== null) return usage;
  } catch { /* not a single document; try JSONL below */ }

  // JSONL: sum usage-bearing events, ignore everything else.
  let summed: SessionUsage | null = null;
  let last: SessionUsage | null = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try { parsed = JSON.parse(trimmed); } catch { continue; }
    const usage = emptyUsage();
    usage.tokens = findTokens(parsed);
    usage.costUsd = findCost(parsed);
    if (usage.tokens.input === null && usage.tokens.output === null && usage.costUsd === null) continue;
    if (isStepUsageEvent(parsed)) summed = summed ? addUsage(summed, usage) : usage;
    last = usage;
  }
  return summed ?? last ?? emptyUsage();
}

/**
 * Estimate a cost when the launcher reported tokens but not cost. A free model
 * is zero; a paid model with no price entry stays null (unknown, never invented).
 */
export function estimateCostUsd(
  prices: PriceTable | null,
  model: string,
  tokens: UsageTokens,
): number | null {
  return costOf(prices, model, tokens.input, tokens.output);
}
