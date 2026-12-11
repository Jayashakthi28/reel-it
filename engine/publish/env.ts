// Minimal .env support for publishing credentials.
//
// Values are read from the process environment first, then from
// <projectRoot>/.env. Nothing in this module prints a value: callers only see
// key names or booleans. Writes update only the requested keys and preserve
// every other line.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function envFilePath(projectRoot: string): string {
  return join(projectRoot, ".env");
}

function unquote(value: string): string {
  const v = value.trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1);
  }
  return v;
}

/** Parse KEY=value lines. Comments, blank lines and `export KEY=` are accepted. */
export function parseEnvFile(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    out[match[1]] = unquote(match[2]);
  }
  return out;
}

export function loadProjectEnv(projectRoot: string): Record<string, string> {
  return parseEnvFile(envFilePath(projectRoot));
}

/** Process environment wins over the project file. Empty values count as missing. */
export function readSecret(name: string, projectRoot: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const direct = env[name];
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const file = loadProjectEnv(projectRoot)[name];
  return typeof file === "string" && file.trim() ? file.trim() : null;
}

/**
 * Create/update only the given keys in a .env file. A null value leaves the
 * key untouched. The file is written with owner-only permissions on creation.
 */
export function upsertEnvFile(path: string, updates: Record<string, string | null>): string[] {
  for (const [key, value] of Object.entries(updates)) {
    if (typeof value === "string" && /[\r\n]/.test(value)) {
      throw new Error(`refusing to write ${key}: value contains a newline`);
    }
  }
  const existing = existsSync(path) ? readFileSync(path, "utf8") : "";
  const lines = existing ? existing.split(/\r?\n/) : [];
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const written: string[] = [];
  const handled = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
    if (!match) continue;
    const key = match[1];
    if (!(key in updates)) continue;
    handled.add(key);
    const value = updates[key];
    if (value === null) continue;
    lines[i] = `${key}=${value}`;
    written.push(key);
  }
  for (const [key, value] of Object.entries(updates)) {
    if (value === null || handled.has(key)) continue;
    lines.push(`${key}=${value}`);
    written.push(key);
  }

  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n", { mode: 0o600 });
  try {
    chmodSync(path, 0o600);
  } catch { /* best effort: a platform without chmod still gets the file */ }
  return written;
}
