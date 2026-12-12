// Prompt composer: SKILL.md + references (rubric/lessons) + pack lessons + pack
// files named by the skill + input paths + a hard footer. Written next to the
// reel (prompts/<stage>-<agent>-r<round>.md) so every launch is auditable.
//
// Skills are read from the plugin's skills/ directory:
//   skills/<agent>/SKILL.md
//   skills/<agent>/references/rubric.md    (if present; legacy rubric.md also accepted)
//   skills/<agent>/references/lessons.md   (if present; legacy lessons.md also accepted)
// The flat legacy <agent>/lessons.md layout is still honoured when present.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";
import {
  DEFAULT_MAX_PROMPT_CHARS, packAcceptance, packAlwaysIncludeFiles, packGoldenReels, packInlineCap,
  packSoftIncludeSections,
} from "./contracts.ts";
import { coerceRoots, packDirOf, type EngineRoots } from "./paths.ts";

/** A composed prompt exceeded the safety limit: fail loudly, naming the section. */
export class PromptTooLargeError extends Error {
  readonly stageId: string;
  readonly section: string;
  readonly total: number;
  readonly limit: number;
  constructor(stageId: string, section: string, total: number, limit: number) {
    super(
      `prompt for stage ${stageId} is ${total} characters, over the ${limit}-character safety limit; ` +
      `the section that pushed it over is "${section}". The engine never clips a binding file silently: ` +
      `shorten that file, or raise inline_cap / max_prompt_chars in the engine config.`,
    );
    this.name = "PromptTooLargeError";
    this.stageId = stageId;
    this.section = section;
    this.total = total;
    this.limit = limit;
  }
}

export interface PromptCtx {
  roots?: EngineRoots;
  skillsDir?: string;
  packDir?: string;
  /** Legacy unified-root shortcuts (project root == plugin root). */
  repoRoot?: string;
  pluginRoot?: string;
  projectRoot?: string;
  pack: string;
  reelId: string;
  stageId: string;
  agent: string;
  round: number;
  model: string;
  inputs: string[];   // resolved absolute paths
  outputs: string[];  // resolved absolute paths
  feedback: unknown | null; // REVISE line_fixes for a redo round
  /** Exact gate output (or schema error) for a recovery round: fix only this. */
  fixNote?: string | null;
  /** Selected plan idea context for early research stages (expand, never shrink). */
  idea?: string | null;
  /** Stage def flags: quote the pack's accepted examples in this prompt. */
  includeGolden?: boolean;
  /** Stage def flags: quote the pack's acceptance numbers in this prompt. */
  acceptanceFromPack?: boolean;
  /** Character cap for non-binding includes (golden references, acceptance). 0 = pack's inline_cap. */
  inlineCap?: number;
  /** Loud failure threshold for the composed prompt (default 120000). */
  maxPromptChars?: number;
  /** Optional debug logger (soft_include files skipped because missing/empty). */
  debug?: (message: string) => void;
}

