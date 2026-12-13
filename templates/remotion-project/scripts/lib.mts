// Shared helpers for CLI gate and render scripts (run with plain Node >= 22/23 type stripping).
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BACKGROUNDS,
  CHARACTER_IDS,
  CHARACTERS,
  LANGUAGE,
  LAYOUTS,
  PROPS,
  SPEAKERS,
} from "../src/lib/theme.ts";
import {
  BEATS,
  CAMERAS,
  FORMATS,
  MODES,
  PAUSE_CLASSES,
  sceneCaptionText,
  sceneSpokenText,
  seriesTitleText,
} from "../src/lib/schema.ts";
import { normaliseExplainer } from "../src/lib/explainer.ts";
import { estimateSpeechSec, layoutTimeline, pauseMsFor, stripTags, type TimelineScene } from "../src/lib/timeline.ts";

export const VIDEO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_DIR = resolve(VIDEO_DIR, "..", "..");
export const RENDERS_DIR = join(VIDEO_DIR, "out");
export const publicReelDir = (id: string) => join(VIDEO_DIR, "public", "reels", id);

export const ensureDir = (p: string) => {
  if (!existsSync(p)) mkdirSync(p, { recursive: true });
};

export const reelIdArg = () => {
  const id = process.argv.slice(2).find((a) => !a.startsWith("-"));
  if (!id) {
    console.error("usage: <command> <reel-id>");
    process.exit(2);
  }
  return id;
};

export const argValue = (name: string) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

const TRANSITION_FRAMES = 10;
const END_CARD_FRAMES = 84;
const FIRST_LEAD_FRAMES = 4;
const FPS = 30;

export type SceneTiming = TimelineScene & { id: string; words: { frame: number; w: string }[]; spoken: string };

export const reelTiming = (id: string) => {
  const dir = publicReelDir(id);
  const script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8"));
  const timingPath = join(dir, "timing.json");
  const timing: any = existsSync(timingPath) ? JSON.parse(readFileSync(timingPath, "utf8")) : { scenes: {} };
  const v2 = timing.version === 2 && typeof timing.audio === "string" && existsSync(join(dir, timing.audio));
  let prevEnd = 0;
  const input = (script.scenes as any[]).map((s) => {
    const t = timing.scenes?.[s.id];
    const spokenText = sceneSpokenText(s);
    const speechSec =
      typeof t?.durationSec === "number" && t.durationSec > 0
        ? t.durationSec
        : estimateSpeechSec(spokenText, s.delivery?.pace, LANGUAGE.charsPerSec);
    const pauseMs = pauseMsFor(s);
    const startSec = v2 ? (typeof t?.startSec === "number" ? t.startSec : prevEnd) : undefined;
    if (v2) prevEnd = (startSec ?? 0) + speechSec + pauseMs / 1000;
    return { id: s.id, speechSec, pauseMs, startSec };
  });
  const tl = layoutTimeline(input, v2 ? "v2" : "v1", {
    fps: FPS,
    transitionFrames: TRANSITION_FRAMES,
    endCardFrames: END_CARD_FRAMES,
    firstLeadFrames: FIRST_LEAD_FRAMES,
    totalSec: timing.totalSec,
  });
  const scenes: SceneTiming[] = (script.scenes as any[]).map((s, i) => {
    const L = tl.scenes[i];
    const t = timing.scenes?.[s.id];
    const startSec = t?.startSec;
    const speechAbs = L.startFrame + L.leadFrames;
    const words = (Array.isArray(t?.words) ? t.words : []).map((w: any) => ({
      frame: speechAbs + (Number(w.t) - (typeof startSec === "number" ? startSec : 0)) * FPS - L.startFrame,
      w: String(w.w ?? "").trim(),
    }));
    return { ...L, id: s.id, words: words.filter((w: any) => Number.isFinite(w.frame) && w.w), spoken: stripTags(sceneSpokenText(s)) };
  });
  return { script, timing, format: String(script.meta?.format ?? "comic"), scenes, warnings: tl.warnings };
};

