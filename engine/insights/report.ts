// Deterministic per-reel report: per-view rates at a matched age, ranked
// against the account's own rolling median. No model involved.
//
// Honesty rules baked in:
//   - a reel younger than the report age is "immature": shown, never ranked;
//   - a lift percentage is printed only when the baseline has >= min_n_for_lift
//     reels for that metric; below that the report says above/below and k of n;
//   - a missing metric stays null (never coerced to 0).
import { listReelIds, readSnapshots, reelDurationSec, reelTitle } from "./store.ts";
import { INSIGHT_PLATFORMS, type InsightPlatform, type InsightsConfig, type Snapshot } from "./types.ts";

export const RATE_METRICS = [
  "likes_per_view", "comments_per_view", "shares_per_view", "saves_per_view", "view_pct", "skip_rate",
] as const;
export type RateMetric = typeof RATE_METRICS[number];
/** Metrics where a lower value is better. */
const LOWER_IS_BETTER = new Set<RateMetric>(["skip_rate"]);

export interface MetricRank {
  value: number | null;
  median: number | null;
  /** Reels in the baseline with a value for this metric (including this one when matched). */
  n: number;
  /** 1 = best in the baseline. Null when unranked (immature or no value). */
  rank: number | null;
  vs_median: "above" | "below" | "equal" | null;
  /** Relative difference to the median, percent; only when n >= min_n_for_lift. */
  lift_pct: number | null;
}

export interface ReportRow {
  reel_id: string;
  title: string | null;
  platform: InsightPlatform;
  published_at: string;
  age_hours: number;
  /** True when the snapshot is at or after the report age. */
  matched: boolean;
  views: number | null;
  reach: number | null;
  duration_sec: number | null;
  view_pct_source: "native" | "derived" | null;
  rates: Record<RateMetric, MetricRank>;
  /** "k of n metrics above the rolling median" (better side, direction-aware). */
  above_median: { above: number; compared: number };
  missing: string[];
}

export interface Report {
  generated_at: string;
  report_age_hours: number;
  rolling_window: number;
  min_n_for_lift: number;
  n_reels: number;
  n_with_data: number;
  baseline: Record<InsightPlatform, { n: number; medians: Record<RateMetric, number | null> }>;
  rows: ReportRow[];
  notes: string[];
}

function perView(value: number | null | undefined, views: number | null | undefined): number | null {
  if (value === null || value === undefined || !views || views <= 0) return null;
  return value / views;
}

export function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/** The snapshot to report: earliest at/after the report age, else the latest (immature). */
export function pickMatched(snaps: Snapshot[], reportAge: number): { snap: Snapshot; matched: boolean } | null {
  if (!snaps.length) return null;
  const sorted = [...snaps].sort((a, b) => a.age_hours - b.age_hours);
  const at = sorted.find((s) => s.age_hours >= reportAge);
  return at ? { snap: at, matched: true } : { snap: sorted[sorted.length - 1], matched: false };
}

/** Per-view rates for one snapshot. avg % viewed is native, else avg watch sec / duration. */
export function normalise(snap: Snapshot, durationSec: number | null): {
  rates: Record<RateMetric, number | null>; viewPctSource: "native" | "derived" | null; duration: number | null;
} {
  const m = snap.metrics;
  const duration = durationSec ?? (typeof m.duration_sec === "number" && m.duration_sec > 0 ? m.duration_sec : null);
  let viewPct: number | null = null;
  let viewPctSource: "native" | "derived" | null = null;
  if (typeof m.avg_view_pct === "number") {
    viewPct = m.avg_view_pct;
    viewPctSource = "native";
  } else if (typeof m.avg_watch_sec === "number" && duration && duration > 0) {
    viewPct = (m.avg_watch_sec / duration) * 100;
    viewPctSource = "derived";
  }
  return {
    rates: {
      likes_per_view: perView(m.likes, m.views),
      comments_per_view: perView(m.comments, m.views),
      shares_per_view: perView(m.shares, m.views),
      saves_per_view: perView(m.saves, m.views),
      view_pct: viewPct,
      skip_rate: typeof m.skip_rate === "number" ? m.skip_rate : null,
    },
    viewPctSource,
    duration,
  };
}

