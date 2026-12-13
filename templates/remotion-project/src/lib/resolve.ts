import { getAudioDurationInSeconds } from "@remotion/media-utils";
import { CalculateMetadataFunction, staticFile } from "remotion";
import {
  BEATS,
  FORMATS,
  MEMORY_GRADES,
  normaliseVisual,
  pick,
  pickOptional,
  resolveMode,
  sceneCaptionText,
  sceneSpokenText,
  scriptCtaText,
  seriesTitleText,
  visualBurstText,
  visualLabelText,
  type Beat,
  type MemoryGrade,
  type ReelProps,
  type ReelScript,
  type ResolvedScene,
  type SceneWord,
  type SpeechSpan,
  type TimingJson,
  type TimingWord,
} from "./schema";
import { explainerTiming, normaliseExplainer, type ExplainerSoundClip, type ResolvedExplainer } from "./explainer";
import { bedCueFor, DEFAULT_MANIFESTS, loadSoundLibrary, planSound, SOUND_DESIGN } from "./sound";
import { BG_ACCENT, BRAND, CHARACTER_IDS, CHARACTERS, FPS, LANGUAGE, PROPS, SERIES_TAG } from "./theme";
import { estimateSpeechSec, layoutTimeline, pauseMsFor, stripTags, type TimelineIn } from "./timeline";

export { estimateSpeechSec, stripTags };

export const TRANSITION_FRAMES = 10;
export const END_CARD_FRAMES = Math.round(2.8 * FPS);
const FIRST_LEAD_FRAMES = 4;

