// Nightly topic scout: one research agent, one schema-validated idea file.
//
// Channel-specific inputs come only from the pack:
//   domain.yaml   topic_areas / topic_categories, source_whitelist tiers and
//                 optional news_sources
//   catalog.json, characters/, formats.yaml, theme/inventory.json,
//   language.yaml and world-state.md are named in the skill's reads_from_pack.
// The engine never hard-codes a topic, a source, a character or a model.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import yaml from "js-yaml";
import { createLauncher, createResolver, type EngineConfig } from "./runtime.ts";
import { loadAgentsConfig, providerForModel, resolveCandidates, type ModelResolver, type RouterPick } from "./models.ts";
import { RateLimitError, ManualLaunchError, type Launcher } from "./launcher.ts";
import { packDirOf, type EngineRoots } from "./paths.ts";
import { composePrompt } from "./prompt.ts";
import {
  dateStr, isDuplicate, readDedupeEntries, slugify, scoutIdeasPath, writeScoutIdeas,
  type DedupeEntry, type PlanItemRecord, type PlanSourceRecord,
} from "./plan-store.ts";

export interface ScoutPackCategory { id: string; name: string }
export interface ScoutPackSource { name: string; url?: string; tier: string }
export interface ScoutPackConfig {
  categories: ScoutPackCategory[];
  newsSources: ScoutPackSource[];
  tiers: Array<{ id: string; trust?: string; hosts?: string[] }>;
  characters: string[];
  props: string[];
  backgrounds: string[];
  formats: string[];
}

export interface ScoutScore {
  novelty: number;
  usefulness: number;
  surprising_why: number;
  timeliness: number;
  source_quality: number;
  fit: number;
  feasibility: number;
}

export interface ScoutCandidate {
  id: string;
  title: string;
  brief: string;
  hook: string;
  category: string;
  why_now: string;
  sources: PlanSourceRecord[];
  score: ScoutScore & { total: number };
  production_notes?: string;
  props?: string[];
  dedupe_key?: string;
}

export interface ScoutValidation {
  valid: ScoutCandidate[];
  dropped: Array<{ title: string; reason: string }>;
}

export interface ScoutDeps {
  roots: EngineRoots;
  config: EngineConfig;
  launcher?: Launcher;
  resolver?: ModelResolver;
  now?: Date;
}

export interface ScoutOptions {
  pack?: string;
  /** Date the picks are for (YYYY-MM-DD); defaults to the day after the run date. */
  date?: string;
  /** Run date used for the idea file and audit folder; defaults to today. */
  runDate?: string;
  reelsPerDay?: number;
  minScore?: number;
  /** Validate an output already produced by a manual run. */
  adopt?: boolean;
  dryRun?: boolean;
  quiet?: boolean;
}

export interface ScoutResult {
  ok: boolean;
  run_dir: string;
  output_path: string;
  ideas_file: string | null;
  selected: string[];
  candidate_count: number;
  dropped: Array<{ title: string; reason: string }>;
  models: string[];
  pack: string;
  target_date: string;
  prepared: boolean;
}

const SCORE_KEYS = [
  "novelty", "usefulness", "surprising_why", "timeliness", "source_quality", "fit", "feasibility",
] as const;

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function readYaml(path: string): Record<string, unknown> | null {
  const text = readText(path);
  if (text === null) return null;
  try {
    const value = yaml.load(text);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function readJson(path: string): Record<string, unknown> | null {
  const text = readText(path);
  if (text === null) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

function listNames(dir: string, suffix: RegExp): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => suffix.test(name))
      .map((name) => name.replace(suffix, ""))
      .sort();
  } catch { return []; }
}

function strings(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function objectList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null))
    .filter((v): v is Record<string, unknown> => v !== null);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function categoryList(value: unknown): ScoutPackCategory[] {
  const out: ScoutPackCategory[] = [];
  if (!Array.isArray(value)) return out;
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ id: slugify(entry), name: entry.trim() });
      continue;
    }
    const record = asRecord(entry);
    if (!record) continue;
    const name = String(record.name ?? record.id ?? "").trim();
    if (!name) continue;
    out.push({ id: String(record.id ?? slugify(name)).trim(), name });
  }
  return out;
}

