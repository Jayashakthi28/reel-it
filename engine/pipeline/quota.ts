// Daily voice-request quota. Runtime state lives at <content-root>/.state/quota.json
// (per content root, so a temp root in tests/dry-runs never touches real content).
// The daily limit itself is config (engine config ttsDailyLimit; 0 means unlimited).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface QuotaFile { date: string; used: number; limit: number }

export function quotaPath(contentRoot: string): string {
  return join(contentRoot, ".state", "quota.json");
}

export function todayStr(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function loadQuota(contentRoot: string, limit: number): QuotaFile {
  const p = quotaPath(contentRoot);
  if (existsSync(p)) {
    try {
      const q = JSON.parse(readFileSync(p, "utf8")) as QuotaFile;
      if (q.date === todayStr()) return { date: q.date, used: q.used ?? 0, limit };
    } catch { /* corrupt file: start fresh below */ }
  }
  return { date: todayStr(), used: 0, limit };
}

export function saveQuota(contentRoot: string, q: QuotaFile): void {
  mkdirSync(join(contentRoot, ".state"), { recursive: true });
  writeFileSync(quotaPath(contentRoot), JSON.stringify(q, null, 2) + "\n");
}

export function canSpend(q: QuotaFile, n = 1): boolean {
  if (!q.limit || q.limit <= 0) return true; // 0 = unlimited
  return q.used + n <= q.limit;
}

export function recordSpend(contentRoot: string, limit: number, n = 1): QuotaFile {
  const q = loadQuota(contentRoot, limit);
  q.used += n;
  saveQuota(contentRoot, q);
  return q;
}