const SENTENCE_END = /[.?!…;।]\s*["'”’)\]]*\s*$/;
export const endsSentence = (t: unknown) =>
  SENTENCE_END.test(String(t ?? "").replace(/\[[^\]]*\]/g, "").trim());
const PAUSE_CLASS_MS: Record<string, number> = { comma: 250, beat: 600, dramatic: 1200, scene: 1800 };
const pauseMsOf = (sc: any) =>
  typeof sc?.pause_after_ms === "number"
    ? Math.max(-350, sc.pause_after_ms)
    : PAUSE_CLASS_MS[sc?.pause_class] ?? 0;

const TAGS = ["[laughs]", "[chuckles]", "[sighs]", "[gasps]", "[whispers]", "[clears throat]", "[hmm]"];

const loadAvailableCues = (): Set<string> | null => {
  const audioDir = join(VIDEO_DIR, "public", "audio");
  if (!existsSync(audioDir)) return null;
  const manifests = readdirSync(audioDir).filter((f) => /^manifest\..+\.json$/.test(f));
  if (manifests.length === 0) return null;
  const cues = new Set<string>();
  for (const m of manifests) {
    try {
      const data = JSON.parse(readFileSync(join(audioDir, m), "utf8"));
      const rows = Array.isArray(data) ? data : (data.files ?? data.entries ?? data.rows ?? data.items ?? []);
      for (const r of Array.isArray(rows) ? rows : []) {
        if (typeof r?.cue === "string" && r.cue) cues.add(r.cue);
      }
    } catch {
      // ignore malformed optional manifest
    }
  }
  return cues;
};

const posesSignature = (v: any) =>
  CHARACTER_IDS.map((cid) => {
    const keySnake = `${cid.replace(/-/g, "_")}_pose`;
    return `${cid}:${v?.poses?.[cid] ?? v?.[`${cid}_pose`] ?? v?.[keySnake] ?? ""}`;
  }).join(",");