const fetchJson = async <T,>(path: string, signal?: AbortSignal): Promise<T | null> => {
  try {
    const res = await fetch(staticFile(path), { signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
};

const exists = async (path: string, signal?: AbortSignal) => {
  try {
    const res = await fetch(staticFile(path), { method: "HEAD", signal });
    return res.ok;
  } catch {
    return false;
  }
};

const clean = (t: string | undefined | null) => (t ? stripTags(t) : "");
const labelKey = (t: string) => t.replace(/^[•●·*‣-]\s*/u, "");

const phraseWords = (t: string) =>
  labelKey(clean(t).replace(/\s+/g, " ").trim())
    .split(" ")
    .map((w) => w.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "").toLowerCase())
    .filter(Boolean);

const containsPhrase = (words: string[], phrase: string[]) =>
  phrase.length > 0 && words.some((_, i) => phrase.every((w, j) => words[i + j] === w));

const formatSeriesPart = (part: number, of: number) =>
  (BRAND.seriesPartTemplate || "Part {part}/{of}").replace("{part}", String(part)).replace("{of}", String(of));

const normalisedWords = (raw: unknown, id: string, warn: (m: string) => void): TimingWord[] => {
  if (raw === undefined || raw === null) return [];
  const bad = (why: string) => {
    warn(`${id}: timing words unusable (${why}) -> proportional caption timing`);
    return [];
  };
  if (!Array.isArray(raw)) return bad("not a list");
  const out: TimingWord[] = [];
  let prev = -Infinity;
  for (const item of raw) {
    const t = (item as TimingWord | undefined)?.t;
    const w = (item as TimingWord | undefined)?.w;
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0) return bad("bad t");
    if (typeof w !== "string" || !w.trim()) return bad("bad w");
    if (t < prev) return bad("onsets out of order");
    prev = t;
    out.push({ t, w: w.trim() });
  }
  return out;
};

const visibleCharactersFor = (layout: string, speaker: string): Record<string, boolean> => {
  const out: Record<string, boolean> = {};
  if (layout === "duo") {
    for (const id of CHARACTER_IDS) out[id] = true;
    return out;
  }
  if (layout === "prop-focus") {
    for (const id of CHARACTER_IDS) out[id] = speaker === "none" ? true : speaker === id;
    return out;
  }
  if (layout === "solo") {
    const target = speaker !== "none" && CHARACTERS[speaker] ? speaker : CHARACTER_IDS[0];
    for (const id of CHARACTER_IDS) out[id] = id === target;
    return out;
  }
  if (CHARACTERS[layout]) {
    for (const id of CHARACTER_IDS) out[id] = id === layout;
    return out;
  }
  for (const id of CHARACTER_IDS) out[id] = true;
  return out;
};

export const calculateReelMetadata: CalculateMetadataFunction<ReelProps> = async ({
  props,
  abortSignal,
}) => {
  const id = props.reelId;
  const base = `reels/${id}`;
  const script = await fetchJson<ReelScript>(`${base}/script.json`, abortSignal);
  if (!script) {
    throw new Error(
      `No script at public/${base}/script.json — run \`npm run prepare-reel -- ${id}\` first.`,
    );
  }
  const timing = await fetchJson<TimingJson>(`${base}/timing.json`, abortSignal);
  const warnings: string[] = [];
  const warn = (m: string) => {
    warnings.push(m);
    console.warn(`[reel ${id}] ${m}`);
  };

  const format = pick(FORMATS, script.meta?.format, "comic", warn, "meta.format");
  const rawSeries = script.meta?.series;
  let series: { title: string; part: number; of: number } | null = null;
  if (format === "serial-narrated" && rawSeries && typeof rawSeries === "object") {
    const part = Number(rawSeries.part);
    const of = Number(rawSeries.of);
    const title = seriesTitleText(rawSeries).trim();
    if (title && Number.isFinite(part) && part >= 1 && Number.isFinite(of) && of >= 1) {
      series = { title, part, of };
    } else warn("meta.series is incomplete (need title, part and of); drawing no series badge");
  }
  let memoryGrade: MemoryGrade = "none";
  if (script.meta?.memory_grade !== undefined && script.meta.memory_grade !== null && script.meta.memory_grade !== "") {
    if ((MEMORY_GRADES as readonly string[]).includes(script.meta.memory_grade)) memoryGrade = script.meta.memory_grade as MemoryGrade;
    else warn(`unknown meta.memory_grade "${String(script.meta.memory_grade)}" -> none`);
  }

  let narrationMix: { src: string } | null = null;
  if (format === "serial-narrated") {
    const mixPath = `${base}/narration-mix.wav`;
    if (await exists(mixPath, abortSignal)) narrationMix = { src: mixPath };
    else warn("no narration-mix.wav: playing dialogue.wav + sound bed");
  }

  let dialogueSrc: string | null = null;
  if (timing?.version === 2 && timing.audio) {
    const p = `${base}/${timing.audio}`;
    if (await exists(p, abortSignal)) dialogueSrc = p;
    else warn(`timing.json v2 names ${timing.audio} but it is missing: falling back to v1 (per-scene wavs)`);
  }
  const v2 = dialogueSrc !== null;
  const totalSec = v2 ? (timing?.totalSec ?? (await getAudioDurationInSeconds(staticFile(dialogueSrc!)))) : undefined;

  const visuals = script.scenes.map((s) => normaliseVisual(s, warn));
  const wavs: (string | null)[] = [];
  const wordRaw: TimingWord[][] = [];
  const tin: TimelineIn[] = [];
  let prevEnd = 0;
  for (let i = 0; i < script.scenes.length; i++) {
    const s = script.scenes[i];
    const t = timing?.scenes?.[s.id];
    wordRaw.push(normalisedWords(t?.words, s.id, warn));
    let speechSec: number;
    let wav: string | null = null;
    if (!v2) {
      const wavPath = `${base}/${s.id}.wav`;
      if (await exists(wavPath, abortSignal)) wav = wavPath;
    }
    if (typeof t?.durationSec === "number" && t.durationSec > 0) speechSec = t.durationSec;
    else if (wav) speechSec = await getAudioDurationInSeconds(staticFile(wav));
    else speechSec = estimateSpeechSec(sceneSpokenText(s), s.delivery?.pace, LANGUAGE.charsPerSec);
    if (!v2 && !wav && s.speaker !== "none") warn(`${s.id}: no wav, using estimated ${speechSec.toFixed(2)}s and pseudo lip-flap`);
    const pauseMs = pauseMsFor(s);
    let startSec: number | undefined;
    if (v2) {
      if (typeof t?.startSec === "number") startSec = t.startSec;
      else {
        startSec = prevEnd;
        warn(`${s.id}: no startSec in timing.json v2, placed at ${startSec.toFixed(2)}s`);
      }
      prevEnd = startSec + speechSec + pauseMs / 1000;
    }
    wavs.push(wav);
    tin.push({ id: s.id, speechSec, pauseMs, startSec });
  }
  const tl = layoutTimeline(tin, v2 ? "v2" : "v1", {
    fps: FPS,
    transitionFrames: TRANSITION_FRAMES,
    endCardFrames: END_CARD_FRAMES,
    firstLeadFrames: FIRST_LEAD_FRAMES,
    totalSec,
  });
  tl.warnings.forEach(warn);

  const beats: (Beat | null)[] = script.scenes.map((s) => pickOptional(BEATS, s.beat, warn, `${s.id}.beat`));
  const framingIndex = beats.indexOf("framing");
  const badgeFrom = framingIndex >= 0 ? framingIndex : 0;
  const seriesBadge =
    format === "serial-narrated" && series && series.of > 1
      ? { text: series.title, sub: formatSeriesPart(series.part, series.of), fromFrame: tl.scenes[badgeFrom].startFrame }
      : null;

  const seenChars: Record<string, boolean> = {};
  const scenes: ResolvedScene[] = script.scenes.map((s, i) => {
    const v = visuals[i];
    const L = tl.scenes[i];
    const mode = resolveMode(s.mode, v.speaker, format, warn, s.id);
    let badge: ResolvedScene["badge"] = null;
    if (format !== "serial-narrated") {
      if (i === 0 && SERIES_TAG) badge = { text: SERIES_TAG, sub: null, fromFrame: 0 };
    } else if (seriesBadge && i >= badgeFrom) {
      badge = seriesBadge;
    }
    const visible = visibleCharactersFor(v.layout, v.speaker);
    const introChars: Record<string, boolean> = {};
    for (const cid of CHARACTER_IDS) {
      introChars[cid] = Boolean(visible[cid] && !seenChars[cid]);
      if (visible[cid]) seenChars[cid] = true;
    }

    const rawCaption = sceneCaptionText(s);
    const rawSpoken = sceneSpokenText(s);
    if (rawCaption && /\[[^\]]*\]/.test(rawCaption)) warn(`${s.id}: caption must not contain [tags]; stripped`);
    const startSecRaw = timing?.scenes?.[s.id]?.startSec;
    const speechAbs = L.startFrame + L.leadFrames;
    const words: SceneWord[] = wordRaw[i].map((w) => ({
      frame: speechAbs + (w.t - (typeof startSecRaw === "number" ? startSecRaw : 0)) * FPS,
      w: w.w,
    }));

    let sceneLabel = clean(visualLabelText(s.visual)) || null;
    if (badge?.sub && sceneLabel && labelKey(sceneLabel) === labelKey(badge.sub)) {
      warn(`${s.id}: label "${sceneLabel}" repeats the series badge sub-line "${badge.sub}" -> label dropped`);
      sceneLabel = null;
    }
    if (format === "serial-narrated" && sceneLabel && containsPhrase(phraseWords(rawCaption || rawSpoken), phraseWords(sceneLabel))) {
      warn(`${s.id}: label "${sceneLabel}" repeats the caption text -> label dropped`);
      sceneLabel = null;
    }

    const prevPoses: Record<string, string | null> = {};
    for (const cid of CHARACTER_IDS) prevPoses[cid] = null;

    // Explainer cut-in (lib/explainer.ts): normalised here so a bad block warns
    // and drops instead of breaking the render; check-explainer fails the reel
    // at S6g/S7p with the same errors, so a dropped block never ships silently.
    let explainer: ResolvedExplainer | null = null;
    const rawExplainer = (s.visual as { explainer?: unknown } | undefined)?.explainer;
    if (rawExplainer !== undefined && rawExplainer !== null) {
      const { spec, errors } = normaliseExplainer(rawExplainer, {
        sceneId: s.id,
        spoken: rawSpoken,
        sceneProps: v.props,
        knownProps: PROPS,
      });
      errors.forEach((e) => warn(e));
      if (spec) {
        const durationSec = L.durationInFrames / FPS;
        const timing = explainerTiming(spec, {
          durationSec,
          leadSec: L.leadFrames / FPS,
          speechSec: L.speechFrames / FPS,
          spoken: rawSpoken,
        });
        explainer = {
          ...spec,
          durationSec,
          ...timing,
          soundClips: [],
          accent: BG_ACCENT[v.background] ?? "#4a90a4",
        };
      }
    }

    return {
      id: s.id,
      index: i,
      speaker: v.speaker,
      caption: clean(rawCaption) || clean(rawSpoken),
      spoken: clean(rawSpoken),
      words,
      emotion: s.delivery?.emotion ?? "warm",
      background: v.background,
      layout: v.layout,
      poses: v.poses,
      prop: v.prop,
      props: v.props,
      burst: clean(visualBurstText(s.visual)) || null,
      label: sceneLabel,
      explainer,
      camera: v.camera,
      audio: wavs[i],
      soundOverride: s.audio ?? null,
      ...L,
      introChars,
      mode,
      beat: beats[i],
      memory: mode === "narration" ? memoryGrade : "none",
      badge,
      continuousFromPrev: false,
      prevPoses,
      prevMemory: "none",
      runStartFrame: L.startFrame,
      runDurationInFrames: L.durationInFrames,
      focusSpeaker: v.speaker,
    };
  });

  scenes.forEach((sc, i) => {
    const prev = scenes[i - 1];
    if (!prev) return;
    const prevCast = visibleCharactersFor(prev.layout, prev.speaker);
    const cast = visibleCharactersFor(sc.layout, sc.speaker);
    for (const cid of CHARACTER_IDS) {
      sc.prevPoses[cid] = prevCast[cid] ? (prev.poses[cid] ?? "idle") : null;
    }
    sc.prevMemory = prev.memory;
    const recropPlate = sc.layout === "prop-focus" && (sc.mode === "narration" || prev.mode === "narration");
    const sameCast = CHARACTER_IDS.every((cid) => Boolean(cast[cid]) === Boolean(prevCast[cid]));
    sc.continuousFromPrev =
      !recropPlate && sc.background === prev.background && sc.layout === prev.layout && sameCast;
  });

  let runStart = 0;
  for (let i = 0; i <= scenes.length; i++) {
    if (i === scenes.length || (i > runStart && !scenes[i].continuousFromPrev)) {
      const run = scenes.slice(runStart, i);
      const head = run[0];
      const runDuration = run[run.length - 1].startFrame + run[run.length - 1].durationInFrames - head.startFrame;
      const focusSpeaker = run.find((sc) => sc.speaker !== "none")?.speaker ?? head.speaker;
      for (const sc of run) {
        sc.runStartFrame = head.startFrame;
        sc.runDurationInFrames = Math.max(1, runDuration);
        sc.focusSpeaker = focusSpeaker;
      }
      runStart = i;
    }
  }

  const spans: SpeechSpan[] = scenes
    .filter((s) => s.speaker !== "none")
    .map((s) => ({ speaker: s.speaker, from: s.startFrame + s.leadFrames, to: s.startFrame + s.leadFrames + s.speechFrames }));

  const soundDir = props.soundManifestDir || "audio";
  const lib = await loadSoundLibrary(soundDir, props.soundManifests?.length ? props.soundManifests : DEFAULT_MANIFESTS, warn, abortSignal);
  const bedCue = bedCueFor(script);
  const legacyFile = SOUND_DESIGN.music.legacy_bed_file;
  const legacyBed = bedCue !== "none" && !lib[bedCue] && legacyFile && (await exists(legacyFile, abortSignal)) ? legacyFile : null;
  const sound = planSound({
    reelId: id,
    scenes,
    script,
    endCardStart: tl.endCardStart,
    endCardFrames: END_CARD_FRAMES,
    total: tl.totalFrames,
    fps: FPS,
    transitionFrames: TRANSITION_FRAMES,
    lib,
    legacyBed,
    warn,
  });

  const resolvedTitle = String(script.meta?.title ?? script.meta?.title_en ?? script.meta?.title_ta ?? "");
  const resolvedCta = scriptCtaText(script) || BRAND.ctaDefault;

  // Explainer effects: resolve each cut-in's sound cues against the pack library
  // now that it is loaded. Clips play from the cut-in itself at a low gain, so
  // they sit under the voice whether or not a narration mix replaces the sound
  // layer. A cue the pack does not carry is skipped with one warning.
  const explainerMissing = new Set<string>();
  for (const sc of scenes) {
    const expl = sc.explainer;
    if (!expl) continue;
    const clips: ExplainerSoundClip[] = [];
    const push = (cue: string | undefined, atSec: number) => {
      if (!cue) return;
      const file = lib[cue]?.files[0];
      if (!file) {
        if (!explainerMissing.has(cue)) warn(`explainer: sound cue "${cue}" not in the pack library, skipped`);
        explainerMissing.add(cue);
        return;
      }
      if (clips.some((c) => c.cue === cue && Math.abs(c.atSec - atSec) < 0.1)) return;
      clips.push({ cue, src: file.src, atSec, gainDb: -12 + file.gainDb });
    };
    push(expl.sound[0], expl.openAtSec);
    push(expl.sound[1] ?? "pop", expl.cardAtSec);
    expl.beatsSec.forEach((atSec, i) => push(expl.sound[(i + 2) % expl.sound.length] ?? "tick", atSec));
    expl.soundClips = clips;
  }

  return {
    durationInFrames: Math.max(1, tl.totalFrames),
    defaultOutName: id,
    props: {
      ...props,
      resolved: {
        scenes,
        format,
        seriesBadge,
        title: resolvedTitle,
        cta: resolvedCta,
        hashtags: script.post?.hashtags ?? [],
        dialogue: dialogueSrc ? { src: dialogueSrc, spans } : null,
        narrationMix,
        sound,
        endCardStart: tl.endCardStart,
        endCardFrames: END_CARD_FRAMES,
        transitionFrames: TRANSITION_FRAMES,
        warnings,
      },
    },
  };
};