function tierList(value: unknown): ScoutPackConfig["tiers"] {
  return objectList(value).map((tier) => ({
    id: String(tier.id ?? tier.name ?? "tier").trim(),
    trust: String(tier.trust ?? tier.level ?? "").trim() || undefined,
    hosts: strings(tier.hosts ?? tier.sources),
  })).filter((tier) => tier.id);
}

function sourceList(value: unknown): ScoutPackSource[] {
  const out: ScoutPackSource[] = [];
  for (const entry of Array.isArray(value) ? value : []) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ name: entry.trim(), tier: "unlisted" });
      continue;
    }
    const record = asRecord(entry);
    if (!record) continue;
    const name = String(record.name ?? record.title ?? record.url ?? "").trim();
    if (!name) continue;
    const url = String(record.url ?? "").trim();
    out.push({
      name,
      url: /^https?:\/\//i.test(url) ? url : undefined,
      tier: String(record.tier ?? record.trust ?? "unlisted").trim() || "unlisted",
    });
  }
  return out;
}

/**
 * Read the pack's scout inputs. Two forward-compatible locations are honored:
 *
 *   pack.yaml#scout.categories / scout.sources.{tiers,sources,news_sources}
 *   domain.yaml#topic_areas / source_whitelist.{tiers,news_sources}
 *
 * A pack-level scout block wins for categories; source tiers and news sources
 * from both locations are merged (pack-level first). No defaults are invented:
 * a pack with neither location fails loudly instead of falling back to a
 * hard-coded list in core.
 */
export function readScoutPackConfig(packDir: string, pack: string): ScoutPackConfig {
  const domain = readYaml(join(packDir, "domain.yaml")) ?? {};
  const packDoc = readYaml(join(packDir, "pack.yaml")) ?? {};
  const scout = asRecord(packDoc.scout) ?? {};
  const scoutSources = asRecord(scout.sources) ?? {};
  const scoutWhitelist = asRecord(scout.source_whitelist) ?? {};
  const domainWhitelist = asRecord(domain.source_whitelist) ?? {};

  const packCategories = categoryList(scout.categories);
  const domainCategories = categoryList(domain.topic_areas ?? domain.topic_categories ?? domain.categories);
  const categories = packCategories.length ? packCategories : domainCategories;
  if (!categories.length) {
    throw new Error(
      `pack "${pack}" has no topic categories: add scout.categories to ${join(packDir, "pack.yaml")} ` +
      `or topic_areas to ${join(packDir, "domain.yaml")}. The scout never hard-codes topics.`,
    );
  }

  const tiers: ScoutPackConfig["tiers"] = [];
  const seenTiers = new Set<string>();
  for (const tier of [
    ...tierList(scoutSources.tiers ?? scout.tiers ?? scoutWhitelist.tiers),
    ...tierList(domainWhitelist.tiers),
  ]) {
    if (seenTiers.has(tier.id)) continue;
    seenTiers.add(tier.id);
    tiers.push(tier);
  }

  const newsSources: ScoutPackSource[] = [];
  const seenSources = new Set<string>();
  const addSources = (value: unknown): void => {
    for (const source of sourceList(value)) {
      const key = source.url ? `url:${source.url}` : `name:${source.name}:${source.tier}`;
      if (seenSources.has(key)) continue;
      seenSources.add(key);
      newsSources.push(source);
    }
  };
  addSources(scoutSources.sources);
  addSources(scoutSources.news_sources);
  addSources(scout.news_sources);
  addSources(Array.isArray(scout.sources) ? scout.sources : undefined);
  addSources(domainWhitelist.news_sources);
  addSources(domain.news_sources);
  addSources(domain.sources);
  // A pack may declare only tiers. Their hosts are still pack config, so the
  // scout can search them without core shipping a single host name.
  if (!newsSources.length) {
    for (const tier of tiers) {
      for (const host of tier.hosts ?? []) {
        const key = `name:${host}:${tier.id}`;
        if (seenSources.has(key)) continue;
        seenSources.add(key);
        newsSources.push({ name: host, tier: tier.id });
      }
    }
  }
  if (!newsSources.length) {
    throw new Error(
      `pack "${pack}" has no sources: add scout.sources to ${join(packDir, "pack.yaml")} ` +
      `or source_whitelist.tiers / news_sources to ${join(packDir, "domain.yaml")}. ` +
      "The scout never hard-codes news sources.",
    );
  }

  const inventory = readJson(join(packDir, "theme", "inventory.json")) ?? {};
  const formats = readYaml(join(packDir, "formats.yaml")) ?? {};
  return {
    categories,
    newsSources,
    tiers,
    characters: listNames(join(packDir, "characters"), /\.ya?ml$/i),
    props: strings(inventory.props),
    backgrounds: strings(inventory.backgrounds),
    formats: strings(formats.enabled),
  };
}

