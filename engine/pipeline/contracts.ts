// Pack-declared contracts the engine can check or feed to a prompt without
// asking a model to remember them.
//
//   script_defaults:  binding `meta.format` / `meta.pace_profile` the scene
//                     director must write (checked mechanically by S6g).
//   needs_asset[]:    the props the scene plan says it cannot show; a non-empty
//                     list (or a scene-director defect owned by prop-artist)
//                     must run S7. Parsing the array, never sniffing a string,
//                     is what makes the trigger fail closed.
//   always_include:   pack/project-relative files included in full (never
//                     clipped) in EVERY stage prompt (the owner's standing
//                     rules live in a file the stages actually read).
//   soft_include:     [{path, stages, heading?}] optional data-driven guidance for
//                     the listed stages only; missing file = omitted, content capped.
//   golden_reels:     accepted story/script/timing/QA examples a writer may
//                     match in shape and never in content.
//   acceptance:       the numbers a reviewer must judge against, declared by the
//                     pack instead of hard-coded in a skill.
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import yaml from "js-yaml";

/**
 * Characters of a non-binding included file (a golden reference, an acceptance
 * file) kept in a prompt. Binding files (`always_include`, pack lessons) are
 * never clipped: an owner's rulebook must reach the writer whole, or a model
 * that does not read the rest silently loses the rules past the cut.
 * A pack may override this with `inline_cap` in pack.yaml.
 */
export const DEFAULT_INLINE_CAP = 8000;
/** Characters of the whole golden-reference section. */
const GOLDEN_CAP = 24000;
/**
 * Loud failure threshold for one composed prompt. A binding file large enough
 * to push a prompt past this is an error naming that file, never a silent cut.
 */
export const DEFAULT_MAX_PROMPT_CHARS = 120000;

