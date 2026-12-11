// Publisher bridge.
//
// The portal never approves or publishes anything itself: it spawns the
// engine's publish CLI (no shell, argv array only) and reports its output.
// The CLI owns publish.json; this module only reads availability.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { PublisherStatus } from "./portal-types.ts";

export const APPROVE_TIMEOUT_MS = 60_000;
export const PUBLISH_TIMEOUT_MS = 15 * 60_000;

const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 200_000;

export interface PublisherCliOptions {
  repoRoot: string;
  projectRoot: string;
  contentRoot: string;
}

export interface PublisherResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

export type PublisherOutcome =
  | { kind: "done"; result: PublisherResult }
  | { kind: "spawn-error"; message: string };

export function publisherStatus(repoRoot: string): PublisherStatus {
  const available = existsSync(join(repoRoot, "engine", "publish", "cli.ts"));
  return {
    available,
    reason: available ? null : "engine/publish/cli.ts is not installed yet",
  };
}

function truncate(text: string): string {
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n[output truncated]` : text;
}

/** Spawn `engine/publish/cli.ts` with the portal's roots appended to the args. */
export function runPublisherCli(
  options: PublisherCliOptions,
  args: string[],
  timeoutMs: number,
): Promise<PublisherOutcome> {
  return runEngineCli(join(options.repoRoot, "engine", "publish", "cli.ts"), options, args, timeoutMs);
}

/**
 * Spawn an engine CLI (`node --experimental-strip-types <cliPath> ...args`)
 * with the portal's roots appended. execFile with an argv array: no shell.
 */
export function runEngineCli(
  cliPath: string,
  options: PublisherCliOptions,
  args: string[],
  timeoutMs: number,
): Promise<PublisherOutcome> {
  const argv = [
    "--experimental-strip-types",
    cliPath,
    ...args,
    "--content-root",
    options.contentRoot,
    "--project-root",
    options.projectRoot,
  ];

  return new Promise((resolvePromise) => {
    execFile(
      process.execPath,
      argv,
      {
        cwd: options.projectRoot,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const out = truncate(String(stdout ?? ""));
        const err = truncate(String(stderr ?? ""));
        if (!error) {
          resolvePromise({ kind: "done", result: { ok: true, code: 0, stdout: out, stderr: err } });
          return;
        }

        const code = typeof error.code === "number" ? error.code : null;
        const killed = error.killed === true || typeof error.signal === "string";
        if (code === null && !killed) {
          // Spawn failure (missing node binary, permissions): not a CLI verdict.
          resolvePromise({ kind: "spawn-error", message: error.message });
          return;
        }

        resolvePromise({
          kind: "done",
          result: {
            ok: code === 0,
            code,
            stdout: out,
            stderr: err || (killed ? "command was terminated (timeout or signal)" : ""),
          },
        });
      },
    );
  });
}