function numeric(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function validUrl(value: unknown): string | null {
  const text = String(value ?? "").trim();
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? text : null;
  } catch { return null; }
}

function normalizeSources(value: unknown): PlanSourceRecord[] {
  const list = Array.isArray(value) ? value : [];
  const out: PlanSourceRecord[] = [];
  for (const entry of list) {
    if (typeof entry === "string") {
      const url = validUrl(entry);
      if (url) out.push({ name: url, url, tier: "unlisted" });
      continue;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const url = validUrl(record.url ?? record.link ?? record.href);
    const name = String(record.name ?? record.title ?? url ?? "").trim();
    if (!name && !url) continue;
    out.push({
      name: name || url || "source",
      url: url ?? undefined,
      tier: String(record.tier ?? record.trust ?? "unlisted").trim() || "unlisted",
    });
  }
  return out;
}

function totalScore(score: ScoutScore): number {
  const mean = SCORE_KEYS.reduce((sum, key) => sum + score[key], 0) / SCORE_KEYS.length;
  return Math.round(mean * 10) / 10;
}

/**
 * Validate the agent's scout output. Individual malformed candidates are
 * dropped with a reason; the caller retries when none survive.
 */
export function validateScoutOutput(document: unknown, packConfig: ScoutPackConfig): ScoutValidation {
  const record = document && typeof document === "object" && !Array.isArray(document)
    ? document as Record<string, unknown> : null;
  const rawCandidates = Array.isArray(document) ? document : Array.isArray(record?.candidates) ? record?.candidates : [];
  const valid: ScoutCandidate[] = [];
  const dropped: Array<{ title: string; reason: string }> = [];
  const seen = new Set<string>();

  for (const raw of Array.isArray(rawCandidates) ? rawCandidates : []) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      dropped.push({ title: "(unnamed)", reason: "not an object" });
      continue;
    }
    const item = raw as Record<string, unknown>;
    const title = String(item.title ?? item.name ?? "").trim();
    const label = title || "(untitled)";
    if (!title) { dropped.push({ title: label, reason: "missing title" }); continue; }
    const categoryRaw = String(item.category ?? item.topic_category ?? item.topic ?? "").trim();
    const category = packConfig.categories.find((entry) =>
      entry.id.toLowerCase() === categoryRaw.toLowerCase() || entry.name.toLowerCase() === categoryRaw.toLowerCase());
    if (!category) {
      dropped.push({ title: label, reason: `category "${categoryRaw}" is not declared in the pack` });
      continue;
    }
    const sources = normalizeSources(item.sources);
    const urls = sources.map((source) => source.url).filter((url): url is string => !!url);
    const hosts = new Set(urls.map((url) => { try { return new URL(url).host.toLowerCase(); } catch { return url; } }));
    if (urls.length < 2 || hosts.size < 2) {
      dropped.push({ title: label, reason: "needs at least two independent opened sources (distinct hosts)" });
      continue;
    }
    const rawScore = item.score && typeof item.score === "object" && !Array.isArray(item.score)
      ? item.score as Record<string, unknown> : {};
    const score: Partial<ScoutScore> = {};
    let scoreProblem = "";
    for (const key of SCORE_KEYS) {
      const n = numeric(rawScore[key]);
      if (n === null || n < 0 || n > 10) {
        scoreProblem = `score.${key} must be a number 0-10`;
        break;
      }
      score[key] = n;
    }
    if (scoreProblem) { dropped.push({ title: label, reason: scoreProblem }); continue; }
    const whyNow = String(item.why_now ?? item.whyNow ?? "").trim();
    if (!whyNow) { dropped.push({ title: label, reason: "missing why_now" }); continue; }
    const hook = String(item.hook ?? item.one_liner ?? "").trim();
    if (!hook) { dropped.push({ title: label, reason: "missing hook" }); continue; }
    const brief = String(item.brief ?? item.summary ?? item.description ?? hook).trim();
    const id = slugify(String(item.id ?? title));
    if (seen.has(id)) { dropped.push({ title: label, reason: "duplicate id inside this output" }); continue; }
    seen.add(id);
    const completeScore = score as ScoutScore;
    valid.push({
      id,
      title,
      brief,
      hook,
      category: category.name,
      why_now: whyNow,
      sources,
      score: { ...completeScore, total: totalScore(completeScore) },
      production_notes: String(item.production_notes ?? item.production ?? "").trim() || undefined,
      props: strings(item.props),
      dedupe_key: String(item.dedupe_key ?? "").trim() || undefined,
    });
  }
  return { valid, dropped };
}

