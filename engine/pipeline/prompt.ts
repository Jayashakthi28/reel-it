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
import { packAcceptance, packAlwaysInclude, packGoldenReels } from "./contracts.ts";
import { coerceRoots, packDirOf, type EngineRoots } from "./paths.ts";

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
  /** Stage def flags: quote the pack's accepted examples in this prompt. */
  includeGolden?: boolean;
  /** Stage def flags: quote the pack's acceptance numbers in this prompt. */
  acceptanceFromPack?: boolean;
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

export function composePrompt(ctx: PromptCtx): string {
  const roots = ctx.roots ?? coerceRoots(
    ctx.repoRoot ? { projectRoot: ctx.repoRoot, pluginRoot: ctx.pluginRoot ?? ctx.repoRoot } : { pluginRoot: ctx.pluginRoot, projectRoot: ctx.projectRoot },
  );
  const layout = skillLayout(ctx, roots);
  const skill = readIf(join(layout.dir, "SKILL.md")) ?? `(no SKILL.md found for ${ctx.agent})`;
  const parts: string[] = [
    `# ${ctx.stageId} ${ctx.agent} - reel ${ctx.reelId} (pack ${ctx.pack}) - round ${ctx.round}`,
    `Model assigned by the runner: ${ctx.model}. Stage skill below is authoritative.`,
    `## Skill\n\n${skill}`,
  ];
  if (layout.rubric) parts.push(`## Rubric (${ctx.agent})\n\n${layout.rubric}`);
  if (layout.lessons) parts.push(`## Skill lessons (${ctx.agent})\n\n${layout.lessons}`);

  const packDir = ctx.packDir ?? packDirOf(roots, ctx.pack);
  const packLessons = readIf(join(packDir, "lessons", `${ctx.agent}.md`));
  if (packLessons) parts.push(`## Pack lessons (${ctx.agent})\n\n${packLessons}`);

  // Pack-declared context that must never be optional: the owner's standing
  // rules (every stage), the accepted examples (writer/renderer stages) and the
  // acceptance numbers (the final review). Data, not model memory.
  const alwaysInclude = packAlwaysInclude(packDir, roots.projectRoot);
  if (alwaysInclude) parts.push(alwaysInclude);
  if (ctx.includeGolden) {
    const golden = packGoldenReels(packDir);
    if (golden) parts.push(golden);
  }
  if (ctx.acceptanceFromPack) {
    const acceptance = packAcceptance(packDir, ctx.pack);
    if (acceptance) parts.push(acceptance);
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
    parts.push(`## Pack files to read first\n\n${lines.join("\n")}`);
  }

  if (ctx.feedback) {
    parts.push(`## Fixes required by the previous review round\n\nApply these exact line-level fixes:\n\n\`\`\`json\n${JSON.stringify(ctx.feedback, null, 2)}\n\`\`\``);
  }
  if (ctx.fixNote) {
    parts.push([
      `## Fix round: fix only what is listed here`,
      `The previous attempt at this stage failed. Keep everything that already passed; change only what is listed below, then rewrite the outputs above.`,
      ``,
      "```",
      ctx.fixNote.trim().slice(0, 4000),
      "```",
    ].join("\n"));
  }
  parts.push(`## Inputs\n\n${ctx.inputs.map((i) => `- ${i}`).join("\n") || "- (none)"}`);
  parts.push(`## Outputs to write\n\n${ctx.outputs.map((o) => `- ${o}`).join("\n") || "- (none)"}`);
  parts.push([
    `## Runner constraints (hard)`,
    `- Write outputs only to the paths above. Write review files in the JSON shape the skill requires (see its contract references).`,
    `- No git commands. No paid APIs. Do the stage work yourself in this run; do not delegate it to subagents unless the skill says otherwise.`,
    `- Stay inside the pack and contract rules named above; if a required file is missing, record a blocking defect instead of inventing it.`,
  ].join("\n"));
  return parts.join("\n\n") + "\n";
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
