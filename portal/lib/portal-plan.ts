// Content plan: the editorial board and the live reel states behind it.
//
// The plan file is intentionally small and generic:
//   <contentRoot>/plan/plan.yaml            one file with an `items:` list
//   <contentRoot>/plan/<idea>.yaml|json     one idea per file
//   <contentRoot>/plan/ideas/<idea>.yaml    a folder of idea files
// Each item is { id, title, hook, sources[], target_date, priority, status }.
//
// Live reels are merged in from pipeline.json + publish.json, so the board
// shows both planned ideas and work that is already moving. Every read is
// tolerant: a missing plan, concept file or half-written reel never fails the
// page. Channel-agnostic by construction.
import { basename, join } from "node:path";
import yaml from "js-yaml";
import {
  asNonEmptyString,
  asRecord,
  isFile,
  isInsideRealAny,
  listFiles,
  readJsonObject,
  readTextFile,
} from "./portal-fs.ts";
import { readCadencePersonas, readStagePersonas } from "./portal-personas.ts";
import { readDailySummaries } from "../../engine/pipeline/plan-store.ts";
import { listReelIds, readReelSummary } from "./portal-store.ts";
import type {
  PlanColumn,
  PlanItem,
  PlanPage,
  PlanSource,
  PortalRoots,
  ReelSummary,
  StagePersona,
} from "./portal-types.ts";

const PLAN_STATUSES = new Set([
  "idea",
  "planned",
  "in-production",
  "ready",
  "scheduled",
  "published",
]);

const STATUS_ALIASES: Record<string, string> = {
  new: "idea",
  todo: "idea",
  backlog: "idea",
  doing: "in-production",
  "in-progress": "in-production",
  "in_progress": "in-production",
  production: "in-production",
  done: "published",
  live: "published",
};

