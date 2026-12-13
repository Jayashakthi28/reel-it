// Pack-driven types + normalisers for reel scripts.
import type { ResolvedExplainer } from "./explainer.ts";
import { BACKGROUNDS, CHARACTER_IDS, CHARACTERS, LAYOUTS, PROPS, SPEAKERS } from "./theme.ts";

export const CAMERAS = ["static", "push-in", "pan-left", "pan-right", "shake"] as const;
export const FORMATS = ["comic", "serial-narrated"] as const;
export const MODES = ["narration", "dialogue"] as const;
export const BEATS = ["hook", "framing", "stake", "build", "rule", "turn", "callback", "cliffhanger"] as const;
export const PAUSE_CLASSES = ["comma", "beat", "dramatic", "scene"] as const;
/** Renderer-only extension, no contract enum: unknown values fall back to "none". */
export const MEMORY_GRADES = ["sepia", "vignette", "both"] as const;

export type Background = string;
export type Layout = string;
export type PropId = string;
export type Camera = (typeof CAMERAS)[number];
export type Speaker = string;
export type Format = (typeof FORMATS)[number];
export type Mode = (typeof MODES)[number];
export type Beat = (typeof BEATS)[number];
export type PauseClass = (typeof PAUSE_CLASSES)[number];
export type MemoryGrade = (typeof MEMORY_GRADES)[number] | "none";

export type SeriesMeta = {
  id?: string;
  title?: string;
  title_en?: string;
  title_ta?: string;
  part?: number;
  of?: number;
  prev_echo?: string;
};

export type SceneVisual = {
  background: Background;
  layout: Layout;
  /** Map of character role id -> pose name (preferred pack-driven form). */
  poses?: Record<string, string>;
  /** Single pose shorthand for the scene's speaker. */
  pose?: string;
  prop?: PropId | null;
  /** Up to 2 extra props alongside `prop` (max 3 unique props total). */
  props?: PropId[] | null;
  burst?: string;
  burst_en?: string;
  burst_ta?: string;
  label?: string;
  label_en?: string;
  label_ta?: string;
  /**
   * Optional data-driven explainer cut-in for this scene (see lib/explainer.ts
   * for the shape and rules). The card draws the scene's own prop art; every
   * string is copied from this scene's spoken text.
   */
  explainer?: Record<string, unknown> | null;
  camera?: Camera;
  /** Optional role-id pose fields such as `<roleId>_pose` are read dynamically. */
  [key: string]: unknown;
};

export type SceneAudio = {
  ambience?: string;
  sfx?: { cue: string; at?: "start" | "end" | number }[];
  music?: "bed" | "sting" | "none";
};

export type ScriptScene = {
  id: string;
  speaker: Speaker;
  /** Canonical spoken text (may contain inline [tags]; never shown on screen). */
  text?: string;
  /** Language-suffixed aliases accepted for compatibility. */
  text_en?: string;
  text_ta?: string;
  caption?: string;
  caption_en?: string;
  caption_ta?: string;
  delivery?: { emotion?: string; pace?: string; direction?: string };
  visual: SceneVisual;
  pause_after_ms?: number;
  audio?: SceneAudio;
  mode?: Mode;
  beat?: Beat;
  pause_class?: PauseClass;
  breath_before?: boolean;
  direction_en?: string;
  direction?: string;
};

export type ReelScript = {
  id: string;
  version: number;
  meta: {
    title?: string;
    title_en?: string;
    title_ta?: string;
    pillar?: string;
    emotion?: string;
    hook_type?: string;
    target_sec?: number;
    cta?: string;
    cta_en?: string;
    cta_ta?: string;
    music?: string;
    format?: Format;
    series?: SeriesMeta;
    memory_grade?: MemoryGrade | string;
    sources?: { title?: string; url?: string; note?: string }[];
  };
  scenes: ScriptScene[];
  post?: {
    caption?: string;
    caption_en?: string;
    caption_ta?: string;
    hashtags?: string[];
    cta?: string;
    cta_en?: string;
    cta_ta?: string;
  };
};

