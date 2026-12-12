// Price table: model id -> USD per 1M tokens, loaded from user-editable YAML.
//
// Nothing here guesses a price. An unlisted model costs null (unknown) and is
// excluded from money totals; a `free` entry costs 0. Lookup is canonical, so the
// same entry covers provider prefixes and trailing version suffixes.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import yaml from "js-yaml";
import { canonical } from "../pipeline/models.ts";
import { coerceRoots, type EngineRoots } from "../pipeline/paths.ts";

export interface PriceEntry {
  input_per_million: number;
  output_per_million: number;
  free: boolean;
}

export interface PriceTable {
  currency: string;
  models: Map<string, PriceEntry>;
  /** File the table came from, or null for an empty table. */
  source: string | null;
}

interface RawPriceEntry {
  input?: number | string;
  output?: number | string;
}

function numberOrNull(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

function isFree(v: unknown): boolean {
  if (typeof v === "string") return v.trim().toLowerCase() === "free";
  return v === 0;
}

/** Parse a raw price table (already YAML-decoded). Exported for tests. */
export function parsePriceTable(raw: unknown, source: string | null = null): PriceTable {
  const models = new Map<string, PriceEntry>();
  const body = (raw ?? {}) as { currency?: unknown; models?: Record<string, unknown> };
  for (const [model, value] of Object.entries(body.models ?? {})) {
    let entry: PriceEntry;
    if (isFree(value)) {
      entry = { input_per_million: 0, output_per_million: 0, free: true };
    } else {
      const r = (value ?? {}) as RawPriceEntry;
      const input = numberOrNull(r.input);
      const output = numberOrNull(r.output);
      if (input === null && output === null) continue; // unreadable entry: leave the model unknown
      entry = {
        input_per_million: input ?? 0,
        output_per_million: output ?? 0,
        free: (input ?? 1) === 0 && (output ?? 1) === 0,
      };
    }
    models.set(canonical(model), entry);
  }
  const currency = typeof body.currency === "string" && body.currency.trim() ? body.currency.trim() : "USD";
  return { currency, models, source };
}

/** Candidate price files, in lookup order. */
export function priceFileCandidates(roots: EngineRoots, explicit?: string): string[] {
  const out: string[] = [];
  if (explicit) out.push(resolve(explicit.startsWith("~/") ? join(process.env.HOME ?? "", explicit.slice(2)) : explicit));
  if (process.env.REEL_IT_MODEL_PRICES) out.push(resolve(process.env.REEL_IT_MODEL_PRICES));
  out.push(join(roots.projectRoot, "config", "model-prices.yaml"));
  out.push(join(roots.projectRoot, "config", "model-prices.example.yaml"));
  out.push(join(roots.pluginRoot, "config", "model-prices.yaml"));
  out.push(join(roots.pluginRoot, "config", "model-prices.example.yaml"));
  return out;
}

/**
 * Load the price table. Accepts an EngineRoots object or a directory, and an
 * optional explicit file path. Returns null when no file exists, so callers can
 * keep every cost unknown instead of inventing one.
 */
export function loadPriceTable(
  input?: string | EngineRoots | { projectRoot?: string; pluginRoot?: string },
  explicit?: string,
): PriceTable | null {
  const roots = coerceRoots((input ?? {}) as never);
  const file = priceFileCandidates(roots, explicit).find((p) => existsSync(p));
  if (!file) return null;
  try {
    return parsePriceTable(yaml.load(readFileSync(file, "utf8")), file);
  } catch {
    return parsePriceTable({}, file); // unreadable file: unknown prices, still a table
  }
}

function lookup(table: PriceTable, model: string): PriceEntry | null {
  const exact = table.models.get(canonical(model));
  if (exact) return exact;
  return null;
}

/**
 * A model id that declares itself free (`-free`, `:free`, `/free`). Such a
 * model costs zero even before it is listed in the price table; an unlisted
 * paid-looking id stays unknown.
 */
export function looksFree(model: string): boolean {
  return /(?:^|[/:_-])free(?:$|[/:_-])/i.test(model);
}

/**
 * Cost of one attempt in USD. Null when the model has no price entry or the
 * launcher reported no token counts for the side that costs money.
 */
export function costOf(
  table: PriceTable | null,
  model: string,
  tokensIn: number | null | undefined,
  tokensOut: number | null | undefined,
): number | null {
  // A free model is provably zero, with or without a price table and tokens.
  if (looksFree(model)) return 0;
  if (!table) return null;
  const entry = lookup(table, model);
  if (!entry) return null;
  if (tokensIn == null && tokensOut == null) return null;
  if (entry.free) return 0;
  const inTokens = tokensIn ?? 0;
  const outTokens = tokensOut ?? 0;
  return (inTokens * entry.input_per_million + outTokens * entry.output_per_million) / 1_000_000;
}

/** True when the price file exists at all (the scorecard report says so). */
export function priceFileOf(input?: string | EngineRoots): string | null {
  const roots = coerceRoots(input as never);
  return priceFileCandidates(roots).find((p) => existsSync(p)) ?? null;
}