/** Returns a list of contract violations against the active pack theme (empty = valid). */
export const validateScript = (path: string): string[] => {
  const errs: string[] = [];
  let s: any;
  try {
    s = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    return [`cannot parse ${path}: ${(e as Error).message}`];
  }
  if (!Array.isArray(s.scenes) || s.scenes.length === 0) errs.push("scenes[] missing or empty");
  const availableCues = loadAvailableCues();
  const ids = new Set<string>();
  for (const sc of s.scenes ?? []) {
    const where = `scene ${sc.id ?? "?"}`;
    if (!sc.id || typeof sc.id !== "string") errs.push(`${where}: missing id`);
    else if (ids.has(sc.id)) errs.push(`${where}: duplicate id`);
    else if (!/^[A-Za-z0-9_-]+$/.test(sc.id)) errs.push(`${where}: id must be [A-Za-z0-9_-]`);
    ids.add(sc.id);
    if (!SPEAKERS.includes(sc.speaker)) errs.push(`${where}: speaker "${sc.speaker}" not in [${SPEAKERS.join(", ")}]`);
    const spoken = sceneSpokenText(sc);
    if (!spoken.trim()) errs.push(`${where}: empty text`);
    const v = sc.visual ?? {};
    if (!v.background) errs.push(`${where}: visual.background missing`);
    else if (!BACKGROUNDS.includes(v.background)) errs.push(`${where}: visual.background "${v.background}" not in inventory`);
    if (!v.layout) errs.push(`${where}: visual.layout missing`);
    else if (!LAYOUTS.includes(v.layout)) errs.push(`${where}: visual.layout "${v.layout}" not in [${LAYOUTS.join(", ")}]`);
    if (v.camera !== undefined && !(CAMERAS as readonly string[]).includes(v.camera)) {
      errs.push(`${where}: visual.camera "${v.camera}" not in library`);
    }
    for (const cid of CHARACTER_IDS) {
      const allowedPoses = CHARACTERS[cid]?.poses ?? ["idle", "talk"];
      const keySnake = `${cid.replace(/-/g, "_")}_pose`;
      const p = v.poses?.[cid] ?? v[`${cid}_pose`] ?? v[keySnake] ?? (sc.speaker === cid ? v.pose : undefined);
      if (p !== undefined && !allowedPoses.includes(p)) {
        errs.push(`${where}: pose "${p}" for "${cid}" not in [${allowedPoses.join(", ")}]`);
      }
    }
    if (v.prop != null && !PROPS.includes(v.prop)) errs.push(`${where}: visual.prop "${v.prop}" not in inventory`);
    if (v.props != null) {
      if (!Array.isArray(v.props)) errs.push(`${where}: visual.props must be an array`);
      else {
        for (const p of v.props) if (!PROPS.includes(p)) errs.push(`${where}: visual.props entry "${p}" not in inventory`);
        const total = new Set([v.prop, ...v.props].filter(Boolean)).size;
        if (total > 3) errs.push(`${where}: visual.prop + visual.props is ${total} props (max 3)`);
      }
    }
    for (const t of spoken.match(/\[[^\]]*\]/g) ?? []) {
      if (!TAGS.includes(t)) errs.push(`${where}: tag ${t} not in the closed list (${TAGS.join(" ")})`);
    }
    const caption = sceneCaptionText(sc);
    if (caption && /\[[^\]]*\]/.test(caption)) errs.push(`${where}: caption must not contain [tags]`);
    if (sc.pause_after_ms !== undefined && (typeof sc.pause_after_ms !== "number" || sc.pause_after_ms < -350)) {
      errs.push(`${where}: pause_after_ms must be a number >= -350`);
    }
    if (sc.mode !== undefined && !(MODES as readonly string[]).includes(sc.mode)) errs.push(`${where}: mode "${sc.mode}" invalid`);
    if (sc.beat !== undefined && !(BEATS as readonly string[]).includes(sc.beat)) errs.push(`${where}: beat "${sc.beat}" invalid`);
    if (sc.pause_class !== undefined && !(PAUSE_CLASSES as readonly string[]).includes(sc.pause_class)) {
      errs.push(`${where}: pause_class "${sc.pause_class}" invalid`);
    }
    if (sc.breath_before !== undefined && typeof sc.breath_before !== "boolean") errs.push(`${where}: breath_before must be a boolean`);
    const dirNote = sc.direction ?? sc.direction_en;
    if (dirNote !== undefined && (typeof dirNote !== "string" || dirNote.length > 120)) {
      errs.push(`${where}: direction must be a string of at most 120 chars`);
    }
    // Explainer cut-in (visual.explainer; scene-level `explainer` accepted as an
    // alias): same normaliser the renderer uses, so a block the gate accepts is
    // exactly what renders. Placement over time (hook zone, duration, adjacency
    // against real timings) is check-explainer's job; the count/position rules
    // that need no timing live here so prepare-reel fails closed.
    const rawExplainer = v.explainer ?? (sc as any).explainer;
    if (rawExplainer !== undefined && rawExplainer !== null) {
      const sceneProps = [...new Set([v.prop, ...(Array.isArray(v.props) ? v.props : [])].filter(Boolean).map(String))];
      const { errors } = normaliseExplainer(rawExplainer, { sceneId: sc.id, spoken, sceneProps, knownProps: PROPS });
      for (const e of errors) errs.push(`${where}: ${e}`);
    }
    const a = sc.audio;
    if (a !== undefined) {
      if (typeof a !== "object" || a === null) errs.push(`${where}: audio must be an object`);
      else {
        if (a.ambience !== undefined && a.ambience !== "none" && availableCues && !availableCues.has(a.ambience)) {
          errs.push(`${where}: audio.ambience "${a.ambience}" not in audio manifests`);
        }
        if (a.music !== undefined && !["bed", "sting", "none"].includes(a.music)) errs.push(`${where}: audio.music "${a.music}"`);
        if (a.sfx !== undefined && !Array.isArray(a.sfx)) errs.push(`${where}: audio.sfx must be an array`);
        for (const e of Array.isArray(a.sfx) ? a.sfx : []) {
          if (availableCues && !availableCues.has(e?.cue)) errs.push(`${where}: audio.sfx cue "${e?.cue}" not in audio manifests`);
          if (e?.at !== undefined && e.at !== "start" && e.at !== "end" && typeof e.at !== "number") errs.push(`${where}: audio.sfx at "${e.at}"`);
        }
      }
    }
  }

  // Explainer placement that needs no timing: at most 4 cut-ins per reel, never
  // on adjacent lines, never on the first scene (the hook zone) or the last
  // scene (the ask). Timed rules (first 3 s, host duration, step readability)
  // are enforced by check-explainer against the resolved timeline.
  {
    const allScenes = Array.isArray(s.scenes) ? s.scenes : [];
    const explHosts = allScenes
      .map((sc: any, idx: number) => ({ idx, id: sc?.id, expl: sc?.visual?.explainer ?? sc?.explainer }))
      .filter((h: any) => h.expl !== undefined && h.expl !== null);
    if (explHosts.length > 4) errs.push(`explainer: ${explHosts.length} cut-ins (max 4 per reel)`);
    for (let i = 0; i < explHosts.length; i++) {
      const h = explHosts[i];
      if (h.idx === 0) errs.push(`explainer: cut-in on first scene ${h.id} (never over the hook)`);
      if (h.idx === allScenes.length - 1) errs.push(`explainer: cut-in on final scene ${h.id} (never over the ask)`);
      if (i > 0 && h.idx === explHosts[i - 1].idx + 1) errs.push(`explainer: back-to-back cut-ins on ${explHosts[i - 1].id} and ${h.id} (leave a normal scene between cut-ins)`);
    }
  }

  const scenes = Array.isArray(s.scenes) ? s.scenes : [];
  if (s.meta?.format === "serial-narrated") {
    for (let i = 0; i + 1 < scenes.length; i++) {
      const a = scenes[i], b = scenes[i + 1];
      if (a?.speaker === "none" || b?.speaker === "none") continue;
      if (endsSentence(sceneSpokenText(a))) continue;
      const pm = pauseMsOf(a);
      const av = a?.visual ?? {}, bv = b?.visual ?? {};
      const shotChange: string[] = [];
      for (const k of ["background", "layout", "prop", "camera"]) {
        if ((av as any)[k] !== (bv as any)[k]) shotChange.push(`${k} ${(av as any)[k]} -> ${(bv as any)[k]}`);
      }
      if (posesSignature(av) !== posesSignature(bv)) shotChange.push("poses changed");
      if (pm > 0 || shotChange.length) {
        const why = [pm > 0 ? `designed pause ${pm}ms (${a?.pause_class ?? a?.pause_after_ms})` : "", shotChange.length ? `shot changed: ${shotChange.join(", ")}` : ""]
          .filter(Boolean)
          .join("; ");
        errs.push(`scene ${a?.id} -> ${b?.id}: mid-sentence split requires same shot and no designed pause (${why}).`);
      }
    }
  }
  if (s.meta?.music !== undefined && s.meta.music !== "none" && availableCues && !availableCues.has(s.meta.music)) {
    errs.push(`meta.music "${s.meta.music}" not in audio manifests`);
  }
  if (s.meta?.format !== undefined && !(FORMATS as readonly string[]).includes(s.meta.format)) {
    errs.push(`meta.format "${s.meta.format}"`);
  }
  const series = s.meta?.series;
  if (series !== undefined) {
    if (typeof series !== "object" || series === null) errs.push("meta.series must be an object");
    else {
      const title = seriesTitleText(series);
      if (series.title !== undefined && typeof title !== "string") errs.push("meta.series.title must be a string");
      for (const k of ["part", "of"] as const) {
        if (series[k] !== undefined && (!Number.isInteger(series[k]) || series[k] < 1)) errs.push(`meta.series.${k} must be a positive integer`);
      }
    }
  }
  return errs;
};