function textValue(value: unknown): string | null {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return null;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sourceFrom(value: unknown): PlanSource | null {
  if (typeof value === "string") {
    const text = value.trim();
    if (!text) return null;
    return isHttpUrl(text) ? { name: text, url: text, tier: null } : { name: text, url: null, tier: null };
  }
  const record = asRecord(value);
  if (!record) return null;
  const url = textValue(record.url ?? record.link ?? record.href);
  const name = textValue(record.name ?? record.title ?? record.label ?? record.source) ?? url;
  const tier = textValue(record.tier ?? record.trust);
  if (!name) return null;
  return { name, url: url && isHttpUrl(url) ? url : null, tier: tier || null };
}

function normalizeSources(value: unknown): PlanSource[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const out: PlanSource[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    const source = sourceFrom(entry);
    if (!source) continue;
    const key = source.url ? `url:${source.url}` : `name:${source.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(source);
  }
  return out;
}

function normalizeStatus(value: unknown): string {
  const raw = textValue(value)?.toLowerCase().replace(/\s+/g, "-") ?? "idea";
  const status = STATUS_ALIASES[raw] ?? raw;
  return PLAN_STATUSES.has(status) ? status : "idea";
}

function itemsFromDocument(document: unknown): Record<string, unknown>[] {
  if (Array.isArray(document)) {
    return document.map(asRecord).filter((item): item is Record<string, unknown> => item !== null);
  }
  const record = asRecord(document);
  if (!record) return [];
  for (const key of ["items", "ideas", "plan", "entries"]) {
    if (Array.isArray(record[key])) {
      return (record[key] as unknown[])
        .map(asRecord)
        .filter((item): item is Record<string, unknown> => item !== null);
    }
  }
  if (record.id || record.title || record.hook) return [record];
  return [];
}

function parsePlanFile(path: string): Record<string, unknown>[] {
  const text = readTextFile(path);
  if (text === null) return [];
  const lower = path.toLowerCase();
  if (lower.endsWith(".json")) {
    try {
      return itemsFromDocument(JSON.parse(text) as unknown);
    } catch {
      return [];
    }
  }
  try {
    return itemsFromDocument(yaml.load(text));
  } catch {
    return [];
  }
}

interface PlanFileResult {
  items: PlanItem[];
  files: string[];
  error: string | null;
}

function readPlanFiles(contentRoot: string): PlanFileResult {
  const planDir = join(contentRoot, "plan");
  const files = [
    join(planDir, "plan.yaml"),
    join(planDir, "plan.yml"),
    join(contentRoot, "plan.yaml"),
  ].filter(isFile);

  const folder = listFiles(planDir).filter((name) => {
    if (/^plan\.ya?ml$/i.test(name)) return false;
    return /\.(ya?ml|json)$/i.test(name);
  });
  for (const name of folder) files.push(join(planDir, name));

  for (const name of listFiles(join(planDir, "ideas"))) {
    if (/\.(ya?ml|json)$/i.test(name)) files.push(join(planDir, "ideas", name));
  }

  const items: PlanItem[] = [];
  const used = new Set<string>();
  const seenFiles: string[] = [];
  let error: string | null = null;

  for (const file of files) {
    const name = basename(file);
    if (seenFiles.includes(name)) continue;
    seenFiles.push(name);
    const rawItems = parsePlanFile(file);
    if (!rawItems.length) {
      // A readable file that contains no item is not an error; a malformed one
      // already parsed as empty, so report it only once and keep going.
      if (!/^plan\.ya?ml$/i.test(name)) error = "One or more plan files could not be read.";
      continue;
    }
    for (const raw of rawItems) {
      const title = textValue(raw.title ?? raw.name) ?? textValue(raw.id) ?? "Untitled idea";
      const baseId = slug(textValue(raw.id) ?? title) || `item-${items.length + 1}`;
      let id = baseId;
      let suffix = 2;
      while (used.has(id)) id = `${baseId}-${suffix++}`;
      used.add(id);
      const rawScore = raw.score && typeof raw.score === "object" && !Array.isArray(raw.score)
        ? asRecord(raw.score)?.total ?? asRecord(raw.score)?.score
        : raw.score;
      const score = typeof rawScore === "number" ? rawScore : Number(rawScore);
      items.push({
        key: `plan:${id}`,
        origin: "plan",
        id,
        title,
        hook: textValue(raw.hook ?? raw.one_liner ?? raw.logline) ?? "",
        target_date: textValue(raw.target_date ?? raw.date ?? raw.planned_for),
        priority:
          typeof raw.priority === "number" && Number.isFinite(raw.priority)
            ? raw.priority
            : textValue(raw.priority),
        status: normalizeStatus(raw.status),
        category: textValue(raw.category ?? raw.topic_category ?? raw.topic),
        score: Number.isFinite(score) ? score : null,
        why_now: textValue(raw.why_now ?? raw.whyNow ?? raw.timeliness_note),
        selected: raw.selected === true,
        refinement: textValue(raw.refinement ?? raw.refinement_note),
        sources: normalizeSources(raw.sources),
        reel_id: textValue(raw.reel_id ?? raw.reelId),
        current_stage: null,
        progress: null,
        links: [],
      });
    }
  }

  return { items, files: seenFiles, error };
}

function sectionBody(text: string, heading: string): string | null {
  const match = new RegExp(`^#{1,6}\\s+${heading}\\s*$`, "im").exec(text);
  if (!match) return null;
  const start = match.index + match[0].length;
  const rest = text.slice(start);
  const next = /^#{1,6}\s+\S/m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

function cleanUrl(value: string): string {
  return value.replace(/[.,;:!?]+$/g, "");
}

function sourcesFromText(text: string, requireSection = false): PlanSource[] {
  const scope = sectionBody(text, "Sources");
  if (!scope && requireSection) return [];
  const body = scope ?? text;
  const out: PlanSource[] = [];
  const seen = new Set<string>();
  for (const line of body.split(/\r?\n/)) {
    const matches = line.match(URL_RE) ?? [];
    if (!matches.length) continue;
    const label = line
      .replace(URL_RE, " ")
      .replace(/^[\s>*\-–—#]+/, "")
      .replace(/\s+/g, " ")
      .trim();
    for (const match of matches) {
      const url = cleanUrl(match);
      if (!isHttpUrl(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({ name: label || url, url });
    }
  }
  return out;
}

function markdownTitle(text: string): string | null {
  const match = /^#\s+(.+)$/m.exec(text);
  const title = match?.[1]?.trim();
  return title ? title.replace(/\s+#+$/, "").trim() : null;
}

function markdownHook(text: string): string | null {
  const withoutTitle = text.replace(/^#\s+.+$/m, "");
  for (const line of withoutTitle.split(/\r?\n/)) {
    const clean = line.replace(/^[\s>*\-–—#'"]+/, "").trim();
    if (!clean || /^#+/.test(line.trim())) continue;
    return clean;
  }
  return null;
}

function conceptText(
  roots: PortalRoots,
  reelDir: string,
  conceptPath: string | null,
): string | null {
  if (!conceptPath) return null;
  const candidates = conceptPath.startsWith("/")
    ? [conceptPath]
    : [join(roots.projectRoot, conceptPath), join(roots.contentRoot, conceptPath), join(reelDir, conceptPath)];
  const bases = [roots.projectRoot, roots.contentRoot, roots.repoRoot];
  for (const candidate of candidates) {
    if (!isFile(candidate) || !isInsideRealAny(bases, candidate)) continue;
    const text = readTextFile(candidate);
    if (text !== null) return text;
  }
  return null;
}

function metaHook(meta: Record<string, unknown> | null): string | null {
  if (!meta) return null;
  for (const key of ["hook", "hook_en", "logline", "one_liner", "subtitle", "pitch"]) {
    const text = textValue(meta[key]);
    if (text) return text;
  }
  return null;
}

function metaSources(meta: Record<string, unknown> | null): PlanSource[] {
  if (!meta) return [];
  const out: PlanSource[] = [];
  for (const key of ["sources", "source", "references", "reference"]) {
    out.push(...normalizeSources(meta[key]));
  }
  return out;
}

function dedupeSources(sources: PlanSource[]): PlanSource[] {
  const out: PlanSource[] = [];
  const seen = new Set<string>();
  for (const source of sources) {
    const key = source.url ? `url:${source.url}` : `name:${source.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(source);
  }
  return out;
}

function publishedLinks(summary: ReelSummary): Array<{ label: string; url: string }> {
  const out: Array<{ label: string; url: string }> = [];
  const targets = Object.values(summary.publish ?? {});
  for (const target of targets) {
    if (!target?.url || !isHttpUrl(target.url)) continue;
    out.push({
      label: target.status === "scheduled" ? "Scheduled post" : "Published post",
      url: target.url,
    });
  }
  return out;
}

function reelColumn(summary: ReelSummary): PlanColumn["key"] | null {
  const targets = Object.values(summary.publish ?? {});
  if (targets.some((target) => target?.status === "published")) return "published";
  if (targets.some((target) => target?.status === "scheduled" || !!target?.scheduled_for)) return "scheduled";
  if (summary.overall === "passed") return "ready";
  if (summary.overall === "dropped") return null;
  return "in-production";
}

function liveReelItem(
  roots: PortalRoots,
  id: string,
  summary: ReelSummary,
  personas: Map<string, StagePersona>,
): { column: PlanColumn["key"]; item: PlanItem } | null {
  const column = reelColumn(summary);
  if (!column) return null;

  const reelDir = join(roots.contentRoot, "reels", id);
  const pipeline = readJsonObject(join(reelDir, "pipeline.json"));
  const script = readJsonObject(join(reelDir, "script.json"));
  const publish = readJsonObject(join(reelDir, "publish.json"));
  const story = readTextFile(join(reelDir, "story.md"));
  const caption = readTextFile(join(reelDir, "caption.txt"));
  const meta = asRecord(script?.meta);
  const concept = conceptText(roots, reelDir, asNonEmptyString(pipeline?.conceptPath));

  const scriptTitle = summary.titles.primary !== id ? summary.titles.primary : summary.titles.secondary[0] ?? null;
  const title =
    scriptTitle ??
    markdownTitle(concept ?? "") ??
    textValue(publish?.title) ??
    asNonEmptyString(publish?.meta && asRecord(publish.meta)?.title) ??
    id;
  const hook =
    metaHook(meta) ??
    markdownHook(concept ?? "") ??
    textValue(script?.scenes && Array.isArray(script.scenes) ? asRecord(script.scenes[0])?.text : null) ??
    (story ? markdownHook(story) : null) ??
    (caption ? caption.split(/\r?\n/).find((line) => line.trim())?.trim() : null) ??
    "";

  const sources = dedupeSources([
    ...metaSources(meta),
    ...(concept ? sourcesFromText(concept) : []),
    ...(story ? sourcesFromText(story, true) : []),
  ]);

  const current = summary.currentStage;
  const persona = current ? personas.get(current.id) : undefined;
  const targets = Object.values(summary.publish ?? {});
  const scheduled = targets
    .map((target) => target?.scheduled_for)
    .filter((value): value is string => typeof value === "string")
    .sort()[0] ?? null;

  const total = summary.stageProgress.total;
  const done = summary.stageProgress.done;
  return {
    column,
    item: {
      key: `reel:${id}`,
      origin: "reel",
      id,
      title,
      hook,
      target_date: column === "scheduled" ? scheduled : null,
      priority: null,
      status: summary.overall,
      category: null,
      score: null,
      why_now: null,
      selected: false,
      refinement: null,
      sources,
      reel_id: id,
      current_stage: current
        ? { id: current.id, status: current.status, persona: persona?.persona ?? null, icon: persona?.icon ?? null }
        : null,
      progress: { done, total, percent: total > 0 ? Math.round((done / total) * 100) : 0 },
      links: publishedLinks(summary),
    },
  };
}

function columnOfPlanItem(item: PlanItem): PlanColumn["key"] {
  switch (item.status) {
    case "published":
      return "published";
    case "scheduled":
      return "scheduled";
    case "ready":
      return "ready";
    case "in-production":
      return "in-production";
    default:
      return "ideas";
  }
}

function byDateThenTitle(a: PlanItem, b: PlanItem): number {
  if (a.target_date && b.target_date && a.target_date !== b.target_date) {
    return a.target_date.localeCompare(b.target_date);
  }
  if (a.target_date && !b.target_date) return -1;
  if (!a.target_date && b.target_date) return 1;
  return a.title.localeCompare(b.title);
}

/** Read the plan file(s) plus every live reel, grouped into the five columns. */
export function readPlanPage(roots: PortalRoots, now: Date = new Date()): PlanPage {
  const plan = readPlanFiles(roots.contentRoot);
  const personas = new Map(readStagePersonas(roots).map((persona) => [persona.id, persona]));

  const groups: Record<PlanColumn["key"], PlanItem[]> = {
    ideas: [],
    "in-production": [],
    ready: [],
    scheduled: [],
    published: [],
  };

  for (const item of plan.items) groups[columnOfPlanItem(item)].push(item);

  for (const id of listReelIds(roots.contentRoot)) {
    const summary = readReelSummary(roots, id);
    if (!summary) continue;
    const live = liveReelItem(roots, id, summary, personas);
    if (live) groups[live.column].push(live.item);
  }

  const columns: PlanColumn[] = [
    { key: "ideas", label: "Ideas", hint: "Not yet started", items: [] },
    { key: "in-production", label: "In production", hint: "Current role and progress", items: [] },
    { key: "ready", label: "Ready to publish", hint: "Passed, not published", items: [] },
    { key: "scheduled", label: "Scheduled", hint: "Waiting for its publish time", items: [] },
    { key: "published", label: "Published", hint: "Live or scheduled links", items: [] },
  ];
  for (const column of columns) column.items = groups[column.key].sort(byDateThenTitle);

  const totals: Record<string, number> = { all: 0 };
  for (const column of columns) {
    totals[column.key] = column.items.length;
    totals.all += column.items.length;
  }

  return {
    generated_at: now.toISOString(),
    columns,
    totals,
    files: plan.files,
    roles: readCadencePersonas(),
    daily: readDailySummaries(roots.contentRoot),
    error: plan.error,
  };
}
