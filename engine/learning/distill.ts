// Feedback distiller.
//
//   node --experimental-strip-types engine/learning/distill.ts [--pack <name>] [--dry-run] [--project-root <path>] [--content-root <path>]
//
// Collects signals (human feedback files, every reviews/*.json and
// comprehension*.md verdict under the content root, grouped by agent), builds
// ONE prompt for the `distiller` agent (SKILL.md + signals + current lessons +
// required output format) and launches it through the configured engine
// launcher (manual by default: the prompt is printed for your own agent).
// Output: <contentRoot>/learning/<YYYY-MM-DD>-proposed-lessons.md
// With --dry-run only the composed prompt is written and printed.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { loadEngineConfig, normalizeEngineConfig } from "../pipeline/config.ts";
import { ManualLaunchError, type Launcher } from "../pipeline/launcher.ts";
import { loadAgentsConfig, resolveCandidates } from "../pipeline/models.ts";
import { coerceRoots, packDirOf, type EngineRoots } from "../pipeline/paths.ts";
import { packFilesForSkill } from "../pipeline/prompt.ts";
import { createLauncher } from "../pipeline/runtime.ts";
import { collectSignals, renderSignal, type SignalGroup } from "./signals.ts";
import {
  flagString, inferPack, learningDirOf, parseArgs, readIf, rel, rootsFromFlags, today, walk, writeFile,
} from "./util.ts";

export const DISTILLER_AGENT = "distiller";
export const DISTILLER_STAGE = "S16";

export interface DistillOpts {
  roots?: EngineRoots;
  /** Legacy unified root (= both roots). */
  repoRoot?: string;
  projectRoot?: string;
  pluginRoot?: string;
  contentRoot?: string;
  skillsDir?: string;
  pack?: string | null;
  dryRun?: boolean;
  date?: string;
  /** where to write outputs; default <contentRoot>/learning */
  learningDir?: string;
}

export interface DistillResult { promptPath: string; outputPath: string; pack: string; model: string; prompt: string; launched: boolean }

function rootsOf(opts: DistillOpts): EngineRoots {
  if (opts.roots) {
    return coerceRoots(opts.roots, {
      contentRoot: opts.contentRoot,
      skillsDir: opts.skillsDir,
    });
  }
  return coerceRoots({
    pluginRoot: opts.pluginRoot ?? opts.repoRoot,
    projectRoot: opts.projectRoot ?? opts.repoRoot,
    contentRoot: opts.contentRoot,
    skillsDir: opts.skillsDir,
  });
}

// ---------- lessons collection ----------

export interface LessonFile { path: string; content: string }

/** A skill's lessons file: references/lessons.md preferred, legacy lessons.md accepted. */
export function skillLessonsPath(skillsDir: string, agent: string): string {
  const preferred = join(skillsDir, agent, "references", "lessons.md");
  if (existsSync(preferred)) return preferred;
  return join(skillsDir, agent, "lessons.md");
}