function readIf(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/** reads_from_pack entries from the SKILL.md frontmatter (pack files the skill needs). */
export function packFilesForSkill(skillText: string): string[] {
  const m = skillText.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return [];
  const fm = yaml.load(m[1]) as { reads_from_pack?: string[] } | null;
  return fm?.reads_from_pack ?? [];
}

interface SkillLayout { dir: string; rubric: string | null; lessons: string | null }

function skillLayout(ctx: PromptCtx, roots: EngineRoots): SkillLayout {
  const skillsDir = ctx.skillsDir ?? roots.skillsDir;
  const primary = join(skillsDir, ctx.agent);
  let dir = primary;
  if (!existsSync(join(primary, "SKILL.md"))) {
    // Legacy single-root layouts (core/agents/<agent>/) still work when present.
    const legacyBases = [ctx.repoRoot, roots.projectRoot, roots.pluginRoot].filter(Boolean) as string[];
    for (const base of legacyBases) {
      const legacy = join(base, "core", "agents", ctx.agent);
      if (existsSync(join(legacy, "SKILL.md"))) { dir = legacy; break; }
    }
  }
  const pick = (...names: string[]) => {
    for (const n of names) { const c = readIf(join(dir, n)); if (c !== null) return c; }
    return null;
  };
  return {
    dir,
    rubric: pick(join("references", "rubric.md"), "rubric.md"),
    lessons: pick(join("references", "lessons.md"), "lessons.md"),
  };
}

interface PromptSection {
  /** What this section is; a size-limit error names it (a file section names the file). */
  label: string;
  text: string;
}

/** Join sections, failing loudly when the prompt passes the safety limit. */
function joinSections(sections: PromptSection[], stageId: string, limit: number): string {
  let total = 1; // the trailing newline
  for (const [i, section] of sections.entries()) {
    total += section.text.length + (i > 0 ? 2 : 0); // "\n\n" joiner
    if (total > limit) throw new PromptTooLargeError(stageId, section.label, total, limit);
  }
  return sections.map((s) => s.text).join("\n\n") + "\n";
}

export function composePrompt(ctx: PromptCtx): string {
  const roots = ctx.roots ?? coerceRoots(
    ctx.repoRoot ? { projectRoot: ctx.repoRoot, pluginRoot: ctx.pluginRoot ?? ctx.repoRoot } : { pluginRoot: ctx.pluginRoot, projectRoot: ctx.projectRoot },
  );
  const layout = skillLayout(ctx, roots);
  const skill = readIf(join(layout.dir, "SKILL.md")) ?? `(no SKILL.md found for ${ctx.agent})`;
  const sections: PromptSection[] = [
    {
      label: "prompt header",
      text: [
        `# ${ctx.stageId} ${ctx.agent} - reel ${ctx.reelId} (pack ${ctx.pack}) - round ${ctx.round}`,
        `Model assigned by the runner: ${ctx.model}. Stage skill below is authoritative.`,
      ].join("\n"),
    },
    { label: `skill ${join(layout.dir, "SKILL.md")}`, text: `## Skill\n\n${skill}` },
  ];
  if (layout.rubric) sections.push({ label: `rubric ${ctx.agent}`, text: `## Rubric (${ctx.agent})\n\n${layout.rubric}` });
  if (layout.lessons) sections.push({ label: `skill lessons ${ctx.agent}`, text: `## Skill lessons (${ctx.agent})\n\n${layout.lessons}` });

  const packDir = ctx.packDir ?? packDirOf(roots, ctx.pack);
  const packLessonsPath = join(packDir, "lessons", `${ctx.agent}.md`);
  const packLessons = readIf(packLessonsPath);
  if (packLessons) sections.push({ label: `pack lessons ${packLessonsPath}`, text: `## Pack lessons (${ctx.agent})\n\n${packLessons}` });

  // Non-binding includes (golden references, acceptance numbers) may be clipped
  // at a configurable cap. Binding files below are always inlined in full.
  const includeCap = ctx.inlineCap && ctx.inlineCap > 0 ? ctx.inlineCap : packInlineCap(packDir);

  // Pack-declared context that must never be optional: the owner's standing
  // rules (every stage), the accepted examples (writer/renderer stages) and the
  // acceptance numbers (the final review). Data, not model memory.
  const alwaysInclude = packAlwaysIncludeFiles(packDir, roots.projectRoot);
  if (alwaysInclude.length) {
    sections.push({
      label: "always_include header",
      text: [
        "## Always include (binding pack rules)",
        "These files are part of every stage prompt, complete and unclipped. They override a conflicting default elsewhere in this prompt.",
      ].join("\n"),
    });
    for (const file of alwaysInclude) {
      const text = file.text === null
        ? `(missing: neither ${file.candidates[0]} nor ${file.candidates[1]} exists — record a blocking defect, do not invent it)`
        : file.text;
      sections.push({
        label: file.path ? `always_include ${file.name} (${file.path})` : `always_include ${file.name}`,
        text: `### ${file.name}\n\n${text}`,
      });
    }
  }
  // Soft, stage-scoped guidance (data-driven learnings). Never binding, never a
  // defect when absent, capped; only the stages an entry lists see it.
  const soft = packSoftIncludeSections(packDir, {
    stageId: ctx.stageId, agent: ctx.agent, contentRoot: roots.contentRoot,
    projectRoot: roots.projectRoot, debug: ctx.debug,
  });
  if (soft.length) {
    sections.push({
      label: "soft_include header",
      text: [
        "## Soft guidance (data-driven learnings; follow when consistent with the binding rules above; binding rules win on conflict)",
        "This is optional, evidence-based advice, not a rule. Do not record a defect for ignoring it, and never let it override a binding rule.",
      ].join("\n"),
    });
    soft.forEach((text, i) => sections.push({ label: `soft_include #${i + 1}`, text }));
  }
  if (ctx.includeGolden) {
    const golden = packGoldenReels(packDir, includeCap);
    if (golden) sections.push({ label: `golden_reels (${packDir})`, text: golden });
  }
  if (ctx.acceptanceFromPack) {
    const acceptance = packAcceptance(packDir, ctx.pack, includeCap);
    if (acceptance) sections.push({ label: `acceptance (${packDir})`, text: acceptance });
  }

  const packFiles = packFilesForSkill(skill);
  if (packFiles.length) {
    const lines = packFiles.map((entry) => {
      const clean = entry.replace(/\s*\(.*\)\s*$/, "").trim();
      const p = join(packDir, clean);
      if (!existsSync(p)) return `- packs/${ctx.pack}/${clean} (missing in this pack - note it, do not invent it)`;
      if (clean.endsWith("/")) {
        const names = readdirSync(p).slice(0, 40).join(", ");
        return `- packs/${ctx.pack}/${clean} (directory: ${names})`;
      }
      return `- packs/${ctx.pack}/${clean} (read this file)`;
    });
    sections.push({ label: "pack files to read", text: `## Pack files to read first\n\n${lines.join("\n")}` });
  }

  if (ctx.feedback) {
    sections.push({
      label: "previous review fixes",
      text: `## Fixes required by the previous review round\n\nApply these exact line-level fixes:\n\n\`\`\`json\n${JSON.stringify(ctx.feedback, null, 2)}\n\`\`\``,
    });
  }
  if (ctx.fixNote) {
    sections.push({
      label: "fix round note",
      text: [
        `## Fix round: fix only what is listed here`,
        `The previous attempt at this stage failed. Keep everything that already passed; change only what is listed below, then rewrite the outputs above.`,
        ``,
        "```",
        ctx.fixNote.trim().slice(0, 4000),
        "```",
      ].join("\n"),
    });
  }
  if (ctx.idea) {
    sections.push({
      label: "selected idea context",
      text: [
        "## Selected idea (research context; expand and refine, never shrink)",
        "This reel was picked by the nightly scout. Use the sources and the why-now framing below.",
        "You may expand, sharpen or reframe the idea and add stronger sources, but keep it the same story.",
        "Do not fall back to a generic topic, and do not drop a source without replacing it.",
        "",
        ctx.idea.trim(),
      ].join("\n"),
    });
  }
  sections.push({ label: "inputs", text: `## Inputs\n\n${ctx.inputs.map((i) => `- ${i}`).join("\n") || "- (none)"}` });
  sections.push({ label: "outputs", text: `## Outputs to write\n\n${ctx.outputs.map((o) => `- ${o}`).join("\n") || "- (none)"}` });
  sections.push({
    label: "runner constraints",
    text: [
      `## Runner constraints (hard)`,
      `- Write outputs only to the paths above. Write review files in the JSON shape the skill requires (see its contract references).`,
      `- No git commands. No paid APIs. Do the stage work yourself in this run; do not delegate it to subagents unless the skill says otherwise.`,
      `- Stay inside the pack and contract rules named above; if a required file is missing, record a blocking defect instead of inventing it.`,
      `- Context first: use graphify query for codebase questions before broad file reading.`,
    ].join("\n"),
  });
  const limit = ctx.maxPromptChars && ctx.maxPromptChars > 0 ? ctx.maxPromptChars : DEFAULT_MAX_PROMPT_CHARS;
  return joinSections(sections, ctx.stageId, limit);
}

/** Compose and persist the prompt; returns its path. Panel members get a per-agent file. */
export function writePrompt(ctx: PromptCtx, reelDir: string, suffix = ""): string {
  const dir = join(reelDir, "prompts");
  mkdirSync(dir, { recursive: true });
  const name = `${ctx.stageId}-${ctx.agent}-r${ctx.round}${suffix}.md`;
  const path = join(dir, name);
  writeFileSync(path, composePrompt(ctx));
  return path;
}
