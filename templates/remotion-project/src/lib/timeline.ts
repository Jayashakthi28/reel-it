// Pure timing helpers (no imports), shared by src/lib/resolve.ts (in the bundle) and scripts/render.mts
// (plain node with type stripping). Keep this file free of imports and non-erasable TS syntax.

/** Inline non-verbal tags (contract v0.3+), e.g. "[laughs]". Never shown on screen or counted. */
export const TAG_RE = /\[[^\]]*\]/g;

/** Strips inline [tags] and tidies the whitespace they leave behind. */
export const stripTags = (text: string) =>
  text
    .replace(TAG_RE, " ")
    .replace(/\s+([,.!?…])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();

export const DEFAULT_CHARS_PER_SEC = 15;

/** Speech length estimate when there is no audio: charsPerSec (tags ignored), scaled by delivery.pace. */
export const estimateSpeechSec = (text: string, pace?: string, charsPerSec = DEFAULT_CHARS_PER_SEC) => {
  const chars = [...stripTags(text).replace(/\s+/g, "")].length;
  const rate = charsPerSec > 0 ? charsPerSec : DEFAULT_CHARS_PER_SEC;
  const mult = pace === "slow" ? 1.2 : pace === "brisk" ? 0.85 : 1;
  return Math.max(1.6, (chars / rate) * mult);
};

/** v0.4 pause classes, in ms. */
export const PAUSE_CLASS_MS: Record<string, number> = { comma: 250, beat: 600, dramatic: 1200, scene: 1800 };

/**
 * Gap after a scene. An explicit `pause_after_ms` overrides the class;
 * otherwise a known `pause_class` supplies it, falling back to 250 ms.
 */
export const pauseMsFor = (s: { pause_after_ms?: number; pause_class?: string }, fallback = 250) => {
  if (typeof s.pause_after_ms === "number") return Math.max(-350, s.pause_after_ms);
  if (s.pause_class && Object.prototype.hasOwnProperty.call(PAUSE_CLASS_MS, s.pause_class)) return PAUSE_CLASS_MS[s.pause_class];
  return fallback;
};

export type TimelineIn = {
  id: string;
  speechSec: number;
  pauseMs: number;
  /** v2 only: where this scene's speech starts on the dialogue track */
  startSec?: number;
};

export type TimelineScene = {
  /** absolute frame at which the scene's sequence starts (its incoming transition starts here) */
  startFrame: number;
  /** frames from startFrame to the start of speech */
  leadFrames: number;
  speechFrames: number;
  /** frames after speech end (negative when the next scene overlaps this one's speech) */
  tailFrames: number;
  durationInFrames: number;
  /** frames of speech that are on screen before the next transition starts (caption timing) */
  captionFrames: number;
};

export type Timeline = {
  scenes: TimelineScene[];
  /** absolute frame at which the end card's sequence (and its incoming transition) starts */
  endCardStart: number;
  totalFrames: number;
  warnings: string[];
};

export type TimelineOpts = {
  fps: number;
  transitionFrames: number;
  endCardFrames: number;
  firstLeadFrames: number;
  /** v2: length of dialogue.wav */
  totalSec?: number;
};

/**
 * v1 (per-scene wavs): scenes laid out back to back; each speech starts once the incoming transition is done.
 * v2 (one dialogue.wav from t=0): the incoming transition of scene i ends exactly at its `startSec`, and the scene
 * runs until the next scene's transition starts, so negative pauses overlap the outgoing line.
 */
export const layoutTimeline = (input: TimelineIn[], mode: "v1" | "v2", o: TimelineOpts): Timeline => {
  const T = o.transitionFrames;
  const warnings: string[] = [];
  const scenes: TimelineScene[] = [];
  const speechFramesOf = (s: TimelineIn) => Math.max(1, Math.ceil(s.speechSec * o.fps));

  if (mode === "v1") {
    let cursor = 0;
    input.forEach((s, i) => {
      const leadFrames = i === 0 ? o.firstLeadFrames : T;
      const speechFrames = speechFramesOf(s);
      const pauseFrames = Math.round((Math.max(0, s.pauseMs) / 1000) * o.fps);
      // the next scene's transition overlaps our tail, so the tail must cover it
      const tailFrames = Math.max(pauseFrames, T + 2);
      const durationInFrames = leadFrames + speechFrames + tailFrames;
      scenes.push({ startFrame: cursor, leadFrames, speechFrames, tailFrames, durationInFrames, captionFrames: speechFrames });
      cursor += durationInFrames - T; // next scene overlaps by one transition
    });
    return { scenes, endCardStart: cursor, totalFrames: Math.max(1, cursor + o.endCardFrames), warnings };
  }

  // v2
  const speechStart = input.map((s) => Math.max(0, Math.round((s.startSec ?? 0) * o.fps)));
  const starts: number[] = [];
  input.forEach((s, i) => {
    if (i === 0) return starts.push(0);
    let a = speechStart[i] - T;
    const min = starts[i - 1] + T + 2; // every sequence must outlast its two transitions
    if (a < min) {
      warnings.push(`${s.id}: starts ${((min - a) / o.fps).toFixed(2)}s too soon after the previous scene; delayed visually`);
      a = min;
    }
    starts.push(a);
  });
  const last = input.length - 1;
  const lastSpeechEnd = speechStart[last] + speechFramesOf(input[last]);
  const totalSec = o.totalSec ?? lastSpeechEnd / o.fps;
  const endCardStart = Math.max(
    Math.round((totalSec + input[last].pauseMs / 1000) * o.fps) - T,
    lastSpeechEnd + 2,
    starts[last] + T + 2,
  );
  input.forEach((s, i) => {
    const startFrame = starts[i];
    const nextStart = i < last ? starts[i + 1] : endCardStart;
    const durationInFrames = nextStart - startFrame + T;
    const leadFrames = Math.max(0, speechStart[i] - startFrame);
    const speechFrames = speechFramesOf(s);
    scenes.push({
      startFrame,
      leadFrames,
      speechFrames,
      tailFrames: durationInFrames - leadFrames - speechFrames,
      durationInFrames,
      captionFrames: Math.max(1, Math.min(speechFrames, durationInFrames - T - leadFrames)),
    });
  });
  return { scenes, endCardStart, totalFrames: endCardStart + o.endCardFrames, warnings };
};