export function collectLessons(input: EngineRoots | string, pack?: string | null): LessonFile[] {
  const roots = typeof input === "string" ? coerceRoots({ projectRoot: input, pluginRoot: input }) : input;
  const out: LessonFile[] = [];
  for (const p of walk(roots.skillsDir, (f) => f.endsWith("lessons.md"))) {
    const content = readIf(p); if (content !== null) out.push({ path: rel(roots, p), content });
  }
  // Also honour a legacy core/agents layout in single-root setups.
  const legacyAgents = join(roots.projectRoot, "core", "agents");
  if (existsSync(legacyAgents) && roots.skillsDir !== legacyAgents) {
    for (const p of walk(legacyAgents, (f) => f.endsWith("lessons.md"))) {
      const content = readIf(p);
      if (content !== null) {
        const relToAgents = p.slice(legacyAgents.length + 1).split(/[\\/]/).join("/");
        const agent = relToAgents.split("/")[0];
        out.push({ path: `skills/${agent}/references/lessons.md`, content });
      }
    }
  }
  const packNames = pack ? [pack] : listPacksSafe(roots);
  for (const name of packNames) {
    const lessonsDir = join(packDirOf(roots, name), "lessons");
    let entries: string[] = [];
    try { entries = readdirSync(lessonsDir); } catch { continue; }
    for (const f of entries.sort()) {
      if (!f.endsWith(".md")) continue;
      const p = join(lessonsDir, f);
      const content = readIf(p); if (content !== null) out.push({ path: rel(roots, p), content });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function listPacksSafe(roots: EngineRoots): string[] {
  const names = new Set<string>();
  for (const base of [roots.packsDir, join(roots.pluginRoot, "packs")]) {
    try {
      for (const n of readdirSync(base)) if (!n.startsWith(".")) names.add(n);
    } catch { /* missing packs dir is fine */ }
  }
  return [...names].sort();
}

// ---------- prompt ----------

export const PROPOSAL_FORMAT = `## Required proposal output format

Write ONE markdown block per proposal. Number ids P1, P2, P3, ... Keep proposals small:
one behaviour per proposal; prefer an ADDED line over editing existing lines; propose removing
a line only when a current lesson line contradicts the evidence. Never propose a rewrite of a
lessons file. Never propose anything without dated, quotable evidence.

Each block must contain exactly these fields:

- scope: core | pack | character        (core = true for any channel; pack = this channel's taste/register/domain; character = one character card. Scope down when unsure.)
- stage: <agent name, e.g. review-listener>   (stage whose lessons change; grouped by agent)
- target file: <logical path>     (scope=core: skills/<stage>/references/lessons.md · scope=pack: packs/<channel>/lessons/<stage>.md · scope=character: packs/<channel>/characters/<id>.yaml · pick the real file from Current lessons)
- change: add | remove                  (add = insert one line; remove = delete one existing line, verbatim)
- line: <exact added or removed line>   (for change=add: the complete line to insert, verbatim; for change=remove: an existing line in target file, verbatim. No trailing explanation. Markdown list lines start with "- ".)
- evidence: <dated evidence>           (date + source + quoted evidence line(s); source = human feedback file or review file; never invent evidence)
- pack: <pack name, optional>           (defaults to the active pack)

## Block template

## P1
- scope: pack
- stage: review-listener
- target file: packs/<channel>/lessons/review-listener.md
- change: add
- line: - **Rule.** <one small specific rule.> **Evidence.** <date, source.>
- evidence: <YYYY-MM-DD source "quoted evidence">`;

export function composeDistillerPrompt(opts: {
  roots: EngineRoots;
  pack: string;
  signals: SignalGroup[];
  lessons: LessonFile[];
  skill: string;
  outputPath: string;
  date: string;
  model?: string;
}): string {
  const roots = opts.roots;
  const packDir = packDirOf(roots, opts.pack);
  const packFiles = packFilesForSkill(opts.skill);
  const parts: string[] = [
    `# ${DISTILLER_STAGE} ${DISTILLER_AGENT} - learning distillation - pack ${opts.pack} - ${opts.date}`,
    `Model assigned by the runner: ${opts.model ?? "(unassigned)"}. Stage skill below is authoritative; the task instructions at the end override any conflicting output-format details in the skill.`,
    `## Skill\n\n${opts.skill}`,
  ];
  const ownLessons = readIf(skillLessonsPath(roots.skillsDir, DISTILLER_AGENT));
  if (ownLessons) parts.push(`## Skill lessons (${DISTILLER_AGENT})\n\n${ownLessons}`);
  const packLessons = readIf(join(packDir, "lessons", `${DISTILLER_AGENT}.md`));
  if (packLessons) parts.push(`## Pack lessons (${DISTILLER_AGENT})\n\n${packLessons}`);

  if (packFiles.length) {
    const lines = packFiles.map((entry) => {
      const clean = entry.replace(/\s*\(.*\)\s*$/, "").trim();
      return `- packs/${opts.pack}/${clean}`;
    });
    parts.push(`## Pack files to read first\n\n${lines.join("\n")}`);
  }

  const signalParts: string[] = [];
  if (!opts.signals.length) signalParts.push("(no signals collected)");
  for (const g of opts.signals) {
    const rendered = g.signals.map(renderSignal).join("\n\n");
    signalParts.push(`### agent: ${g.agent}\n\n${rendered}`);
  }
  parts.push(`## Signals (grouped by agent)\n\nEvidence sources are logical paths. Quote evidence exactly; never paraphrase a verdict into a stronger claim.\n\n${signalParts.join("\n\n")}`);

  const lessonParts = opts.lessons.map((l) => `### ${l.path}\n\n${l.content.trim()}`);
  parts.push(`## Current lessons (skills + pack + character)\n\n${lessonParts.join("\n\n") || "(no lessons files found)"}`);

  parts.push(PROPOSAL_FORMAT.replaceAll("<channel>", opts.pack));
  parts.push(`## Outputs to write\n\n- ${opts.outputPath}`);
  parts.push([
    `## Runner constraints (hard)`,
    `- Propose only; NEVER edit a lessons.md file, never promote, never update world-state.md or catalog.json.`,
    `- No git commands. No paid APIs. Do the stage work yourself in this run; do not delegate it to subagents unless the skill says otherwise.`,
    `- Evidence or it didn't happen: every proposal carries a dated, quotable evidence line naming its source file. No invented numbers, sources, URLs, or mechanisms.`,
  ].join("\n"));
  return parts.join("\n\n") + "\n";
}

// ---------- model ----------

export function modelForAgent(input: EngineRoots | string, agent: string, isReview = false, generatorModel: string | null = null): string {
  const agents = loadAgentsConfig(input as never);
  const cfg = agents.stages[agent];
  const candidates = resolveCandidates(cfg, agents, { isReview, generatorModel });
  if (!candidates.length) throw new Error(`${agent}: no usable model candidate (avoid list / reviewer==generator filter removed all)`);
  return candidates[0];
}

// ---------- run ----------

export async function runDistill(opts: DistillOpts, launcher?: Launcher): Promise<DistillResult> {
  const roots = rootsOf(opts);
  const date = opts.date ?? today();
  const pack = inferPack(roots, opts.pack);
  const learningDir = opts.learningDir ?? learningDirOf(roots);
  const skillPath = join(roots.skillsDir, DISTILLER_AGENT, "SKILL.md");
  const skill = readFileSync(skillPath, "utf8");

  const outputPath = join(learningDir, `${date}-proposed-lessons.md`);
  const signals = collectSignals(roots, { contentRoot: roots.contentRoot, pack });
  const lessons = collectLessons(roots, pack);
  const model = modelForAgent(roots, DISTILLER_AGENT);
  const prompt = composeDistillerPrompt({
    roots, pack, signals, lessons, skill, outputPath, date, model,
  });

  const promptPath = join(learningDir, `${date}-distiller-prompt.md`);
  writeFile(promptPath, prompt);

  if (opts.dryRun) {
    return { promptPath, outputPath, pack, model, prompt, launched: false };
  }

  const l = launcher ?? createLauncher(loadEngineConfig(roots));
  const reelDir = join(learningDir, `${date}-distiller`);
  await l.launch({
    stageId: DISTILLER_STAGE, agent: DISTILLER_AGENT, round: 1, model,
    name: `${DISTILLER_STAGE} distiller ${date} (${pack})`, promptText: prompt, promptPath,
    reelDir, cwd: roots.projectRoot, outputs: [outputPath],
  });
  return { promptPath, outputPath, pack, model, prompt, launched: true };
}

// ---------- CLI ----------

async function main(argv: string[]): Promise<number> {
  const { flags } = parseArgs(argv);
  const roots = rootsFromFlags(flags);
  const pack = flagString(flags, "pack");
  const dryRun = flags["dry-run"] === true;
  const launcherFlag = flagString(flags, "launcher");
  const cliLauncher = launcherFlag
    ? createLauncher(normalizeEngineConfig({ launcher: launcherFlag, command: flagString(flags, "command") ?? undefined }))
    : undefined;
  try {
    const r = await runDistill({ roots, pack, dryRun }, cliLauncher);
    if (dryRun) {
      console.log(`composed prompt written to ${r.promptPath}`);
      console.log(`(nothing launched; would write proposals to ${r.outputPath}; pack=${r.pack} model=${r.model})`);
    } else {
      console.log(`proposals requested at ${r.outputPath}`);
      console.log(`prompt written to ${r.promptPath}`);
    }
    return 0;
  } catch (e) {
    if (e instanceof ManualLaunchError) {
      console.log(`manual prompt prepared: ${e.promptPath}`);
      console.log(`Run it with your own agent, then re-run the distiller or read the proposals file it writes.`);
      return 0;
    }
    console.error(e instanceof Error ? e.message : String(e)); return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("distill.ts")) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; });
}

export { inferPack };
export type { SignalGroup };
