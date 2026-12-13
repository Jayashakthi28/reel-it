// Plan storage shared by the nightly scout, the daily runner and the portal.
//
// The user-facing format is documented in docs/plan.md: a plan directory holds
// `plan.yaml`, per-idea YAML/JSON files or an `ideas/` folder. The scout adds
// engine-managed files under `<contentRoot>/plan/ideas/scout-<date>.yaml` with
// the same item shape plus category, score, why_now and source tiers. Every
// reader here is tolerant: a malformed file is skipped, never fatal.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import yaml from "js-yaml";

export interface PlanSourceRecord {
  name?: string;
  url?: string;
  /** Pack-declared trust tier label (for example the tier id from domain.yaml). */
  tier?: string;
}

export interface PlanItemRecord {
  id: string;
  title: string;
  hook?: string;
  brief?: string;
  category?: string;
  score?: number;
  why_now?: string;
  sources?: PlanSourceRecord[];
  target_date?: string;
  priority?: string | number;
  status?: string;
  selected?: boolean;
  managed?: boolean;
  reel_id?: string;
  refinement?: string;
  status_note?: string;
  created?: string;
  updated?: string;
  [key: string]: unknown;
}

export interface LocatedPlanItem {
  item: PlanItemRecord;
  /** Absolute path of the file that holds this item. */
  file: string;
  index: number;
  managed: boolean;
}

export interface PlanReadResult {
  items: LocatedPlanItem[];
  files: string[];
  errors: string[];
}

export interface DedupeEntry {
  title: string;
  hook: string;
  source_urls: string[];
  status?: string;
  reel_id?: string;
  target_date?: string;
}

const ITEM_KEYS = ["items", "ideas", "plan", "entries"];

export function slugify(value: string): string {
  return String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "idea";
}

export function dateStr(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Add whole calendar days to a YYYY-MM-DD date (local noon avoids DST edges). */
export function addDays(date: string, days: number): string {
  const base = new Date(`${date}T12:00:00`);
  if (Number.isNaN(base.getTime())) throw new Error(`invalid date "${date}" (expected YYYY-MM-DD)`);
  return dateStr(new Date(base.getFullYear(), base.getMonth(), base.getDate() + days, 12));
}

export function normalizeStatus(value: unknown): string {
  const raw = typeof value === "string" ? value.trim().toLowerCase().replace(/\s+/g, "-") : "";
  const aliases: Record<string, string> = {
    new: "idea", todo: "idea", backlog: "idea",
    doing: "in-production", "in-progress": "in-production", in_progress: "in-production", production: "in-production",
    done: "published", live: "published",
  };
  return aliases[raw] ?? (raw || "idea");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

function firstNumber(value: unknown): number | null {
  const direct = typeof value === "number" ? value : Number(value);
  if (Number.isFinite(direct)) return direct;
  const record = asRecord(value);
  if (record) {
    const total = record.total ?? record.score;
    const n = typeof total === "number" ? total : Number(total);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normalizeSources(value: unknown): PlanSourceRecord[] {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const out: PlanSourceRecord[] = [];
  for (const entry of list) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ name: entry.trim(), url: entry.trim() });
      continue;
    }
    const record = asRecord(entry);
    if (!record) continue;
    const url = text(record.url ?? record.link ?? record.href);
    const name = text(record.name ?? record.title ?? record.label ?? record.source) || url;
    const tier = text(record.tier ?? record.trust);
    if (!name && !url) continue;
    out.push({ name: name || url, url: url || undefined, tier: tier || undefined });
  }
  return out;
}

function itemsFromDocument(document: unknown): Record<string, unknown>[] {
  if (Array.isArray(document)) return document.map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
  const record = asRecord(document);
  if (!record) return [];
  for (const key of ITEM_KEYS) {
    if (Array.isArray(record[key])) {
      return (record[key] as unknown[]).map(asRecord).filter((x): x is Record<string, unknown> => x !== null);
    }
  }
  return record.id || record.title || record.hook ? [record] : [];
}

function parseFile(path: string): Record<string, unknown>[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  try {
    return itemsFromDocument(path.toLowerCase().endsWith(".json") ? JSON.parse(text) : yaml.load(text));
  } catch {
    return [];
  }
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile(); } catch { return false; }
}

function listNames(dir: string): string[] {
  try { return readdirSync(dir).sort(); } catch { return []; }
}

/** Plan files in the documented order: plan.yaml first, then per-idea files. */
export function listPlanFiles(contentRoot: string): string[] {
  const planDir = join(contentRoot, "plan");
  const files: string[] = [];
  for (const name of ["plan.yaml", "plan.yml"]) {
    const p = join(planDir, name);
    if (isFile(p)) files.push(p);
  }
  const top = join(contentRoot, "plan.yaml");
  if (isFile(top)) files.push(top);
  for (const name of listNames(planDir)) {
    if (/^plan\.ya?ml$/i.test(name)) continue;
    if (!/\.(ya?ml|json)$/i.test(name)) continue;
    const p = join(planDir, name);
    if (isFile(p)) files.push(p);
  }
  for (const name of listNames(join(planDir, "ideas"))) {
    if (!/\.(ya?ml|json)$/i.test(name)) continue;
    const p = join(planDir, "ideas", name);
    if (isFile(p)) files.push(p);
  }
  return files;
}