function buildContext(packConfig: ScoutPackConfig, existing: DedupeEntry[]): string {
  return [
    "# Scout context",
    "",
    "## Pack topic categories (choose exactly one per idea)",
    ...packConfig.categories.map((category) => `- ${category.id}: ${category.name}`),
    "",
    "## Pack news sources and trust tiers",
    ...packConfig.tiers.map((tier) => `- ${tier.id} (${tier.trust ?? "unrated"}): ${(tier.hosts ?? []).join("; ") || "(no hosts listed)"}`),
    ...packConfig.newsSources.filter((source) => source.url).map((source) => `- ${source.name} [${source.tier}]: ${source.url}`),
    "",
    "## Fit and feasibility",
    `- Characters: ${packConfig.characters.join(", ") || "(none declared)"}`,
    `- Formats: ${packConfig.formats.join(", ") || "(none declared)"}`,
    `- Drawable props: ${packConfig.props.join(", ") || "(none declared)"}`,
    `- Backgrounds: ${packConfig.backgrounds.join(", ") || "(none declared)"}`,
    "",
    "## Already published, in production or planned (do not repeat)",
    "```json",
    JSON.stringify(existing.slice(0, 200).map((entry) => ({
      title: entry.title, hook: entry.hook, status: entry.status,
      target_date: entry.target_date ?? null, sources: entry.source_urls,
    })), null, 2),
    "```",
  ].join("\n");
}