export const sceneSpokenText = (s: { text?: string; text_en?: string; text_ta?: string }): string =>
  String(s.text ?? s.text_en ?? s.text_ta ?? "");

export const sceneCaptionText = (s: { caption?: string; caption_en?: string; caption_ta?: string }): string =>
  String(s.caption ?? s.caption_en ?? s.caption_ta ?? "");

export const visualBurstText = (v?: Partial<SceneVisual> | null): string =>
  String(v?.burst ?? v?.burst_en ?? v?.burst_ta ?? "");

export const visualLabelText = (v?: Partial<SceneVisual> | null): string =>
  String(v?.label ?? v?.label_en ?? v?.label_ta ?? "");

export const seriesTitleText = (series?: SeriesMeta | null): string =>
  String(series?.title ?? series?.title_en ?? series?.title_ta ?? "");

export const scriptCtaText = (script?: Partial<ReelScript> | null): string =>
  String(
    script?.post?.cta ??
      script?.post?.cta_en ??
      script?.post?.cta_ta ??
      script?.meta?.cta ??
      script?.meta?.cta_en ??
      script?.meta?.cta_ta ??
      "",
  );

export type TimingWord = { t: number; w: string };

export type TimingJson = {
  version?: number;
  audio?: string;
  totalSec?: number;
  wordsVersion?: number;
  scenes: Record<string, { durationSec: number; startSec?: number; words?: TimingWord[] }>;
};

export type SceneWord = { frame: number; w: string };

export type ResolvedScene = {
  id: string;
  index: number;
  speaker: Speaker;
  caption: string;
  spoken: string;
  words: SceneWord[];
  emotion: string;
  background: Background;
  layout: Layout;
  poses: Record<string, string>;
  prop: PropId | null;
  props: PropId[];
  burst: string | null;
  label: string | null;
  /** Resolved explainer cut-in for this scene, or null (see lib/explainer.ts). */
  explainer: ResolvedExplainer | null;
  camera: Camera;
  audio: string | null;
  soundOverride: SceneAudio | null;
  leadFrames: number;
  speechFrames: number;
  tailFrames: number;
  durationInFrames: number;
  captionFrames: number;
  startFrame: number;
  introChars: Record<string, boolean>;
  mode: Mode | null;
  beat: Beat | null;
  memory: MemoryGrade;
  badge: { text: string; sub: string | null; fromFrame: number } | null;
  continuousFromPrev: boolean;
  prevPoses: Record<string, string | null>;
  prevMemory: MemoryGrade;
  runStartFrame: number;
  runDurationInFrames: number;
  focusSpeaker: Speaker;
};

export type ReelProps = {
  reelId: string;
  soundManifestDir?: string;
  soundManifests?: string[];
  resolved?: {
    scenes: ResolvedScene[];
    format: Format;
    seriesBadge: { text: string; sub: string; fromFrame: number } | null;
    title: string;
    cta: string;
    hashtags: string[];
    dialogue: { src: string; spans: SpeechSpan[] } | null;
    narrationMix: { src: string } | null;
    sound: SoundPlan;
    endCardStart: number;
    endCardFrames: number;
    transitionFrames: number;
    warnings: string[];
  };
};

export type SpeechSpan = { speaker: string; from: number; to: number };

export type SoundLayerKind = "ambience" | "sfx" | "music";

export type SoundClip = {
  key: string;
  layer: SoundLayerKind;
  cue: string;
  src: string;
  from: number;
  durationInFrames: number | null;
  loop: boolean;
  gainDb: number;
  fadeInFrames: number;
  fadeOutFrames: number;
  bed?: boolean;
};

export type SoundPlan = {
  clips: SoundClip[];
  duck: { spans: [number, number][]; attackFrames: number; releaseFrames: number; depthDb: number };
  bedMutes: [number, number][];
  swell: { from: number; frames: number; gainDb: number } | null;
};

