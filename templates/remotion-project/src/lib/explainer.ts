// Data-driven explainer cut-ins: the scene-director writes DATA (never JSX), the
// renderer draws it. A cut-in plays inside one spoken line: the scene is shown
// first (the speaker points at the real object), an iris opens into a portrait
// explainer card built around the scene's own prop art, then the iris closes
// back onto the scene while the voice keeps playing.
//
// Channel-neutral by design: every string in a spec is copied from the reel's
// own script wording (the gate proves the substring), the subject is a prop id
// the scene already shows, and the look comes from the active pack theme. A
// pack that wants a different card restyles ExplainerCutIn, never this file.
//
// Raw `visual.explainer` shape (plain keys preferred; language-suffixed keys
// such as `title_<lang>` are accepted and normalised, like the rest of the
// contract):
// {
//   "lines": ["s2"],                  // v1: exactly [the host scene id]
//   "subject_prop": "onion",          // must appear in the host scene's props
//   "title": "tiny sulfur gas",       // copied from the host line
//   "kicker": "Broken cells",         // optional, also copied
//   "steps": [
//     { "label": "Broken onion cells", "caption": "Broken onion cells release",
//       "mark": "none", "graphic": "crosssection" },
//     { "label": "tiny sulfur gas", "caption": "a tiny sulfur gas",
//       "mark": "bad", "graphic": "arrows" }
//   ],
//   "sound": ["pop", "whoosh", "ding"]  // optional, from EXPLAINER_SOUND_CUES
// }
//
// Rules enforced here and by scripts/check-explainer.mts: 2-4 steps; every
// step carries a graphic; marks are good | bad | none; 2-4 cut-ins per reel at
// most (placement rules live in the gate); text fits its box measured with the
// real display/caption font advances.

import { stripTags } from "./timeline.ts";
import { clamp, visualLength } from "./util.ts";

export const EXPLAINER_GRAPHICS = ["split", "counter", "arrows", "zoom", "crosssection"] as const;
export type ExplainerGraphic = (typeof EXPLAINER_GRAPHICS)[number];

export const EXPLAINER_MARKS = ["good", "bad", "none"] as const;
export type ExplainerMark = (typeof EXPLAINER_MARKS)[number];

/** Short effects that sit under the voice at a low gain (see resolve.ts). */
export const EXPLAINER_SOUND_CUES = [
  "pop", "whoosh", "ding", "tick", "thud", "splash", "pour", "sizzle", "sparkle", "chime", "boing",
] as const;
export type ExplainerSoundCue = (typeof EXPLAINER_SOUND_CUES)[number];

/**
 * Explainer safe zone on the 1080x1920 frame: x 40..1040, top 10% (192),
 * bottom 22% exclusion (1498). The card's boxes live inside it by construction
 * and the layout gate re-measures them.
 */
export const EXPLAINER_SAFE = { left: 40, right: 1040, top: 192, bottom: 1498 } as const;

export type ExplainerBox = { x: number; y: number; w: number; h: number };

/** Card bands: header carries kicker+title, subject carries the art, caption the current step. */
export const EXPLAINER_LAYOUT: Record<"header" | "subject" | "caption", ExplainerBox> = {
  header: { x: 64, y: 220, w: 952, h: 210 },
  subject: { x: 80, y: 460, w: 920, h: 700 },
  caption: { x: 64, y: 1200, w: 952, h: 250 },
};

/** Coordinate system of the subject art inside the subject band. */
export const EXPLAINER_ART = { width: 920, height: 700 } as const;

/** Font sizes shared by the renderer and the layout gate (single source of truth). */
export const explainerTitleFont = (title: string) => (title.length > 22 ? 52 : 62);
export const explainerCaptionFont = (caption: string) => (caption.length > 44 ? 38 : 43);
export const EXPLAINER_KICKER_FONT = 30;
export const EXPLAINER_TAG_FONT = 28;
export const EXPLAINER_TITLE_LINE = 1.12;
export const EXPLAINER_CAPTION_LINE = 1.24;

/** Caption text width: box minus padding (32px each side), the dot column and its gap. */
export const EXPLAINER_CAPTION_TEXT_W = EXPLAINER_LAYOUT.caption.w - 64 - 18 - 18;
/** Inner text width of the header band. */
export const EXPLAINER_HEADER_TEXT_W = EXPLAINER_LAYOUT.header.w;
/** Tag pill height in art coordinates. */
export const EXPLAINER_TAG_H = 62;
/** Where step tag pills sit in art coordinates (top corners, clear of the subject). */
export const EXPLAINER_TAG_SLOTS: { x: number; y: number }[] = [
  { x: 150, y: 58 },
  { x: 770, y: 58 },
  { x: 150, y: 632 },
  { x: 770, y: 632 },
];
/** Subject art placement per graphic: prop origins (bottom-centre) in art coordinates. */
export const EXPLAINER_PROP_BOX: Record<ExplainerGraphic, { cx: number; baseY: number; fitW: number; fitH: number }> = {
  split: { cx: 460, baseY: 560, fitW: 380, fitH: 360 },
  counter: { cx: 460, baseY: 560, fitW: 620, fitH: 440 },
  arrows: { cx: 460, baseY: 560, fitW: 620, fitH: 440 },
  zoom: { cx: 460, baseY: 560, fitW: 620, fitH: 440 },
  crosssection: { cx: 460, baseY: 560, fitW: 620, fitH: 440 },
};

