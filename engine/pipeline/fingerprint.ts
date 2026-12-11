// Tool-stage idempotency: fingerprint sidecars for `kind: tool` stages.
//
// A tool stage is expensive (render) or quota-limited (voice synthesis), so a
// later run must not execute it again when nothing it depends on changed. After
// a passing run the runner records a fingerprint next to the reel:
//
//   <reel dir>/.fingerprints/<stage>.json
//   {
//     "version": 1,
//     "stage": "S9",
//     "fingerprint": "<sha256 hex>",
//     "commands": ["<filled command>"],
//     "inputs": [{ "path": "script.json", "sha256": "<sha256 hex>" }],
//     "recordedAt": "<ISO timestamp>"
//   }
//
// The fingerprint is sha256 over a canonical JSON payload of the stage id, the
// filled command string(s), and every declared input with a stable path label
// and its content hash, sorted by path (so renames matter and order is stable).
// A missing, unreadable or malformed record is ignored safely: the stage then
// falls back to the legacy mtime rule below, and to a normal run if that fails.
//
// Legacy fallback: a stage that passed before sidecars existed has no record.
// Its outputs are reused only when every declared output and input exists and
// the oldest output is strictly newer than the newest input. Reusing this way
// backfills the sidecar so the next run takes the hash path.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const FINGERPRINT_VERSION = 1;

export interface FingerprintInput {
  /** Reel-relative (or project-relative / absolute) path: renames change the hash. */
  path: string;
  sha256: string;
}

export interface ToolFingerprintRecord {
  version: number;
  stage: string;
  fingerprint: string;
  commands: string[];
  inputs: FingerprintInput[];
  recordedAt: string;
}

export type ReuseReason = "fingerprint" | "legacy";

export interface ToolReuse {
  reason: ReuseReason;
  /** Current fingerprint and inputs; written back when `reason` is legacy. */
  record: ToolFingerprintRecord;
}

/** Sidecar path for one tool stage under the reel directory. */
export function fingerprintPath(reelDir: string, stageId: string): string {
  return join(reelDir, ".fingerprints", `${stageId}.json`);
}

/** Stable label for a declared input: reel-relative first, then project-relative. */
export function fingerprintPathLabel(absPath: string, reelDir: string, projectRoot: string): string {
  const rel = (base: string): string | null => {
    const r = relative(resolve(base), resolve(absPath));
    if (!r || r.startsWith("..") || isAbsolute(r)) return null;
    return r.split(sep).join("/");
  };
  const inReel = rel(reelDir);
  if (inReel) return inReel;
  const inProject = rel(projectRoot);
  if (inProject) return `project:${inProject}`;
  return resolve(absPath).split(sep).join("/");
}