export const pick = <T extends string>(
  list: readonly T[],
  v: unknown,
  fallback: T,
  warn: (m: string) => void,
  what: string,
): T => {
  if (v === undefined || v === null || v === "") return fallback;
  if (list.includes(v as T)) return v as T;
  warn(`unknown ${what} "${String(v)}" -> using "${fallback}"`);
  return fallback;
};

export const normaliseVisual = (s: ScriptScene, warn: (m: string) => void) => {
  const v = (s.visual ?? {}) as Partial<SceneVisual>;
  const speaker = pick(SPEAKERS, s.speaker, "none", warn, `${s.id}.speaker`);
  const singleProp: PropId | null = !v.prop
    ? null
    : PROPS.includes(v.prop)
      ? v.prop
      : (warn(`unknown ${s.id}.prop "${String(v.prop)}" -> no prop`), null);
  const extraProps: PropId[] = [];
  if (v.props != null) {
    if (!Array.isArray(v.props)) warn(`${s.id}.props must be an array -> ignored`);
    else
      for (const p of v.props) {
        if (typeof p === "string" && PROPS.includes(p)) extraProps.push(p);
        else warn(`unknown ${s.id}.props entry "${String(p)}" -> ignored`);
      }
  }
  const mergedProps = [...new Set([singleProp, ...extraProps].filter((p): p is PropId => !!p))];
  if (mergedProps.length > 3) warn(`${s.id}.props: ${mergedProps.length} props -> keeping first 3`);
  const propList = mergedProps.slice(0, 3);

  const poses: Record<string, string> = {};
  for (const id of CHARACTER_IDS) {
    const allowed = CHARACTERS[id]?.poses ?? ["idle", "talk"];
    const defaultPose = speaker === id ? "talk" : "idle";
    const keySnake = `${id.replace(/-/g, "_")}_pose`;
    const keyExact = `${id}_pose`;
    const rawPose =
      v.poses?.[id] ??
      v[keyExact] ??
      v[keySnake] ??
      (speaker === id ? v.pose : undefined);
    poses[id] = pick(allowed, rawPose, defaultPose, warn, `${s.id}.poses.${id}`);
  }

  return {
    speaker,
    background: pick(BACKGROUNDS, v.background, BACKGROUNDS[0] ?? "kitchen", warn, `${s.id}.background`),
    layout: pick(LAYOUTS, v.layout, "duo", warn, `${s.id}.layout`),
    poses,
    prop: propList[0] ?? null,
    props: propList,
    camera: pick(CAMERAS, v.camera, "static", warn, `${s.id}.camera`),
  };
};

/** Like pick(), but an absent value stays null and an unknown one is ignored. */
export const pickOptional = <T extends string>(
  list: readonly T[],
  v: unknown,
  warn: (m: string) => void,
  what: string,
): T | null => {
  if (v === undefined || v === null || v === "") return null;
  if (list.includes(v as T)) return v as T;
  warn(`unknown ${what} "${String(v)}" -> ignored`);
  return null;
};

/**
 * v0.4 `mode`: a known value wins. When absent it is inferred:
 * in a serial, the first character (or left slot) defaults to narration and others to dialogue;
 * in a comic, all speaking lines are dialogue; "none" has no mode.
 */
export const resolveMode = (
  raw: unknown,
  speaker: Speaker,
  format: Format,
  warn: (m: string) => void,
  id: string,
): Mode | null => {
  if (speaker === "none") return null;
  if (raw === "narration" || raw === "dialogue") return raw;
  if (raw !== undefined && raw !== null && raw !== "") warn(`unknown ${id}.mode "${String(raw)}" -> inferred`);
  if (format === "serial-narrated") return speaker === CHARACTER_IDS[0] ? "narration" : "dialogue";
  return "dialogue";
};
