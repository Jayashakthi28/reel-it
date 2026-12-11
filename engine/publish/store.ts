// publish.json read/write and the append-only audit log.
//
// One record per reel lives in the reel directory; the audit is one JSON line
// per publish action under <contentRoot>/publish/audit.jsonl. Writes are
// atomic (write a sibling temp file, then rename) so an interrupted publish
// cannot leave a half-written record.
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { reelDirOf } from "../pipeline/state.ts";
import {
  emptyPublishRecord,
  normalizePublishRecord,
  type AuditEntry,
  type PublishRecord,
} from "./types.ts";

export function publishRecordPathOf(contentRoot: string, reelId: string): string {
  return join(reelDirOf(contentRoot, reelId), "publish.json");
}

export function auditPathOf(contentRoot: string): string {
  return join(contentRoot, "publish", "audit.jsonl");
}

/** Read and normalise a record; null when the reel has never been approved. */
export function readPublishRecord(contentRoot: string, reelId: string): PublishRecord | null {
  const path = publishRecordPathOf(contentRoot, reelId);
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`publish.json is not valid JSON for reel "${reelId}"`);
  }
  return normalizePublishRecord(reelId, raw);
}

export function readOrCreatePublishRecord(contentRoot: string, reelId: string): PublishRecord {
  return readPublishRecord(contentRoot, reelId) ?? emptyPublishRecord(reelId);
}

export function writePublishRecord(contentRoot: string, record: PublishRecord): string {
  const path = publishRecordPathOf(contentRoot, record.reel_id);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, JSON.stringify(record, null, 2) + "\n");
  renameSync(temp, path);
  return path;
}

export function appendAudit(contentRoot: string, entry: AuditEntry): string {
  const path = auditPathOf(contentRoot);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(entry) + "\n");
  return path;
}

/** Read every audit line, skipping malformed lines. */
export function readAudit(contentRoot: string): AuditEntry[] {
  const path = auditPathOf(contentRoot);
  if (!existsSync(path)) return [];
  const out: AuditEntry[] = [];
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as AuditEntry;
      if (parsed && typeof parsed === "object") out.push(parsed);
    } catch { /* a truncated line must not break status */ }
  }
  return out;
}
