// npm run check-props -- <reel-id> [--lexicon=<path>]
// Verifies every concrete object named in a scene's spoken text is visible in that scene
// (via visual.prop, visual.props[], or visual.background) using theme/prop-lexicon.json.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sceneSpokenText } from "../src/lib/schema.ts";
import { BACKGROUNDS, PROPS } from "../src/lib/theme.ts";
import { argValue, reelIdArg, REPO_DIR, VIDEO_DIR } from "./lib.mts";

type LexEntry = {
  id: string;
  label?: string;
  label_en?: string;
  stems: string[];
  kind?: string;
  ids?: string[];
  no_asset_yet?: boolean;
  priority?: string;
  note?: string;
};
type Lexicon = { version: number; matchMode?: "word" | "substring"; objects: LexEntry[] };

const id = reelIdArg();
const lexiconPath = argValue("lexicon") ? resolve(argValue("lexicon")!) : join(VIDEO_DIR, "theme", "prop-lexicon.json");
const lexicon = JSON.parse(readFileSync(lexiconPath, "utf8")) as Lexicon;
const schemaIds = new Set<string>([...BACKGROUNDS, ...PROPS]);

const candidates = [
  join(VIDEO_DIR, "content", "reels", id, "script.json"),
  join(REPO_DIR, "content", "reels", id, "script.json"),
  join(VIDEO_DIR, "fixtures", id, "script.json"),
  join(VIDEO_DIR, "public", "reels", id, "script.json"),
];
const scriptPath = candidates.find((p) => existsSync(p));
if (!scriptPath) {
  console.error(`[check-props] no script.json for "${id}" (looked in content/reels/, fixtures/, public/reels/)`);
  process.exit(2);
}
const script = JSON.parse(readFileSync(scriptPath, "utf8"));
const stripTags = (t: string) => t.replace(/\[[^\]]*\]/g, "");

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const matchesStem = (text: string, stem: string): boolean => {
  if (!stem) return false;
  if (lexicon.matchMode === "word" && /^[a-z0-9 _-]+$/i.test(stem)) {
    return new RegExp(`\\b${escapeRegex(stem)}\\b`, "i").test(text);
  }
  return text.toLowerCase().includes(stem.toLowerCase());
};

type Hit = { entry: LexEntry; stem: string; status: "OK" | "MISSING-IN-SCENE" | "NO-ASSET"; via: string | null };
let okCount = 0;
let missingCount = 0;
let noAssetCount = 0;
let matchedScenes = 0;
const noAssetScenes = new Map<string, { entry: LexEntry; scenes: string[] }>();
const missingScenes = new Map<string, { entry: LexEntry; scenes: string[] }>();
const unknownIds = new Set<string>();

console.log(`[check-props] ${id} — ${script.scenes.length} scene(s), lexicon v${lexicon.version} (${lexicon.objects.length} objects)`);
console.log(`[check-props] script: ${scriptPath}`);

for (const s of script.scenes as any[]) {
  const text = stripTags(sceneSpokenText(s)).replace(/\s+/g, " ").trim();
  const visible = new Set<string>();
  if (s.visual?.prop) visible.add(String(s.visual.prop));
  if (Array.isArray(s.visual?.props)) for (const p of s.visual.props) visible.add(String(p));
  if (s.visual?.background) visible.add(String(s.visual.background));
  const hits: Hit[] = [];
  for (const entry of lexicon.objects) {
    const stem = entry.stems.find((st) => matchesStem(text, st));
    if (!stem) continue;
    const ids = entry.ids ?? [];
    for (const a of ids) if (!schemaIds.has(a)) unknownIds.add(a);
    let status: Hit["status"];
    let via: string | null = null;
    if (entry.no_asset_yet || ids.length === 0) {
      status = "NO-ASSET";
    } else {
      via = ids.find((a) => visible.has(a)) ?? null;
      status = via ? "OK" : "MISSING-IN-SCENE";
    }
    hits.push({ entry, stem, status, via });
  }
  if (hits.length) matchedScenes++;
  const sceneStatus = hits.some((h) => h.status === "MISSING-IN-SCENE")
    ? "MISSING-IN-SCENE"
    : hits.some((h) => h.status === "NO-ASSET")
      ? "NO-ASSET"
      : hits.length
        ? "OK"
        : "—";
  const shown = [...visible].join(", ") || "nothing";
  const allProps = [s.visual?.prop, ...(Array.isArray(s.visual?.props) ? s.visual.props : [])].filter(Boolean).join("+") || "—";
  console.log(`${s.id} ${sceneStatus} [prop=${allProps} bg=${s.visual?.background ?? "—"} layout=${s.visual?.layout ?? "—"}]`);
  if (!hits.length) console.log(`  (no concrete objects matched; visible: ${shown})`);
  for (const h of hits) {
    const entryLabel = h.entry.label ?? h.entry.label_en ?? h.entry.id;
    const needs = (h.entry.ids ?? []).join(" | ") || "(none)";
    const suffix =
      h.status === "OK"
        ? `via ${h.via}`
        : h.status === "MISSING-IN-SCENE"
          ? `asset exists (${needs}) but scene shows ${shown}`
          : `asset needed${h.entry.priority ? ` [${h.entry.priority}]` : ""}${h.entry.note ? ` — ${h.entry.note}` : ""}`;
    console.log(`  ${h.status.padEnd(16)} ${h.entry.id} (${entryLabel}) stem=${h.stem} ${suffix}`);
    if (h.status === "OK") okCount++;
    if (h.status === "MISSING-IN-SCENE") {
      missingCount++;
      const rec = missingScenes.get(h.entry.id) ?? { entry: h.entry, scenes: [] };
      rec.scenes.push(s.id);
      missingScenes.set(h.entry.id, rec);
    }
    if (h.status === "NO-ASSET") {
      noAssetCount++;
      const rec = noAssetScenes.get(h.entry.id) ?? { entry: h.entry, scenes: [] };
      rec.scenes.push(s.id);
      noAssetScenes.set(h.entry.id, rec);
    }
  }
}

console.log(`[check-props] ${id}: ${matchedScenes}/${script.scenes.length} scenes matched, ${okCount} OK, ${missingCount} MISSING-IN-SCENE, ${noAssetCount} NO-ASSET (scene-object pairs)`);

if (missingScenes.size) {
  console.log(`[check-props] MISSING-IN-SCENE by object:`);
  for (const { entry, scenes } of [...missingScenes.values()].sort((a, b) => a.entry.id.localeCompare(b.entry.id))) {
    console.log(`  - ${entry.id} (${entry.label ?? entry.label_en ?? entry.id}) needs ${entry.ids?.join(" | ")} — scenes ${scenes.join(", ")}`);
  }
}
if (noAssetScenes.size) {
  console.log(`[check-props] NO-ASSET list (does not fail the check):`);
  for (const { entry, scenes } of [...noAssetScenes.values()].sort((a, b) => a.entry.id.localeCompare(b.entry.id))) {
    console.log(`  - ${entry.id} (${entry.label ?? entry.label_en ?? entry.id}) [${entry.priority ?? "—"}] — scenes ${scenes.join(", ")}`);
  }
}
if (unknownIds.size) {
  console.log(`[check-props] WARNING lexicon ids not in theme/inventory.json: ${[...unknownIds].join(", ")}`);
}

if (missingCount > 0) {
  console.error(`[check-props] FAIL ${missingCount} MISSING-IN-SCENE`);
  process.exit(1);
}
console.log(`[check-props] PASS (no MISSING-IN-SCENE)`);