function writeIfChanged(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function providerFor(pick: RouterPick | null, model: string): { provider?: string; variant?: string } {
  return providerForModel(pick, model);
}

function schemaNote(errors: string[]): string {
  return [
    "Your previous scout output was missing or failed schema validation.",
    "Rewrite the whole output file as JSON only (no prose, no markdown fence).",
    "Root shape: {\"candidates\": [ ... ]}.",
    "Each candidate needs id, title, hook, brief, category (a pack category id/name),",
    "why_now, score.{novelty,usefulness,surprising_why,timeliness,source_quality,fit,feasibility}",
    "as numbers 0-10, and sources[] with at least two http(s) URLs on distinct hosts,",
    "each with name, url and tier.",
    errors.length ? `Problems seen: ${errors.slice(0, 6).join("; ")}` : "",
  ].filter(Boolean).join("\n");
}

/**
 * Run the nightly scout. Returns a structured result; it never publishes and
 * never mutates existing reels.
 */
export async function runScout(deps: ScoutDeps, opts: ScoutOptions = {}): Promise<ScoutResult> {
  const now = deps.now ?? new Date();
  const runDate = opts.runDate ?? dateStr(now);
  // Same calendar date by default: a midnight scout run on D picks the reels
  // the daily run on D consumes. --date still overrides for other workflows.
  const targetDate = opts.date ?? runDate;
  const pack = (opts.pack ?? deps.config.cadence.pack ?? "").trim();
  if (!pack) throw new Error("scout needs a pack: pass --pack or set cadence.pack in the engine config");
  const packDir = packDirOf(deps.roots, pack);
  if (!existsSync(packDir)) throw new Error(`unknown pack "${pack}" (looked in ${packDir})`);
  const packConfig = readScoutPackConfig(packDir, pack);

  const runDir = join(deps.roots.contentRoot, "plan", ".scout", `${runDate}-${pack}`);
  const outputPath = join(runDir, "scout-output.json");
  const contextPath = join(runDir, "scout-context.md");
  mkdirSync(runDir, { recursive: true });

  const existing = readDedupeEntries(deps.roots.contentRoot);
  writeIfChanged(contextPath, buildContext(packConfig, existing));

  const perDay = Math.max(1, opts.reelsPerDay ?? deps.config.cadence.reels_per_day);
  const minScore = Math.max(0, Math.min(10, opts.minScore ?? deps.config.cadence.min_score));
  const agents = loadAgentsConfig(deps.roots);
  const cfgKey = "trend-scout";
  const resolver = deps.resolver ?? createResolver(deps.config);
  const launcher = deps.launcher ?? createLauncher(deps.config);
  const pick = await resolver.pick(`${runDate} ${pack} trend scout`, agents.stages[cfgKey]);
  const candidates = resolveCandidates(agents.stages[cfgKey], agents, { pick });
  if (!candidates.length) throw new Error("scout: no usable model candidate (configure stages.trend-scout in the agents config)");

  let document: unknown = null;
  let validation: ScoutValidation | null = null;
  let prepared = false;
  const usedModels: string[] = [];
  const validationErrors: string[] = [];

  if (opts.adopt) {
    const text = readText(outputPath);
    if (text === null) throw new Error(`scout --adopt: no output at ${outputPath}`);
    try { document = JSON.parse(text) as unknown; }
    catch { throw new Error(`scout --adopt: ${outputPath} is not valid JSON`); }
  }

  if (document === null && !opts.dryRun) {
    outer:
    for (const model of candidates) {
      const info = providerFor(pick, model);
      for (let attempt = 0; attempt < 2; attempt++) {
        // Never adopt a file left by an earlier run; manual --adopt is explicit.
        if (existsSync(outputPath)) {
          try { renameSync(outputPath, `${outputPath}.prev`); } catch { /* leave it; freshness still checked below */ }
        }
        const promptText = composePrompt({
          roots: deps.roots,
          packDir,
          pack,
          reelId: `scout-${runDate}`,
          stageId: "scout",
          agent: "trend-scout",
          round: attempt + 1,
          model,
          inputs: [join(packDir, "domain.yaml"), join(packDir, "catalog.json"), contextPath],
          outputs: [outputPath],
          feedback: null,
          fixNote: attempt > 0 ? schemaNote(validationErrors) : null,
          includeGolden: false,
          acceptanceFromPack: false,
          inlineCap: deps.config.inlineCap,
          maxPromptChars: deps.config.maxPromptChars,
        });
        const promptPath = join(runDir, `prompt-${slugify(model)}-r${attempt + 1}.md`);
        writeFileSync(promptPath, promptText);
        const startedAt = Date.now();
        try {
          await launcher.launch({
            stageId: "scout",
            agent: "trend-scout",
            round: attempt + 1,
            model,
            name: `scout ${runDate} ${pack}`,
            promptText,
            promptPath,
            reelDir: runDir,
            cwd: deps.roots.projectRoot,
            outputs: [outputPath],
            provider: info.provider,
            paseoProvider: info.provider,
            variant: info.variant,
          });
        } catch (error) {
          if (error instanceof ManualLaunchError) {
            prepared = true;
            if (!opts.quiet) {
              console.log(`Scout prompt prepared: ${promptPath}`);
              console.log("Run it with your own agent, then re-run: cli.ts scout --adopt --pack " + pack);
            }
            break outer;
          }
          if (error instanceof RateLimitError) {
            validationErrors.push(`${model}: ${error.message.slice(0, 200)}`);
            usedModels.push(model);
            continue outer;
          }
          throw error;
        }
        usedModels.push(model);
        const text = readText(outputPath);
        try {
          if (text === null) throw new Error("no output file");
          // A manual or slow launcher may leave an old file in place; reject it.
          const stat = statSync(outputPath);
          if (stat.mtimeMs < startedAt - 2000) throw new Error("output file is older than this attempt");
          document = JSON.parse(text) as unknown;
        } catch (error) {
          validationErrors.push(`${model}: ${error instanceof Error ? error.message : String(error)}`);
          continue;
        }
        // Validate inside the model loop so a schema-bad output gets one
        // same-model retry and then the next fallback model.
        const attemptValidation = validateScoutOutput(document, packConfig);
        if (attemptValidation.valid.length) {
          validation = attemptValidation;
          break outer;
        }
        validationErrors.push(
          `${model}: schema: ${attemptValidation.dropped.map((entry) => `${entry.title} (${entry.reason})`).join("; ") || "no candidates"}`,
        );
        continue;
      }
    }
  }

  if (document === null) {
    if (opts.dryRun || prepared) {
      return {
        ok: false, run_dir: runDir, output_path: outputPath, ideas_file: null, selected: [],
        candidate_count: 0, dropped: [], models: usedModels, pack, target_date: targetDate, prepared,
      };
    }
    throw new Error(`scout: no valid output after ${usedModels.length || candidates.length} model attempt(s): ${validationErrors.join("; ") || "none written"}`);
  }

  if (!validation) validation = validateScoutOutput(document, packConfig);
  if (!validation.valid.length) {
    throw new Error(`scout output failed schema validation: ${validation.dropped.map((d) => `${d.title}: ${d.reason}`).join("; ") || "no candidates"}`);
  }

  const accepted: ScoutCandidate[] = [];
  const dropped = [...validation.dropped];
  for (const candidate of validation.valid) {
    const duplicate = isDuplicate(candidate, existing) ??
      isDuplicate(candidate, accepted.map((entry) => ({
        title: entry.title, hook: entry.hook, source_urls: entry.sources.map((source) => source.url ?? "").filter(Boolean),
      })));
    if (duplicate) {
      dropped.push({ title: candidate.title, reason: `duplicate of "${duplicate.title}"` });
      continue;
    }
    accepted.push(candidate);
  }
  accepted.sort((a, b) => b.score.total - a.score.total || b.score.timeliness - a.score.timeliness);

  const selected = accepted.filter((candidate) => candidate.score.total >= minScore).slice(0, perDay);
  const selectedIds = new Set(selected.map((candidate) => candidate.id));
  const items: PlanItemRecord[] = accepted.map((candidate, index) => ({
    id: candidate.id,
    title: candidate.title,
    hook: candidate.hook,
    brief: candidate.brief,
    category: candidate.category,
    score: candidate.score.total,
    why_now: candidate.why_now,
    sources: candidate.sources,
    target_date: selectedIds.has(candidate.id) ? targetDate : undefined,
    priority: selectedIds.has(candidate.id) ? index + 1 : undefined,
    status: "idea",
    selected: selectedIds.has(candidate.id),
    managed: true,
    created: runDate,
    updated: runDate,
  } as PlanItemRecord));

  const ideasFile = opts.dryRun ? null : writeScoutIdeas(deps.roots.contentRoot, runDate, items);
  const audit = {
    run_date: runDate,
    target_date: targetDate,
    pack,
    selected: selected.map((candidate) => candidate.id),
    scores: Object.fromEntries(accepted.map((candidate) => [candidate.id, candidate.score.total])),
    dropped,
    models: usedModels,
    output_path: outputPath,
  };
  writeFileSync(join(runDir, "result.json"), JSON.stringify(audit, null, 2) + "\n");

  if (!opts.quiet) {
    console.log(`Scout ${runDate} (pack ${pack}): ${accepted.length} idea(s), ${selected.length} pick(s) for ${targetDate}`);
    for (const candidate of accepted) {
      const mark = selectedIds.has(candidate.id) ? "*" : " ";
      console.log(`  ${mark} ${candidate.score.total.toFixed(1).padStart(4)}  ${candidate.category.padEnd(18)} ${candidate.title}`);
    }
    for (const entry of dropped) console.log(`  dropped: ${entry.title} (${entry.reason})`);
    if (ideasFile) console.log(`wrote ${ideasFile}`);
    if (prepared) console.log(`prompt: ${join(runDir, "prompt-" + slugify(usedModels[0] ?? candidates[0] ?? "model") + "-r1.md")}`);
  }

  return {
    ok: true,
    run_dir: runDir,
    output_path: outputPath,
    ideas_file: opts.dryRun ? null : scoutIdeasPath(deps.roots.contentRoot, runDate),
    selected: selected.map((candidate) => candidate.id),
    candidate_count: accepted.length,
    dropped,
    models: usedModels,
    pack,
    target_date: targetDate,
    prepared,
  };
}