function toItem(raw: Record<string, unknown>, index: number): PlanItemRecord {
  const id = slugify(text(raw.id) || text(raw.title) || text(raw.name) || `item-${index + 1}`);
  const source = normalizeSources(raw.sources);
  const score = firstNumber(raw.score);
  return {
    ...raw,
    id,
    title: text(raw.title ?? raw.name) || text(raw.id) || "Untitled idea",
    hook: text(raw.hook ?? raw.one_liner ?? raw.logline),
    brief: text(raw.brief ?? raw.summary ?? raw.description),
    category: text(raw.category ?? raw.topic_category ?? raw.topic),
    score: score ?? undefined,
    why_now: text(raw.why_now ?? raw.whyNow ?? raw.timeliness_note),
    sources: source.length ? source : undefined,
    target_date: text(raw.target_date ?? raw.date ?? raw.planned_for) || undefined,
    priority: typeof raw.priority === "number" ? raw.priority : text(raw.priority) || undefined,
    status: normalizeStatus(raw.status),
    selected: raw.selected === true,
    managed: raw.managed === true,
    reel_id: text(raw.reel_id ?? raw.reelId) || undefined,
    refinement: text(raw.refinement ?? raw.refinement_note) || undefined,
    status_note: text(raw.status_note) || undefined,
    created: text(raw.created) || undefined,
    updated: text(raw.updated) || undefined,
  };
}

/** Read every plan item, keeping the file it came from so updates are surgical. */
export function readPlanItems(contentRoot: string): PlanReadResult {
  const items: LocatedPlanItem[] = [];
  const files: string[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const file of listPlanFiles(contentRoot)) {
    const name = basename(file);
    if (seen.has(name)) continue;
    seen.add(name);
    files.push(name);
    const rawItems = parseFile(file);
    if (!rawItems.length) {
      if (!/^plan\.ya?ml$/i.test(name)) errors.push(`could not read plan file ${name}`);
      continue;
    }
    rawItems.forEach((raw, index) => {
      const item = toItem(raw, index);
      const managed = item.managed === true || /^scout-.*\.(ya?ml|json)$/i.test(name);
      items.push({ item: { ...item, managed }, file, index, managed });
    });
  }
  return { items, files, errors };
}

export function findPlanItem(contentRoot: string, itemId: string): LocatedPlanItem | null {
  return readPlanItems(contentRoot).items.find((located) => located.item.id === itemId) ?? null;
}

function writeDocument(path: string, document: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  if (path.toLowerCase().endsWith(".json")) {
    writeFileSync(path, JSON.stringify(document, null, 2) + "\n");
  } else {
    writeFileSync(path, yaml.dump(document, { lineWidth: 120, noRefs: true }));
  }
}

/** Replace one item's file while keeping every sibling item in that file. */
function updateItemInFile(located: LocatedPlanItem, patch: Record<string, unknown>): boolean {
  const rawItems = parseFile(located.file);
  if (!rawItems.length) return false;
  const current = rawItems[located.index];
  if (!current) return false;
  rawItems[located.index] = { ...current, ...patch };
  if (rawItems.length === 1 && located.index === 0) {
    writeDocument(located.file, rawItems[0]);
  } else {
    writeDocument(located.file, { items: rawItems });
  }
  return true;
}

/**
 * Update an engine-managed plan item (a scout-created idea). User-authored
 * plan files are never rewritten by the daily runner.
 */
export function updateManagedPlanItem(contentRoot: string, itemId: string, patch: Record<string, unknown>): boolean {
  const located = findPlanItem(contentRoot, itemId);
  if (!located || !located.managed) return false;
  return updateItemInFile(located, { ...patch, updated: dateStr() });
}

/** Idea records live in one engine-managed file per scout run date. */
export function scoutIdeasPath(contentRoot: string, runDate: string): string {
  return join(contentRoot, "plan", "ideas", `scout-${runDate}.yaml`);
}

export function writeScoutIdeas(contentRoot: string, runDate: string, items: PlanItemRecord[]): string {
  const path = scoutIdeasPath(contentRoot, runDate);
  writeDocument(path, { items });
  return path;
}

function isDueSelected(item: PlanItemRecord): boolean {
  if (item.reel_id && item.status && ["published", "scheduled"].includes(item.status)) return false;
  if (item.selected === true) return true;
  // Legacy/hand-authored plan items may express intent with `planned` + a date.
  return item.status === "planned" && item.selected !== false;
}

/** Items the daily command should produce on `date`. */
export function selectedPlanItems(contentRoot: string, date: string): LocatedPlanItem[] {
  return readPlanItems(contentRoot).items.filter(({ item }) => item.target_date === date && isDueSelected(item));
}

/**
 * Items due on or before `date`: today's picks plus selected picks left over
 * from earlier days (YYYY-MM-DD dates compare correctly as strings). Aged
 * picks keep their plan record, so a capped daily run leaves them due for
 * the next day instead of stranding them on a past target date.
 */
