// Small filesystem helpers shared by the portal modules.
//
// Everything here is deliberately tolerant: a partially written reel (a stage
// that crashed mid-write) must never take the portal down, so unreadable files
// read as null and unreadable directories read as empty.
import { readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";

export function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function fileSize(path: string): number | null {
  try {
    const stat = statSync(path);
    return stat.isFile() ? stat.size : null;
  } catch {
    return null;
  }
}

export function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Parsed JSON, or null when the file is missing, unreadable or malformed. */
export function readJsonFile(path: string): unknown | null {
  const text = readTextFile(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** Parsed JSON object, or null when the JSON is not an object. */
export function readJsonObject(path: string): Record<string, unknown> | null {
  return asRecord(readJsonFile(path));
}

/** File basenames in a directory, sorted; symlinks and subdirectories are skipped. */
export function listFiles(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return [];
  }
}

/** True when `target` is `base` itself or sits underneath it. */
export function isInside(base: string, target: string): boolean {
  const b = resolve(base);
  const t = resolve(target);
  return t === b || t.startsWith(b + sep);
}

/** Real path when the entry exists, otherwise null (do not guess for symlink checks). */
export function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/**
 * Containment after resolving symlinks. Use this for anything being served:
 * a symlink placed in a reel directory must not leak a file outside the root.
 */
export function isInsideReal(base: string, target: string): boolean {
  const b = realPath(base);
  const t = realPath(target);
  return b !== null && t !== null && isInside(b, t);
}

export function isInsideRealAny(bases: string[], target: string): boolean {
  const t = realPath(target);
  if (t === null) return false;
  return bases.some((base) => {
    const b = realPath(base);
    return b !== null && isInside(b, t);
  });
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** A string value as-is, or null for any other type. */
export function asString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

/** A trimmed, non-empty string value, or null. */
export function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** A finite integer, or the fallback. */
export function asInt(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

/** Write JSON to a file atomically (via temp file + rename). */
export function writeJsonFile(path: string, data: unknown): void {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  try {
    // Use rename for atomicity on POSIX
    const { renameSync } = require("node:fs");
    renameSync(tmp, path);
  } catch {
    // Fallback: copy and remove
    const { copyFileSync, unlinkSync } = require("node:fs");
    copyFileSync(tmp, path);
    unlinkSync(tmp);
  }
}