function round(v: number | null, digits = 4): number | null {
  if (v === null || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export function buildReport(contentRoot: string, cfg: InsightsConfig, now: Date = new Date()): Report {
  const reelIds = listReelIds(contentRoot);
  interface Draft { row: Omit<ReportRow, "rates" | "above_median">; raw: Record<RateMetric, number | null> }
  const drafts: Draft[] = [];
  const reelsWithData = new Set<string>();
  for (const reelId of reelIds) {
    const duration = reelDurationSec(contentRoot, reelId);
    for (const platform of INSIGHT_PLATFORMS) {
      const picked = pickMatched(readSnapshots(contentRoot, reelId, platform), cfg.report_age_hours);
      if (!picked) continue;
      reelsWithData.add(reelId);
      const n = normalise(picked.snap, duration);
      drafts.push({
        row: {
          reel_id: reelId, title: reelTitle(contentRoot, reelId), platform,
          published_at: picked.snap.published_at, age_hours: picked.snap.age_hours, matched: picked.matched,
          views: picked.snap.metrics.views, reach: picked.snap.metrics.reach, duration_sec: n.duration,
          view_pct_source: n.viewPctSource, missing: picked.snap.missing,
        },
        raw: n.rates,
      });
    }
  }

  const baseline = {} as Report["baseline"];
  const rows: ReportRow[] = [];
  for (const platform of INSIGHT_PLATFORMS) {
    const mine = drafts.filter((d) => d.row.platform === platform)
      .sort((a, b) => a.row.published_at.localeCompare(b.row.published_at) || a.row.reel_id.localeCompare(b.row.reel_id));
    const window = mine.filter((d) => d.row.matched).slice(-cfg.rolling_window);
    const medians = {} as Record<RateMetric, number | null>;
    for (const metric of RATE_METRICS) {
      medians[metric] = median(window.map((d) => d.raw[metric]).filter((v): v is number => v !== null));
    }
    baseline[platform] = { n: window.length, medians: Object.fromEntries(RATE_METRICS.map((m) => [m, round(medians[m])])) as Record<RateMetric, number | null> };

    for (const d of mine) {
      const inWindow = window.includes(d);
      const rates = {} as Record<RateMetric, MetricRank>;
      let above = 0;
      let compared = 0;
      for (const metric of RATE_METRICS) {
        const value = d.raw[metric];
        const pool = window.map((w) => w.raw[metric]).filter((v): v is number => v !== null);
        const med = medians[metric];
        const rank: MetricRank = { value: round(value), median: round(med), n: pool.length, rank: null, vs_median: null, lift_pct: null };
        if (value !== null && med !== null && d.row.matched && inWindow) {
          const lower = LOWER_IS_BETTER.has(metric);
          const better = pool.filter((v) => (lower ? v < value : v > value)).length;
          rank.rank = better + 1;
          const diff = value - med;
          rank.vs_median = Math.abs(diff) < 1e-12 ? "equal" : (lower ? diff < 0 : diff > 0) ? "above" : "below";
          if (pool.length >= cfg.min_n_for_lift && med !== 0) rank.lift_pct = round(((value - med) / Math.abs(med)) * 100, 1);
          compared++;
          if (rank.vs_median === "above") above++;
        }
        rates[metric] = rank;
      }
      rows.push({ ...d.row, rates, above_median: { above, compared } });
    }
  }

  const notes: string[] = [];
  for (const platform of INSIGHT_PLATFORMS) {
    const n = baseline[platform].n;
    if (n > 0 && n < cfg.min_n_for_lift) {
      notes.push(`${platform}: baseline has ${n} matched reel(s) (< ${cfg.min_n_for_lift}); no lift percentages are shown, only above/below and rank.`);
    }
  }
  if (rows.some((r) => !r.matched)) notes.push(`reels younger than ${cfg.report_age_hours}h are immature: shown but not ranked.`);
  if (rows.some((r) => r.view_pct_source === "derived")) notes.push("view% marked * is derived: avg watch seconds / reel duration.");

  return {
    generated_at: now.toISOString(),
    report_age_hours: cfg.report_age_hours,
    rolling_window: cfg.rolling_window,
    min_n_for_lift: cfg.min_n_for_lift,
    n_reels: reelIds.length,
    n_with_data: reelsWithData.size,
    baseline,
    rows,
    notes,
  };
}

function pct(v: number | null, digits = 2): string {
  return v === null ? "-" : `${(v * 100).toFixed(digits)}%`;
}

function cell(rank: MetricRank, format: (v: number | null) => string): string {
  if (rank.value === null) return "-";
  let s = format(rank.value);
  if (rank.rank !== null) s += ` #${rank.rank}/${rank.n}`;
  if (rank.lift_pct !== null) s += ` (${rank.lift_pct >= 0 ? "+" : ""}${rank.lift_pct}%)`;
  return s;
}

/** Plain-text table, stable for a given input. */
export function formatReport(report: Report): string {
  const header = ["reel", "platform", "age_h", "matched", "views", "likes/v", "comments/v", "shares/v", "saves/v", "view%", "skip", "vs median"];
  const lines: string[][] = [header];
  for (const r of report.rows) {
    lines.push([
      r.reel_id, r.platform, String(Math.round(r.age_hours)), r.matched ? "yes" : "immature",
      r.views === null ? "-" : String(r.views),
      cell(r.rates.likes_per_view, (v) => pct(v)),
      cell(r.rates.comments_per_view, (v) => pct(v)),
      cell(r.rates.shares_per_view, (v) => pct(v)),
      cell(r.rates.saves_per_view, (v) => pct(v)),
      cell(r.rates.view_pct, (v) => (v === null ? "-" : `${v.toFixed(1)}${r.view_pct_source === "derived" ? "*" : ""}`)),
      cell(r.rates.skip_rate, (v) => (v === null ? "-" : v.toFixed(1))),
      r.above_median.compared ? `${r.above_median.above}/${r.above_median.compared} above` : "-",
    ]);
  }
  const widths = header.map((_, i) => Math.max(...lines.map((l) => l[i].length)));
  const out = [
    `insights report (matched age ${report.report_age_hours}h, rolling median of the last ${report.rolling_window} matched reels per platform)`,
    `reels: ${report.n_reels}, with data: ${report.n_with_data}; baseline n: ${INSIGHT_PLATFORMS.map((p) => `${p}=${report.baseline[p].n}`).join(", ")}`,
    "",
    ...lines.map((l) => l.map((c, i) => c.padEnd(widths[i])).join("  ").trimEnd()),
  ];
  if (!report.rows.length) out.push("(no snapshots yet: run collect after a reel is published)");
  if (report.notes.length) out.push("", ...report.notes.map((n) => `note: ${n}`));
  return out.join("\n") + "\n";
}
