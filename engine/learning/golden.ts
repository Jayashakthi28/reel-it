// Golden-set loader. Cases live in the pack: the golden file path comes from the
// pack itself (pack.yaml may set golden_cases / golden_path; default
// <pack>/golden/cases.yaml), never from a hard-coded repo location.
//
// cases:
//   - id: kg-example
//     kind: known-good | known-bad
//     input: <path handed to the agent under test; resolved pack-relative first,
//             then project-relative, then plugin-relative — e.g. golden/inputs/x.md>
//     agent: <agent under test, e.g. review-listener>
//     expect:
//       verdict: PASS | FAIL          (PASS + min_scores for known-good; FAIL + fail_on for known-bad)
//       min_scores: {understanding: 8}   (known-good; optional per-key minimum)
//       fail_on: register             (known-bad; the axis the verdict must fail on)
//     note: <optional provenance>
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import yaml from "js-yaml";
import { coerceRoots, packDirOf, resolveLogicalPath, type EngineRoots } from "../pipeline/paths.ts";

export type GoldenKind = "known-good" | "known-bad";

export interface GoldenExpect {
  verdict: "PASS" | "FAIL";
  min_scores?: Record<string, number>;
  fail_on?: string;
}

export interface GoldenCase {
  id: string;
  kind: GoldenKind;
  input: string;
  agent: string;
  expect: GoldenExpect;
  note?: string;
  pack?: string;
}

/** Golden file for a pack directory, honouring an optional pack.yaml override. */
export function goldenFileForPack(packDir: string, fileName = "cases.yaml"): string {
  const packYaml = join(packDir, "pack.yaml");
  if (existsSync(packYaml)) {
    try {
      const raw = yaml.load(readFileSync(packYaml, "utf8")) as Record<string, unknown> | null;
      const declared = raw?.golden_cases ?? raw?.golden_path ?? raw?.golden;
      if (typeof declared === "string" && declared.trim() && !/\.md$/i.test(declared.trim())) {
        const rel = declared.trim();
        return isAbsolute(rel) ? rel : join(packDir, rel);
      }
    } catch { /* fall through to the default location */ }
  }
  return join(packDir, "golden", fileName);
}

/** Golden file for a pack name under the given roots. */
export function goldenFileFor(roots: EngineRoots, pack: string, fileName = "cases.yaml"): string {
  return goldenFileForPack(packDirOf(roots, pack), fileName);
}

/**
 * Resolve a golden case input to an existing file. Search order:
 *   1. pack-relative (e.g. golden/inputs/x.md inside the pack) and pack logical paths
 *   2. project-relative logical path (e.g. packs/<pack>/golden/inputs/x.md, content/...)
 *   3. plugin-relative logical path
 * Returns the first candidate that exists; otherwise throws listing what was tried.
 */
export function resolveGoldenInput(roots: EngineRoots, pack: string, input: string): string {
  const packDir = packDirOf(roots, pack);
  const candidates: string[] = [];
  const push = (p: string) => { if (!candidates.includes(p)) candidates.push(p); };
  if (isAbsolute(input)) push(input);
  else {
    push(join(packDir, input));
    push(join(packDir, "golden", input));
    try { push(resolveLogicalPath(roots, input)); } catch { /* unsafe path: keep others */ }
    push(join(roots.projectRoot, input));
    push(join(roots.pluginRoot, input));
  }
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`golden case input not found: ${input} (tried: ${candidates.join(", ")})`);
}

/** Load + validate a golden YAML file by path. */
export function loadGoldenYaml(filePath: string): GoldenCase[] {
  if (!existsSync(filePath)) throw new Error(`golden cases file not found: ${filePath}`);
  const raw = yaml.load(readFileSync(filePath, "utf8")) as { cases?: unknown[]; pack?: string } | null;
  if (!raw || !Array.isArray(raw.cases)) throw new Error(`${filePath}: expected top-level \`cases:\` list`);
  const pack = raw.pack;
  const cases = raw.cases.map((c, i) => validateCase(c, i, pack, filePath));
  const ids = new Set<string>();
  for (const c of cases) {
    if (ids.has(c.id)) throw new Error(`${filePath}: duplicate case id "${c.id}"`);
    ids.add(c.id);
  }
  return cases;
}

/** Load golden cases for a pack. `input` may be roots+pack, or a pack directory. */
export function loadGoldenCases(input: EngineRoots | string, pack?: string, fileName = "cases.yaml"): GoldenCase[] {
  if (typeof input === "string" && !pack) return loadGoldenYaml(goldenFileForPack(input, fileName));
  const roots = typeof input === "string"
    ? coerceRoots({ projectRoot: input, pluginRoot: input })
    : input;
  return loadGoldenYaml(goldenFileFor(roots, pack as string, fileName));
}

function validateCase(c: unknown, i: number, pack: string | undefined, file: string): GoldenCase {
  const o = (c ?? {}) as Record<string, unknown>;
  const where = `${file} cases[${i}]`;
  const id = str(o.id, `${where}: id required`);
  const kind = str(o.kind, `${where} (${id}): kind required`);
  if (kind !== "known-good" && kind !== "known-bad") throw new Error(`${where} (${id}): kind must be known-good|known-bad, got "${kind}"`);
  const input = str(o.input, `${where} (${id}): input required`);
  const agent = str(o.agent ?? o.agent_under_test, `${where} (${id}): agent required`);
  const e = (o.expect ?? o.expected ?? {}) as Record<string, unknown>;
  const verdictRaw = str(e.verdict ?? (kind === "known-good" ? "PASS" : "FAIL"), `${where} (${id}): expect.verdict required`).toUpperCase();
  const verdict = verdictRaw === "PASS" ? "PASS" : "FAIL";
  if (kind === "known-good" && verdict !== "PASS") throw new Error(`${where} (${id}): known-good expects PASS`);
  if (kind === "known-bad" && verdict !== "FAIL") throw new Error(`${where} (${id}): known-bad expects FAIL`);

  const expect: GoldenExpect = { verdict };
  if (e.min_scores !== undefined) {
    const ms = e.min_scores as Record<string, unknown>;
    if (typeof ms !== "object" || ms === null) throw new Error(`${where} (${id}): min_scores must be a map`);
    expect.min_scores = {};
    for (const [k, v] of Object.entries(ms)) {
      if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${where} (${id}): min_scores.${k} must be a number`);
      expect.min_scores[k] = v;
    }
  }
  const failOn = e.fail_on ?? e.fail_axis ?? e.axis ?? o.fail_on ?? o.fail_axis ?? o.axis;
  if (kind === "known-bad") {
    expect.fail_on = str(failOn, `${where} (${id}): known-bad needs expect.fail_on (the axis X that must still fail)`);
  } else if (failOn !== undefined) expect.fail_on = String(failOn);

  return { id, kind, input, agent, expect, note: o.note === undefined ? undefined : String(o.note), pack };
}

function str(v: unknown, msg: string): string {
  if (typeof v !== "string" || !v.trim()) throw new Error(msg);
  return v.trim();
}