export function duePlanItems(contentRoot: string, date: string): LocatedPlanItem[] {
  return readPlanItems(contentRoot).items.filter(({ item }) =>
    !!item.target_date && item.target_date <= date && isDueSelected(item));
}

/** Scout run date encoded in a scout ideas file (`scout-<date>.yaml`), or "" when none. */
export function scoutRunDateOf(file: string): string {
  return basename(file).match(/^scout-(\d{4}-\d{2}-\d{2})\./i)?.[1] ?? "";
}

function tokens(value: string): Set<string> {
  return new Set(
    value.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(/\s+/)
      .filter((t) => t.length > 2 && !["the", "and", "for", "with", "why", "how", "what", "that", "this", "from", "into", "your", "you"].includes(t)),
  );
}

function similarity(a: string, b: string): number {
  const left = tokens(a);
  const right = tokens(b);
  if (!left.size || !right.size) return 0;
  let common = 0;
  for (const token of left) if (right.has(token)) common++;
  return common / (left.size + right.size - common);
}

function urlsOf(sources: PlanSourceRecord[] | undefined): string[] {
  return (sources ?? []).map((source) => String(source.url ?? "").trim()).filter((url) => /^https?:\/\//i.test(url));
}

/**
 * Deterministic duplicate check against published, in-production and planned
 * items. The agent is told not to repeat; this is the engine's own guard.
 */
export function isDuplicate(candidate: { title: string; hook?: string; dedupe_key?: string; sources?: PlanSourceRecord[] },
  existing: DedupeEntry[]): DedupeEntry | null {
  const key = candidate.dedupe_key?.trim() ? slugify(candidate.dedupe_key) : "";
  const candidateUrls = new Set(urlsOf(candidate.sources));
  for (const entry of existing) {
    const existingKey = slugify(entry.title);
    if (key && key === existingKey) return entry;
    if (slugify(candidate.title) === existingKey) return entry;
    if (similarity(candidate.title, entry.title) >= 0.65) return entry;
    if (candidate.hook && entry.hook && similarity(candidate.hook, entry.hook) >= 0.7) return entry;
    // Two shared opened sources plus a related title is the same story.
    const shared = entry.source_urls.filter((url) => candidateUrls.has(url)).length;
    if (shared >= 2 && similarity(candidate.title, entry.title) >= 0.25) return entry;
  }
  return null;
}

function readJson(path: string): Record<string, unknown> | null {
  try { return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>; } catch { return null; }
}

function readText(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

function markdownTitle(text: string | null): string {
  return text?.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
}

function firstParagraph(text: string | null): string {
  if (!text) return "";
  for (const line of text.split(/\r?\n/)) {
    const clean = line.replace(/^[\s>*\-–—#'"]+/, "").trim();
    if (clean && !clean.startsWith("#")) return clean;
  }
  return "";
}

/** Titles, hooks and opened sources already in the content root (for dedupe). */
export function readDedupeEntries(contentRoot: string): DedupeEntry[] {
  const entries: DedupeEntry[] = [];
  for (const { item } of readPlanItems(contentRoot).items) {
    entries.push({
      title: item.title,
      hook: item.hook ?? "",
      source_urls: urlsOf(item.sources),
      status: item.status,
      reel_id: item.reel_id,
      target_date: item.target_date,
    });
  }
  const reelsDir = join(contentRoot, "reels");
  for (const id of listNames(reelsDir)) {
    const dir = join(reelsDir, id);
    try { if (!statSync(dir).isDirectory()) continue; } catch { continue; }
    const pipeline = readJson(join(dir, "pipeline.json"));
    const script = readJson(join(dir, "script.json"));
    const meta = asRecord(script?.meta);
    const story = readText(join(dir, "story.md"));
    const caption = readText(join(dir, "caption.txt"));
    const title = text(meta?.title) || markdownTitle(story) || markdownTitle(readText(join(dir, "script.md"))) || id;
    const hook = text(meta?.hook ?? meta?.logline ?? meta?.subtitle) || firstParagraph(story) || firstParagraph(caption);
    const sources = normalizeSources(meta?.sources);
    entries.push({
      title,
      hook,
      source_urls: urlsOf(sources),
      status: text(pipeline?.overall) || "in-production",
      reel_id: id,
    });
  }
  return entries;
}

export interface DailySummaryFile {
  date: string;
  text: string;
}

/** Latest daily summaries, newest first (portal notice / Content plan footer). */
export function readDailySummaries(contentRoot: string, limit = 5): DailySummaryFile[] {
  const dir = join(contentRoot, "plan", "daily");
  const out: DailySummaryFile[] = [];
  for (const name of listNames(dir)) {
    if (!name.endsWith(".md")) continue;
    const path = join(dir, name);
    if (!isFile(path)) continue;
    const text = readText(path);
    if (text === null) continue;
    out.push({ date: name.replace(/\.md$/i, ""), text: text.slice(0, 12000) });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date)).slice(0, Math.max(0, limit));
}
