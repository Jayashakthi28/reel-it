// Cost ledger: one entry per stage execution inside pipeline.json; `ledger` prints totals.
import type { LedgerEntry, PipelineState } from "./state.ts";

export function newEntry(stage: string, round: number, model: string | null, agentId: string | null,
  startedAt: string, ttsRequests = 0): LedgerEntry {
  return {
    stage, round, model, agentId, startedAt, finishedAt: null,
    wallClockSec: 0, ttsRequests, renderSec: null,
    tokens: { input: null, output: null, total: null },
  };
}

export function finishEntry(e: LedgerEntry, tokens?: LedgerEntry["tokens"]): void {
  e.finishedAt = new Date().toISOString();
  e.wallClockSec = Math.max(0, (Date.parse(e.finishedAt) - Date.parse(e.startedAt)) / 1000);
  if (e.stage === "S11") e.renderSec = e.wallClockSec;
  if (tokens) e.tokens = tokens;
}

export function totals(s: PipelineState) {
  const t = { entries: s.ledger.length, wallClockSec: 0, ttsRequests: 0, renderSec: 0, tokensIn: 0, tokensOut: 0, tokensKnown: false };
  for (const e of s.ledger) {
    t.wallClockSec += e.wallClockSec;
    t.ttsRequests += e.ttsRequests;
    t.renderSec += e.renderSec ?? 0;
    if (e.tokens.input != null) { t.tokensIn += e.tokens.input; t.tokensKnown = true; }
    if (e.tokens.output != null) { t.tokensOut += e.tokens.output; t.tokensKnown = true; }
  }
  return t;
}

export function formatLedger(s: PipelineState): string {
  const lines: string[] = [
    `Ledger - reel ${s.reelId} (pack ${s.pack})`,
    `stage  round  model                              agent        wall(s)  tts  render(s)  tokens(in/out)  note`,
  ];
  for (const e of s.ledger) {
    const tok = e.tokens.input == null && e.tokens.output == null ? "null"
      : `${e.tokens.input ?? "?"} / ${e.tokens.output ?? "?"}`;
    lines.push([
      e.stage.padEnd(6), String(e.round).padEnd(6), (e.model ?? "-").padEnd(32),
      (e.agentId ?? "-").slice(0, 12).padEnd(13), e.wallClockSec.toFixed(1).padEnd(9),
      String(e.ttsRequests).padEnd(5), (e.renderSec == null ? "-" : e.renderSec.toFixed(1)).padEnd(10), tok.padEnd(15),
      e.reused ? "reused (outputs reused, command not run)" : "-",
    ].join(" "));
  }
  const t = totals(s);
  lines.push(`TOTAL  entries=${t.entries} wall=${t.wallClockSec.toFixed(1)}s ttsRequests=${t.ttsRequests} render=${t.renderSec.toFixed(1)}s` +
    (t.tokensKnown ? ` tokensIn=${t.tokensIn} tokensOut=${t.tokensOut}` : ` tokens=n/a (launcher reported none)`));
  return lines.join("\n");
}