function sha256File(absPath: string): string {
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

/**
 * Compute the current fingerprint for a tool stage. Returns null when a
 * declared input is missing or unreadable: no reuse is possible then, and the
 * caller runs the command normally.
 */
export function buildToolFingerprint(opts: {
  stage: string;
  commands: string[];
  inputs: string[];
  reelDir: string;
  projectRoot: string;
  now?: Date;
}): ToolFingerprintRecord | null {
  const entries: FingerprintInput[] = [];
  try {
    for (const abs of opts.inputs) {
      if (!existsSync(abs)) return null;
      entries.push({ path: fingerprintPathLabel(abs, opts.reelDir, opts.projectRoot), sha256: sha256File(abs) });
    }
  } catch {
    return null;
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const payload = JSON.stringify({
    version: FINGERPRINT_VERSION,
    stage: opts.stage,
    commands: opts.commands,
    inputs: entries,
  });
  return {
    version: FINGERPRINT_VERSION,
    stage: opts.stage,
    fingerprint: createHash("sha256").update(payload).digest("hex"),
    commands: [...opts.commands],
    inputs: entries,
    recordedAt: (opts.now ?? new Date()).toISOString(),
  };
}

/** Read a sidecar; anything unreadable or malformed counts as "no record". */
export function readToolFingerprint(reelDir: string, stageId: string): ToolFingerprintRecord | null {
  try {
    const raw = JSON.parse(readFileSync(fingerprintPath(reelDir, stageId), "utf8")) as Partial<ToolFingerprintRecord> | null;
    if (!raw || raw.version !== FINGERPRINT_VERSION) return null;
    if (raw.stage !== stageId) return null;
    if (typeof raw.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(raw.fingerprint)) return null;
    if (!Array.isArray(raw.commands) || !raw.commands.every((c) => typeof c === "string")) return null;
    if (!Array.isArray(raw.inputs)) return null;
    const inputs: FingerprintInput[] = [];
    for (const entry of raw.inputs) {
      if (!entry || typeof entry !== "object") return null;
      const { path, sha256 } = entry as FingerprintInput;
      if (typeof path !== "string" || typeof sha256 !== "string") return null;
      inputs.push({ path, sha256 });
    }
    return {
      version: FINGERPRINT_VERSION,
      stage: stageId,
      fingerprint: raw.fingerprint,
      commands: [...raw.commands],
      inputs,
      recordedAt: typeof raw.recordedAt === "string" ? raw.recordedAt : "",
    };
  } catch {
    return null;
  }
}

/** Write a sidecar atomically (temp file + rename) so a crash cannot leave half JSON. */
export function writeToolFingerprint(reelDir: string, record: ToolFingerprintRecord): void {
  const path = fingerprintPath(reelDir, record.stage);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2) + "\n");
  renameSync(tmp, path);
}

/** Drop a stale sidecar after a run whose fingerprint could not be computed. */
export function clearToolFingerprint(reelDir: string, stageId: string): void {
  try {
    rmSync(fingerprintPath(reelDir, stageId), { force: true });
  } catch {
    /* best effort: a missing/unwritable sidecar never blocks a run */
  }
}

function mtimeMs(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Legacy rule: every output and input exists, and the oldest output is strictly
 * newer than the newest input. A copied tree with identical timestamps does not
 * qualify (strictly newer is required). With no declared inputs the input side
 * is vacuously satisfied, mirroring "all declared inputs" literally.
 */
export function outputsNewerThanInputs(outputs: string[], inputs: string[]): boolean {
  if (!outputs.length) return false;
  let newestInput = -Infinity;
  for (const input of inputs) {
    const t = mtimeMs(input);
    if (t === null) return false;
    if (t > newestInput) newestInput = t;
  }
  let oldestOutput = Infinity;
  for (const output of outputs) {
    const t = mtimeMs(output);
    if (t === null) return false;
    if (t < oldestOutput) oldestOutput = t;
  }
  return Number.isFinite(oldestOutput) && oldestOutput > newestInput;
}

/**
 * Decide whether a tool stage can be reused without running its command.
 *
 * Order:
 *   1. every declared output must exist;
 *   2. the current fingerprint must be computable (all declared inputs exist);
 *   3. a recorded fingerprint that matches wins (reason "fingerprint");
 *   4. a recorded but different fingerprint means its inputs/command changed:
 *      run normally, never fall back to mtimes;
 *   5. no record: legacy mtime rule (reason "legacy", caller backfills).
 */
export function checkToolReuse(opts: {
  reelDir: string;
  projectRoot: string;
  stage: string;
  commands: string[];
  inputs: string[];
  outputs: string[];
}): ToolReuse | null {
  if (!opts.outputs.length || !opts.outputs.every((p) => existsSync(p))) return null;
  const current = buildToolFingerprint(opts);
  if (!current) return null;
  const recorded = readToolFingerprint(opts.reelDir, opts.stage);
  if (recorded) {
    return recorded.fingerprint === current.fingerprint ? { reason: "fingerprint", record: current } : null;
  }
  return outputsNewerThanInputs(opts.outputs, opts.inputs) ? { reason: "legacy", record: current } : null;
}