export type ExplainerStep = {
  /** Short tag drawn next to the subject (1-3 words, copied from the line). */
  label: string;
  /** Sentence shown in the caption band while this step is on. */
  caption: string;
  mark: ExplainerMark;
  graphic: ExplainerGraphic;
};

export type ExplainerSpec = {
  /** Scenes the cut-in covers; v1 requires exactly the host scene. */
  lines: string[];
  /** Prop id the card draws; must be visible in the host scene already. */
  subjectProp: string;
  title: string;
  kicker: string;
  steps: ExplainerStep[];
  sound: string[];
};

/** One effect resolved against the pack sound library, seconds from the cut-in start. */
export type ExplainerSoundClip = { cue: string; src: string; atSec: number; gainDb: number };

/** A spec plus its resolved timing (seconds from the host scene start) and sound. */
export type ResolvedExplainer = ExplainerSpec & {
  durationSec: number;
  openAtSec: number;
  cardAtSec: number;
  closeAtSec: number;
  endAtSec: number;
  /** Start of each step (seconds from the host scene start), same order as steps. */
  beatsSec: number[];
  soundClips: ExplainerSoundClip[];
  /** Card accent colour (the host background's accent, resolved by the caller). */
  accent: string;
};

/** Whitespace-normalised, tag-stripped text for substring checks. */
export const explainerNorm = (t: unknown) =>
  stripTags(String(t ?? ""))
    .replace(/\s+/g, " ")
    .trim();

const textField = (o: Record<string, unknown>, base: string): string => {
  for (const k of [base, `${base}_en`, `${base}_ta`]) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v;
  }
  for (const [k, v] of Object.entries(o)) {
    if (k.startsWith(`${base}_`) && typeof v === "string" && v.trim()) return v;
  }
  return "";
};

export type NormaliseExplainerOpts = {
  sceneId: string;
  /** The host scene's spoken text (any language alias). */
  spoken: string;
  /** Prop ids already visible in the host scene (prop + props). */
  sceneProps: string[];
  /** Prop ids the pack inventory knows (optional; empty = unchecked). */
  knownProps?: string[];
};

/**
 * Normalise and validate a raw `visual.explainer` block. Returns the canonical
 * spec (or null when it cannot be used) plus every problem found, so the
 * prepare/gate scripts can fail closed while the renderer drops a bad block
 * with a warning instead of crashing a render.
 */
export const normaliseExplainer = (
  raw: unknown,
  opts: NormaliseExplainerOpts,
): { spec: ExplainerSpec | null; errors: string[] } => {
  const errors: string[] = [];
  const at = `explainer (${opts.sceneId})`;
  if (raw === undefined || raw === null) return { spec: null, errors: [] };
  if (typeof raw !== "object" || Array.isArray(raw)) return { spec: null, errors: [`${at}: must be an object`] };
  const o = raw as Record<string, unknown>;

  const linesRaw = o.lines ?? o.at_line ?? o.line;
  const lines: string[] = Array.isArray(linesRaw)
    ? linesRaw.filter((x): x is string => typeof x === "string" && !!x)
    : typeof linesRaw === "string" && linesRaw
      ? [linesRaw]
      : [];
  if (!lines.length) errors.push(`${at}: lines is required (the scene id this cut-in explains)`);
  else if (lines.length !== 1 || lines[0] !== opts.sceneId)
    errors.push(`${at}: lines must be exactly ["${opts.sceneId}"] in v1 (one cut-in per line)`);

  const subjectProp = String(o.subject_prop ?? o.subjectProp ?? o.subject ?? "");
  if (!subjectProp) errors.push(`${at}: subject_prop is required`);
  else {
    if (!opts.sceneProps.includes(subjectProp))
      errors.push(`${at}: subject_prop "${subjectProp}" is not in this scene's props (${opts.sceneProps.join(", ") || "none"})`);
    if (opts.knownProps?.length && !opts.knownProps.includes(subjectProp))
      errors.push(`${at}: subject_prop "${subjectProp}" is not in the pack inventory`);
  }

  const spokenN = explainerNorm(opts.spoken);
  const copied = (what: string, text: string) => {
    if (!text) {
      errors.push(`${at}: ${what} is required`);
      return;
    }
    if (!spokenN.includes(explainerNorm(text)))
      errors.push(`${at}: ${what} "${explainerNorm(text)}" is not copied from the host line (no new wording)`);
  };

  const title = textField(o, "title");
  copied("title", title);
  const kicker = textField(o, "kicker");
  if (kicker && !spokenN.includes(explainerNorm(kicker)))
    errors.push(`${at}: kicker "${explainerNorm(kicker)}" is not copied from the host line`);

  const rawSteps = Array.isArray(o.steps) ? o.steps : [];
  if (rawSteps.length < 2 || rawSteps.length > 4)
    errors.push(`${at}: steps must hold 2-4 steps (got ${rawSteps.length})`);
  const steps: ExplainerStep[] = rawSteps.map((rawStep, i) => {
    const s = (rawStep && typeof rawStep === "object" ? rawStep : {}) as Record<string, unknown>;
    const label = textField(s, "label");
    const caption = textField(s, "caption");
    copied(`steps[${i}].label`, label);
    copied(`steps[${i}].caption`, caption);
    const markRaw = String(s.mark ?? "none");
    const mark: ExplainerMark = (EXPLAINER_MARKS as readonly string[]).includes(markRaw) ? (markRaw as ExplainerMark) : "none";
    if (!(EXPLAINER_MARKS as readonly string[]).includes(markRaw))
      errors.push(`${at}: steps[${i}].mark "${markRaw}" must be good | bad | none`);
    const graphicRaw = String(s.graphic ?? "zoom");
    const graphic: ExplainerGraphic = (EXPLAINER_GRAPHICS as readonly string[]).includes(graphicRaw)
      ? (graphicRaw as ExplainerGraphic)
      : "zoom";
    if (!(EXPLAINER_GRAPHICS as readonly string[]).includes(graphicRaw))
      errors.push(`${at}: steps[${i}].graphic "${graphicRaw}" must be one of ${EXPLAINER_GRAPHICS.join(", ")}`);
    return { label, caption, mark, graphic };
  });

  const soundRaw = o.sound ?? o.sound_cues ?? o.cues;
  const soundList: string[] = Array.isArray(soundRaw)
    ? soundRaw.filter((x): x is string => typeof x === "string" && !!x)
    : typeof soundRaw === "string" && soundRaw
      ? [soundRaw]
      : ["pop", "whoosh"];
  const sound = soundList.slice(0, 4);
  for (const cue of soundList)
    if (!(EXPLAINER_SOUND_CUES as readonly string[]).includes(cue))
      errors.push(`${at}: sound cue "${cue}" is not in the closed list (${EXPLAINER_SOUND_CUES.join(", ")})`);

  if (errors.length) return { spec: null, errors };
  return {
    spec: { lines, subjectProp, title: title.trim(), kicker: kicker.trim(), steps, sound },
    errors: [],
  };
};