function readIf(path: string): string | null {
  try {
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

export function readPackYaml(packDir: string): Record<string, unknown> {
  const text = readIf(join(packDir, "pack.yaml"));
  if (!text) return {};
  try {
    const raw = yaml.load(text);
    return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function asString(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

/** Resolve a pack-declared relative path; absolute paths pass through. */
function packPath(packDir: string, rel: string): string {
  return isAbsolute(rel) ? rel : resolve(join(packDir, rel));
}

function clip(text: string, cap = DEFAULT_INLINE_CAP): string {
  if (text.length <= cap) return text;
  return `${text.slice(0, cap)}\n… [truncated at ${cap} characters; read the file for the rest]`;
}

/** The pack's `inline_cap` (positive integer), else the engine default. */
export function packInlineCap(packDir: string): number {
  const raw = readPackYaml(packDir).inline_cap;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_INLINE_CAP;
}

// ---------------------------------------------------------------------------
// script_defaults — binding meta.format / meta.pace_profile (R1)
// ---------------------------------------------------------------------------

export interface ScriptDefaults {
  format: string;
  pace_profile: string;
}

/** The pack's binding scene-plan defaults, or null when the pack declares none. */
export function packScriptDefaults(packDir: string): ScriptDefaults | null {
  const raw = readPackYaml(packDir).script_defaults;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const format = asString(o.format ?? o.meta_format);
  const pace = asString(o.pace_profile);
  if (!format || !pace) return null;
  return { format, pace_profile: pace };
}

export interface ContractResult {
  ok: boolean;
  /** One line naming the mismatch (or the pass) — this is what a fix round receives. */
  message: string;
}

/**
 * Mechanical check: script.json must carry meta.format and meta.pace_profile
 * exactly as the pack declares them. Runs inside a gate stage so the failure is
 * a cheap, named fix round for the scene director, not a late render review.
 */
export function checkScriptDefaults(scriptJsonPath: string, defaults: ScriptDefaults | null, packId: string): ContractResult {
  if (!defaults) return { ok: true, message: "pack declares no script_defaults; nothing to check" };
  const text = readIf(scriptJsonPath);
  if (text === null) return { ok: false, message: `script_defaults: ${scriptJsonPath} is missing` };
  let parsed: { meta?: Record<string, unknown> };
  try {
    parsed = JSON.parse(text) as { meta?: Record<string, unknown> };
  } catch (e) {
    return { ok: false, message: `script_defaults: ${scriptJsonPath} is not valid JSON (${(e as Error).message})` };
  }
  const meta = parsed?.meta && typeof parsed.meta === "object" ? parsed.meta : {};
  const foundFormat = asString(meta.format);
  const foundPace = asString(meta.pace_profile);
  const problems: string[] = [];
  if (!foundFormat) problems.push(`meta.format is missing (pack ${packId} requires "${defaults.format}")`);
  else if (foundFormat !== defaults.format) problems.push(`meta.format is "${foundFormat}" but pack ${packId} requires "${defaults.format}"`);
  if (!foundPace) problems.push(`meta.pace_profile is missing (pack ${packId} requires "${defaults.pace_profile}")`);
  else if (foundPace !== defaults.pace_profile) problems.push(`meta.pace_profile is "${foundPace}" but pack ${packId} requires "${defaults.pace_profile}"`);
  if (problems.length) {
    return {
      ok: false,
      message: [
        `script_defaults contract failed for pack ${packId}:`,
        ...problems.map((p) => `- ${p}`),
        `Write meta.format "${defaults.format}" and meta.pace_profile "${defaults.pace_profile}" in script.json, then re-run the gate.`,
      ].join("\n"),
    };
  }
  return { ok: true, message: `script_defaults ok (${defaults.format} / ${defaults.pace_profile})` };
}

// ---------------------------------------------------------------------------
// needs_asset — the S7 trigger (R6)
// ---------------------------------------------------------------------------

export interface NeedsAssetResult {
  needsAsset: boolean;
  /** Named assets/missing objects, for the ledger and the S7 prompt. */
  items: string[];
  /** Why the flag is true: "needs_asset[]", "prop-artist defect", "literal marker". */
  sources: string[];
}

function itemLabel(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    for (const key of ["id", "prop", "name", "object", "label"]) {
      const s = asString(o[key]);
      if (s) return s;
    }
  }
  return "";
}

function defectList(raw: unknown): { owning_stage?: string; severity?: string; message?: string }[] {
  return Array.isArray(raw) ? (raw as { owning_stage?: string; severity?: string; message?: string }[]) : [];
}

/**
 * Decide whether the prop-artist must run, from artifacts rather than a string
 * sniff: `script.json.needs_asset[]` (the contract) plus any scene-director
 * review defect owned by the prop-artist stage. A malformed script.json is not
 * silently "no assets": it is left to the S6g gate that already failed, and the
 * literal NEEDS-ASSET marker is still honoured for older scene plans.
 */
export function readNeedsAsset(reelDir: string): NeedsAssetResult {
  const items: string[] = [];
  const sources: string[] = [];
  const scriptPath = join(reelDir, "script.json");
  const text = readIf(scriptPath);
  let parsed: { needs_asset?: unknown } | null = null;
  if (text !== null) {
    try { parsed = JSON.parse(text) as { needs_asset?: unknown }; } catch { parsed = null; }
  }
  const list = Array.isArray(parsed?.needs_asset) ? parsed!.needs_asset : [];
  for (const entry of list) {
    const label = itemLabel(entry);
    if (label) items.push(label);
  }
  if (list.length) sources.push("needs_asset[]");
  if (text && !list.length && /NEEDS-ASSET/.test(text)) sources.push("literal NEEDS-ASSET marker");

  const reviewPath = join(reelDir, "reviews", "scene-director.json");
  const reviewText = readIf(reviewPath);
  if (reviewText) {
    try {
      const review = JSON.parse(reviewText) as { defects?: unknown };
      for (const d of defectList(review.defects)) {
        const owner = asString(d.owning_stage).toLowerCase();
        if (!["prop-artist", "s7"].includes(owner)) continue;
        sources.push("scene-director defect owned by prop-artist");
        const msg = asString(d.message);
        if (msg) items.push(msg.slice(0, 160));
      }
    } catch { /* a malformed review is the reviewer retry path's problem */ }
  }
  const unique = [...new Set(items)];
  return { needsAsset: sources.length > 0, items: unique, sources: [...new Set(sources)] };
}

// ---------------------------------------------------------------------------
// Pack content that goes into prompts
// ---------------------------------------------------------------------------

/** One `always_include:` entry, resolved and read (never clipped). */
export interface AlwaysIncludeFile {
  /** The path as written in pack.yaml. */
  name: string;
  /** The file actually read: the pack copy first, then the project copy. Null when neither exists. */
  path: string | null;
  text: string | null;
  /** Both candidates, for the missing-file message. */
  candidates: string[];
}

/**
 * Resolve and read every `always_include:` file in full. Prompt composition
 * pushes one section per file so a size-limit error can name the exact file.
 */
export function packAlwaysIncludeFiles(packDir: string, projectRoot: string): AlwaysIncludeFile[] {
  const raw = readPackYaml(packDir).always_include;
  const entries = Array.isArray(raw) ? raw.map((x) => asString(x)).filter(Boolean) : [];
  return entries.map((entry) => {
    const inPack = packPath(packDir, entry);
    const inProject = isAbsolute(entry) ? entry : resolve(join(projectRoot, entry));
    const file = existsSync(inPack) ? inPack : inProject;
    const text = readIf(file);
    return { name: entry, path: text === null ? null : file, text, candidates: [inPack, inProject] };
  });
}

/** `always_include:` files, in full, for every stage prompt. */
export function packAlwaysInclude(packDir: string, projectRoot: string): string {
  const files = packAlwaysIncludeFiles(packDir, projectRoot);
  if (!files.length) return "";
  const blocks = files.map(({ name, text, candidates }) => text === null
    ? `### ${name}\n\n(missing: neither ${candidates[0]} nor ${candidates[1]} exists — record a blocking defect, do not invent it)`
    : `### ${name}\n\n${text}`);
  return [
    "## Always include (binding pack rules)",
    "These files are part of every stage prompt, complete and unclipped. They override a conflicting default elsewhere in this prompt.",
    "",
    ...blocks,
  ].join("\n");
}

/** Default cap (characters) for one `soft_include` file. */
export const DEFAULT_SOFT_INCLUDE_CAP = 12000;

/** The pack's `soft_include_cap` (positive integer), else the engine default. */
export function packSoftIncludeCap(packDir: string): number {
  const raw = readPackYaml(packDir).soft_include_cap;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_SOFT_INCLUDE_CAP;
}

export interface SoftIncludeCtx {
  stageId: string;
  agent: string;
  contentRoot: string;
  projectRoot: string;
  /** Overrides the pack's `soft_include_cap`. */
  cap?: number;
  /** Optional debug logger; called when a file is skipped. */
  debug?: (message: string) => void;
}

/**
 * `soft_include:` entries (`{ path, stages, heading? }`) for one stage. Soft
 * guidance only: a missing or empty file is silently omitted (never a defect),
 * content is capped at `soft_include_cap` with an explicit note, and an entry
 * only reaches the stages it lists (stage ids or agent names). `path` supports
 * the `{contentRoot}` and `{packDir}` placeholders; other relative paths resolve
 * like `always_include` (pack directory first, then project root).
 * Returns one section text per included file.
 */
export function packSoftIncludeSections(packDir: string, ctx: SoftIncludeCtx): string[] {
  const raw = readPackYaml(packDir).soft_include;
  if (!Array.isArray(raw)) return [];
  const cap = ctx.cap && ctx.cap > 0 ? ctx.cap : packSoftIncludeCap(packDir);
  const wanted = new Set([ctx.stageId, ctx.agent].map((x) => x.toLowerCase()));
  const out: string[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const rel = asString(o.path);
    const stages = Array.isArray(o.stages) ? o.stages.map((x) => asString(x).toLowerCase()).filter(Boolean) : [];
    if (!rel || !stages.some((s) => wanted.has(s))) continue;
    const expanded = rel.replace(/\{(contentRoot|packDir)\}/g, (_m, k: string) => (k === "contentRoot" ? ctx.contentRoot : packDir));
    const inPack = packPath(packDir, expanded);
    const inProject = isAbsolute(expanded) ? expanded : resolve(join(ctx.projectRoot, expanded));
    const file = existsSync(inPack) ? inPack : inProject;
    const text = readIf(file)?.trim();
    if (!text) {
      ctx.debug?.(`soft_include ${rel}: missing or empty (${file}); omitted`);
      continue;
    }
    const body = text.length > cap
      ? `${text.slice(0, cap)}\n… [soft guidance truncated at ${cap} characters; read ${file} for the rest]`
      : text;
    out.push(`### ${asString(o.heading) || rel}\n\n${body}`);
  }
  return out;
}

/** `golden_reels:` accepted examples, shape only (clipped: reference, not binding rules). */
export function packGoldenReels(packDir: string, cap = packInlineCap(packDir)): string {
  const raw = readPackYaml(packDir).golden_reels;
  if (!Array.isArray(raw) || !raw.length) return "";
  const blocks: string[] = [];
  let budget = GOLDEN_CAP;
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const o = entry as Record<string, unknown>;
    const id = asString(o.id) || "(unnamed reference)";
    const lines: string[] = [`### Reference ${id}`];
    for (const key of ["story", "script", "voice_plan", "qa"] as const) {
      const rel = asString(o[key]);
      if (!rel) continue;
      const file = packPath(packDir, rel);
      const text = readIf(file);
      if (text === null) {
        lines.push(`- ${key}: ${rel} (missing — do not invent it)`);
        continue;
      }
      const kept = clip(text, Math.max(0, Math.min(cap, budget)));
      budget -= kept.length;
      lines.push(`- ${key}: ${rel}\n\n\`\`\`\n${kept}\n\`\`\``);
      if (budget <= 0) break;
    }
    blocks.push(lines.join("\n"));
    if (budget <= 0) break;
  }
  if (!blocks.length) return "";
  return [
    "## Golden references (shape, never content)",
    "An accepted reel from this pack is quoted below. Match its structure, its line count and its pace shape. Never copy its topic, facts, jokes, running phrase or lines.",
    "",
    ...blocks,
  ].join("\n");
}

/** `acceptance:` numbers (inline block or a YAML file next to pack.yaml). */
export function packAcceptance(packDir: string, packId: string, cap = packInlineCap(packDir)): string {
  const raw = readPackYaml(packDir).acceptance;
  if (raw == null) return "";
  let body = "";
  let source = "";
  if (typeof raw === "string") {
    const file = packPath(packDir, raw);
    const text = readIf(file);
    if (text === null) {
      body = `(missing acceptance file: ${raw})`;
      source = raw;
    } else {
      body = clip(text, cap);
      source = raw;
    }
  } else if (typeof raw === "object" && !Array.isArray(raw)) {
    body = yaml.dump(raw, { lineWidth: 100 });
    source = "pack.yaml#acceptance";
  } else {
    return "";
  }
  return [
    "## Acceptance numbers (binding, from the pack)",
    `Source: packs/${packId}/${source}. These numbers are the gate. A fixed number elsewhere in this prompt is only a fallback; where they disagree, this block wins.`,
    "",
    "```yaml",
    body.trim(),
    "```",
  ].join("\n");
}