export type ExplainerTimingInput = {
  /** Host scene duration in seconds (the cut-in window). */
  durationSec: number;
  /** Seconds from scene start to speech start. */
  leadSec: number;
  /** Speech duration in seconds. */
  speechSec: number;
  /** Host scene spoken text, for proportional step placement. */
  spoken: string;
};

/**
 * Resolve the cut-in clock inside its host scene: context (scene visible,
 * speaker pointing), iris open, card with one step per beat, iris close.
 * Step beats follow the words: a step starts where its caption starts in the
 * spoken line (character-proportional), clamped into the card window and
 * kept at least 0.7 s apart so every step stays readable.
 */
export const explainerTiming = (
  spec: ExplainerSpec,
  t: ExplainerTimingInput,
): { openAtSec: number; cardAtSec: number; closeAtSec: number; endAtSec: number; beatsSec: number[] } => {
  const D = Math.max(0.5, t.durationSec);
  const cardAt = Math.min(Math.max(0.24 * D, 1.1), 0.42 * D);
  const openAt = Math.max(0, cardAt - 0.55);
  const closeAt = D - Math.min(Math.max(0.15 * D, 0.85), 1.5);
  const endAt = Math.max(cardAt + 0.5, D - 0.12);
  const spokenN = explainerNorm(t.spoken);
  const total = Math.max(1, visualLength(spokenN));
  const last = Math.max(cardAt, closeAt - 0.55);
  let beats = spec.steps.map((step, i) => {
    const cap = explainerNorm(step.caption);
    const idx = cap ? spokenN.indexOf(cap) : -1;
    if (idx < 0) return cardAt + ((last - cardAt) * i) / Math.max(1, spec.steps.length - 1 || 1);
    const ratio = visualLength(spokenN.slice(0, idx)) / total;
    return clamp(t.leadSec + ratio * Math.max(0, t.speechSec), cardAt, last);
  });
  // Keep beats ordered with a readable gap; if the proportional beats cannot
  // fit, fall back to even spacing across the card window.
  for (let i = 1; i < beats.length; i++) beats[i] = Math.max(beats[i], beats[i - 1] + 0.7);
  if (beats.length && beats[beats.length - 1] > last) {
    beats = spec.steps.map((_, i) => cardAt + ((last - cardAt) * i) / Math.max(1, spec.steps.length - 1 || 1));
  }
  return { openAtSec: openAt, cardAtSec: cardAt, closeAtSec: closeAt, endAtSec: endAt, beatsSec: beats };
};

/** Which step is on at `tSec` (seconds from the host scene start). */
export const explainerStepAt = (expl: Pick<ResolvedExplainer, "beatsSec">, tSec: number): number => {
  let idx = 0;
  expl.beatsSec.forEach((b, i) => {
    if (tSec >= b) idx = i;
  });
  return idx;
};
