/** One script scene: background, layout, pack characters, props, camera, lettering, captions, audio. */
import React, { useMemo } from "react";
import { Audio } from "@remotion/media";
import { useAudioData } from "@remotion/media-utils";
import { AbsoluteFill, Easing, interpolate, Sequence, spring, staticFile, useCurrentFrame, useVideoConfig } from "remotion";
import { pseudoAmplitude } from "../characters/rig";
import type { PropId, ResolvedScene } from "../lib/schema";
import { BG_ACCENT, C, CAPTION, CHARACTER_IDS, CHARACTERS, HEIGHT, PROP_INFO, SAFE, slotCharacters } from "../lib/theme";
import { clamp, lerp, rnd, useSvgId, wobble } from "../lib/util";
import { useDialogueAmp } from "../sound/dialogue";
import { BACKGROUND_COMPONENTS, CHARACTER_COMPONENTS, PropView } from "../theme/registry";
import {
  boxesOverlap,
  Burst,
  burstGeom,
  CaptionBubble,
  CaptionChunks,
  captionChunkGeom,
  chunkCaption,
  LabelCard,
  labelGeom,
  MemoryGradeOverlay,
  NameTag,
  nameTagSize,
  SeriesTag,
  type Box,
  type CaptionChunk,
} from "./comic";
import { CHUNK_BAND, labelGeomLegacy } from "../lib/overlays";
import { TRANSITION_FRAMES } from "../lib/resolve";

type CharPlace = { x: number; feetY: number; scale: number; lookAt: number };
type Placement = {
  chars: Record<string, CharPlace | null>;
  inset: { cx: number; cy: number; r: number } | null;
  groundProp: { x: number; y: number; w: number; h: number } | null;
  burst: { x: number; y: number };
  discs?: { id: PropId; cx: number; cy: number; r: number }[];
  extraGround?: { id: PropId; x: number; y: number; w: number; h: number } | null;
};

const CAPTION_TOP = 1295;

const faceBox = (who: string, p: CharPlace): Box => {
  const h = CHARACTERS[who]?.head ?? { top: 1050, chin: 750, halfW: 155, shoulder: 700, shoulderHalf: 140 };
  return { x0: p.x - h.halfW * p.scale, x1: p.x + h.halfW * p.scale, y0: p.feetY - h.top * p.scale, y1: p.feetY - h.chin * p.scale };
};

const mouthPosOf = (who: string, p: CharPlace | null) => {
  if (!p) return null;
  const mouthOffset = CHARACTERS[who]?.mouthOffsetY ?? 820;
  return { x: p.x, y: p.feetY - mouthOffset * p.scale };
};

const emptyChars = (): Record<string, CharPlace | null> => {
  const out: Record<string, CharPlace | null> = {};
  for (const cid of CHARACTER_IDS) out[cid] = null;
  return out;
};

const placeSceneBase = (s: ResolvedScene, labelBottom = 0): Placement => {
  const hasProp = s.prop !== null;
  const propMeta = hasProp ? PROP_INFO[s.prop!] : undefined;
  const ground = Boolean(propMeta?.ground);
  const wide = Boolean(propMeta?.wideInsetScale);
  const zMax = { "push-in": 1.16, "pan-left": 1.1, "pan-right": 1.1, shake: 1.05, static: 1.025 }[s.camera] ?? 1.1;
  const wideDisc = (cy: number, r: number, rLabelled: number) =>
    labelBottom ? { cx: 540, r: rLabelled, cy: Math.max(cy, labelBottom + 0.8 * rLabelled + 26 + (zMax - 1) * (1130 - labelBottom)) } : { cx: 540, cy, r };

  const { left: leftId, right: rightId } = slotCharacters();
  const chars = emptyChars();

  if (s.layout === "duo") {
    if (leftId) chars[leftId] = { x: 290, feetY: 1990, scale: 1.0 * (CHARACTERS[leftId]?.scale ?? 1), lookAt: 1 };
    if (rightId) chars[rightId] = { x: 800, feetY: 1990, scale: 1.0 * (CHARACTERS[rightId]?.scale ?? 1), lookAt: -1 };
    return {
      chars,
      inset: hasProp ? (wide ? wideDisc(530, 250, 210) : { cx: 540, cy: 510, r: 185 }) : null,
      groundProp: null,
      burst: hasProp ? { x: 820, y: 430 } : { x: 560, y: 480 },
    };
  }

  if (s.layout === "prop-focus") {
    const both = s.speaker === "none";
    if (leftId && (s.speaker === leftId || both)) {
      chars[leftId] = { x: both ? 210 : 250, feetY: 2060, scale: 0.95 * (CHARACTERS[leftId]?.scale ?? 1), lookAt: 0.6 };
    }
    if (rightId && (s.speaker === rightId || both)) {
      chars[rightId] = { x: both ? 860 : 800, feetY: 2010, scale: 0.95 * (CHARACTERS[rightId]?.scale ?? 1), lookAt: -0.6 };
    }
    const speakerSlot = CHARACTERS[s.speaker]?.slot ?? "left";
    return {
      chars,
      inset: hasProp ? (wide ? wideDisc(640, 372, 330) : { cx: 540, cy: 650, r: 330 }) : null,
      groundProp: null,
      burst: { x: speakerSlot === "right" ? 300 : 780, y: 380 },
    };
  }

  const soloId = CHARACTERS[s.layout]
    ? s.layout
    : s.speaker !== "none" && CHARACTERS[s.speaker]
      ? s.speaker
      : (leftId ?? CHARACTER_IDS[0]);
  const soloSlot = soloId ? (CHARACTERS[soloId]?.slot ?? "left") : "left";
  const soloScale = 1.3 * (soloId ? (CHARACTERS[soloId]?.scale ?? 1) : 1);
  const soloMouth = soloId ? (CHARACTERS[soloId]?.mouthOffsetY ?? 850) : 850;
  const soloFeetY = Math.round(clamp(1150 + soloMouth * soloScale, 1960, 2290));

  if (soloSlot === "right") {
    if (soloId) chars[soloId] = { x: wide ? 770 : hasProp ? 680 : 540, feetY: soloFeetY, scale: soloScale, lookAt: hasProp ? -0.5 : -0.1 };
    return {
      chars,
      inset: hasProp && !ground ? { cx: 270, cy: 620, r: 200 } : null,
      groundProp: hasProp && ground ? { x: wide ? 230 : 260, y: wide ? 1290 : 1560, w: wide ? 560 : 420, h: 560 } : null,
      burst: hasProp ? { x: 760, y: 420 } : { x: 320, y: 400 },
    };
  }

  if (soloId) chars[soloId] = { x: hasProp ? 380 : 520, feetY: soloFeetY, scale: soloScale, lookAt: hasProp ? 0.5 : 0.1 };
  return {
    chars,
    inset: hasProp && !ground ? { cx: 790, cy: 620, r: 200 } : null,
    groundProp: hasProp && ground ? { x: wide ? 830 : 800, y: wide ? 1290 : 1560, w: wide ? 560 : 380, h: 560 } : null,
    burst: hasProp ? { x: 330, y: 420 } : { x: 760, y: 400 },
  };
};

export const placeScene = (s: ResolvedScene, labelBottom = 0): Placement => {
  const pl = placeSceneBase(s, labelBottom);
  const list = s.props?.length ? s.props : s.prop ? [s.prop] : [];
  if (list.length < 2) return pl;
  if (s.layout === "duo") {
    pl.inset = null;
    const r2 = 170;
    const r3 = 145;
    const cy = labelBottom ? Math.max(510, labelBottom + (list.length === 2 ? r2 : r3) + 28) : 510;
    pl.discs =
      list.length === 2
        ? [
            { id: list[0], cx: 320, cy, r: r2 },
            { id: list[1], cx: 760, cy, r: r2 },
          ]
        : [
            { id: list[0], cx: 235, cy, r: r3 },
            { id: list[1], cx: 540, cy: cy + 10, r: r3 + 15 },
            { id: list[2], cx: 845, cy, r: r3 },
          ];
    pl.burst = labelBottom ? { x: 300, y: cy + (list.length === 2 ? r2 : r3) + 125 } : { x: 540, y: 300 };
  } else if (s.layout === "prop-focus") {
    pl.inset = null;
    pl.discs =
      list.length === 2
        ? [
            { id: list[0], cx: 290, cy: 640, r: 215 },
            { id: list[1], cx: 790, cy: 640, r: 215 },
          ]
        : [
            { id: list[0], cx: 235, cy: 640, r: 185 },
            { id: list[1], cx: 540, cy: 650, r: 200 },
            { id: list[2], cx: 845, cy: 640, r: 185 },
          ];
    const speakerSlot = CHARACTERS[s.speaker]?.slot ?? "left";
    pl.burst = { x: speakerSlot === "right" ? 300 : 780, y: 340 };
  } else {
    const extras = list.slice(1);
    const activeCid = Object.keys(pl.chars).find((k) => pl.chars[k] !== null);
    const activeSlot = activeCid ? (CHARACTERS[activeCid]?.slot ?? "left") : "left";
    const cx = activeSlot === "left" ? 225 : 855;
    pl.discs =
      extras.length === 1
        ? [{ id: extras[0], cx, cy: 560, r: 140 }]
        : [
            { id: extras[0], cx, cy: 430, r: 135 },
            { id: extras[1], cx, cy: 660, r: 115 },
          ];
    pl.burst = { x: activeSlot === "left" ? 600 : 480, y: 330 };
  }
  return pl;
};

const useEnvelope = (src: string, fps: number) => {
  const audio = useAudioData(staticFile(src));
  return useMemo(() => {
    if (!audio) return null;
    const ch = audio.channelWaveforms[0];
    const sr = audio.sampleRate;
    const n = Math.ceil(audio.durationInSeconds * fps);
    const win = Math.floor(sr * 0.045);
    const env: number[] = [];
    for (let f = 0; f < n; f++) {
      const c = Math.floor((f / fps) * sr);
      let sum = 0;
      let cnt = 0;
      for (let i = Math.max(0, c - win); i < Math.min(ch.length, c + win); i += 4) {
        sum += ch[i] * ch[i];
        cnt++;
      }
      env.push(Math.sqrt(sum / Math.max(1, cnt)));
    }
    const sorted = [...env].sort((a, b) => a - b);
    const ref = sorted[Math.floor(sorted.length * 0.95)] || 1;
    return env.map((v) => clamp(v / ref));
  }, [audio, fps]);
};

type AmpFn = (sceneFrame: number) => number;

const WithAudioAmp: React.FC<{ src: string; lead: number; children: (amp: AmpFn) => React.ReactNode }> = ({ src, lead, children }) => {
  const { fps } = useVideoConfig();
  const env = useEnvelope(src, fps);
  const amp: AmpFn = (f) => (env ? env[f - lead] ?? 0 : 0);
  return <>{children(amp)}</>;
};

const NARRATION_RECROPS = [
  { z: 1.0, x: 0, y: 0 },
  { z: 1.1, x: -55, y: -18 },
  { z: 1.2, x: 55, y: 26 },
  { z: 1.06, x: 40, y: -26 },
] as const;

const cameraAt = (s: ResolvedScene, frame: number, fps: number, focus: { x: number; y: number }, durOverride?: number) => {
  const p = clamp(frame / Math.max(1, durOverride ?? s.durationInFrames));
  const ease = (s.mode === "narration" ? Easing.bezier(0.33, 0, 0.67, 1) : Easing.bezier(0.4, 0, 0.2, 1))(p);
  switch (s.camera) {
    case "push-in":
      return { z: interpolate(ease, [0, 1], [1.0, 1.16]), x: 0, y: 0, rot: 0, focus };
    case "pan-left":
      return { z: 1.1, x: interpolate(ease, [0, 1], [70, -70]), y: 0, rot: 0, focus };
    case "pan-right":
      return { z: 1.1, x: interpolate(ease, [0, 1], [-70, 70]), y: 0, rot: 0, focus };
    case "shake": {
      const k = Math.max(0, 1 - (frame - s.leadFrames) / 14) * 22 + 2.5;
      const on = frame >= s.leadFrames - 2;
      return {
        z: 1.05,
        x: on ? wobble(frame * 1.7, 1) * k : 0,
        y: on ? wobble(frame * 1.9, 4) * k : 0,
        rot: on ? wobble(frame * 1.3, 7) * k * 0.05 : 0,
        focus,
      };
    }
    case "static":
    default:
      return { z: 1.0 + 0.025 * ease, x: 0, y: 0, rot: 0, focus };
  }
  void fps;
};

const captionStyleFor = (serial: boolean) => (serial ? CAPTION.style : CAPTION.comicStyle);
const speakerAccent = (speaker: ResolvedScene["speaker"]) => (speaker === "none" ? null : (CAPTION.accent[speaker] ?? null));
const worldScreenX = (p: { x: number }, focus: { x: number }, camZ: number, pan: number) => focus.x + camZ * (p.x - focus.x - pan);

const captionTopFor = (chunks: CaptionChunk[], serial: boolean, accent: string | null, speakerX: number | null) => {
  const win = chunks.filter((c) => c.start < 92 && c.end > 8);
  if (captionStyleFor(serial) === "chunks") {
    const tops = win.map((c) => captionChunkGeom(c, speakerX, { accent: accent !== null }).top);
    return Math.round(Math.min(CHUNK_BAND.top * HEIGHT, ...(tops.length ? tops : [CHUNK_BAND.top * HEIGHT]))) - 8;
  }
  return win.some((c) => c.lines.length > 1) || win.length === 0 ? CAPTION_TOP : CAPTION_TOP + 85;
};

type Voice = { speaking: (who: string, f: number) => boolean; amp: (who: string, f: number) => number };

const effPose = (sc: ResolvedScene, who: string) => {
  const authored = sc.poses[who] ?? "idle";
  return sc.speaker !== "none" && sc.speaker !== who && authored === "surprised" ? "idle" : authored;
};

const sceneVoice = (s: ResolvedScene, amp: AmpFn): Voice => {
  const speaking = (who: string, f: number) => s.speaker === who && f >= s.leadFrames && f < s.leadFrames + s.speechFrames;
  return { speaking, amp: (who, f) => (speaking(who, f) ? amp(f) : 0) };
};

export const Scene: React.FC<{ scene: ResolvedScene; isFirst: boolean; seed: string; serial?: boolean }> = ({ scene, isFirst, seed, serial = false }) => {
  const dialogue = useDialogueAmp();
  if (dialogue) {
    const voice: Voice = {
      speaking: (who, f) => dialogue.speaking(who, scene.startFrame + f),
      amp: (who, f) => dialogue.amp(who, scene.startFrame + f),
    };
    return <SceneBody scene={scene} voice={voice} isFirst={isFirst} seed={seed} serial={serial} />;
  }
  if (scene.audio) {
    return (
      <>
        <Sequence from={scene.leadFrames} layout="none" name={`voice ${scene.id}`}>
          <Audio src={staticFile(scene.audio)} />
        </Sequence>
        <WithAudioAmp src={scene.audio} lead={scene.leadFrames}>
          {(amp) => <SceneBody scene={scene} voice={sceneVoice(scene, amp)} isFirst={isFirst} seed={seed} serial={serial} />}
        </WithAudioAmp>
      </>
    );
  }
  const amp: AmpFn = (f) => (scene.speaker === "none" ? 0 : pseudoAmplitude(f - scene.leadFrames, `${seed}-${scene.id}`, scene.speechFrames));
  return <SceneBody scene={scene} voice={sceneVoice(scene, amp)} isFirst={isFirst} seed={seed} serial={serial} />;
};

const placeNameTags = (s: ResolvedScene, pl: Placement, obstacles: Box[], captionTop: number, serial: boolean) => {
  const tags: { who: string; name: string; sub: string; color: string; x: number; y: number }[] = [];
  const placeTag = (who: string, place: CharPlace, name: string, sub: string, color: string) => {
    const g = CHARACTERS[who]?.head ?? { top: 1050, chin: 750, halfW: 155, shoulder: 700, shoulderHalf: 140 };
    const { w, h } = nameTagSize(name);
    const sc = place.scale;
    const shoulderY = place.feetY - g.shoulder * sc;
    const own = faceBox(who, place);
    const ownCore = { x0: own.x0 + 40, x1: own.x1 - 40, y0: own.y0, y1: own.y1 };
    const others = CHARACTER_IDS.filter((o) => o !== who).flatMap((o) => {
      const p = pl.chars[o];
      if (!p) return [];
      const og = CHARACTERS[o]?.head ?? g;
      const body: Box = { x0: p.x - og.shoulderHalf * p.scale, x1: p.x + og.shoulderHalf * p.scale, y0: p.feetY - og.shoulder * p.scale, y1: captionTop };
      return serial ? [faceBox(o, p), body] : [faceBox(o, p)];
    });
    const anchors = [-1, 1].map((d) => ({ x: place.x + d * g.shoulderHalf * sc, y: shoulderY - 40 }));
    const yMax = captionTop - h - 6;
    const ys = [shoulderY - h - 10, shoulderY - h / 2, yMax].map((y) => Math.min(y, yMax));
    let best: { x: number; y: number; d: number } | null = null;
    for (const y of ys) {
      for (let x = SAFE.left + w / 2; x <= SAFE.right - w / 2; x += 10) {
        const b = { x0: x - w / 2, x1: x + w / 2, y0: y, y1: y + h };
        if ([...obstacles, ...others].some((o) => boxesOverlap(b, o, 6)) || boxesOverlap(b, ownCore)) continue;
        const d = Math.min(...anchors.map((a) => Math.hypot(clamp(a.x, b.x0, b.x1) - a.x, clamp(a.y, b.y0, b.y1) - a.y) + 0.15 * Math.hypot(x - a.x, y + h / 2 - a.y)));
        if (!best || d < best.d) best = { x, y, d };
      }
    }
    const pick = best ?? { x: clamp(anchors[0].x, SAFE.left + w / 2, SAFE.right - w / 2), y: yMax };
    tags.push({ who, name, sub, color, x: pick.x, y: pick.y });
    obstacles.push({ x0: pick.x - w / 2, x1: pick.x + w / 2, y0: pick.y, y1: pick.y + h });
  };
  for (const cid of CHARACTER_IDS) {
    const place = pl.chars[cid];
    const def = CHARACTERS[cid];
    if (s.introChars[cid] && place && def?.name) {
      placeTag(cid, place, def.name, def.sub ?? "", def.accentColor ?? C.primary);
    }
  }
  return tags;
};

const PropDisc: React.FC<{ id: PropId; cx: number; cy: number; r: number; frame: number; pop: number; accent: string; clipId: string }> = ({
  id,
  cx,
  cy,
  r,
  frame,
  pop,
  accent,
  clipId,
}) => {
  const wide = Boolean(PROP_INFO[id]?.wideInsetScale);
  return (
    <div style={{ position: "absolute", left: cx - r, top: cy - r, width: r * 2, height: r * 2, scale: String(pop) }}>
      <svg width={r * 2} height={r * 2} viewBox={`${-r} ${-r} ${r * 2} ${r * 2}`} style={{ overflow: "visible" }}>
        <defs>
          <clipPath id={clipId}>
            <circle r={r} />
          </clipPath>
        </defs>
        <circle r={r} cx={12} cy={14} fill={C.ink} />
        <g clipPath={`url(#${clipId})`}>
          <circle r={r} fill={C.paper} />
          <g transform={`rotate(${frame * 0.4})`}>
            {Array.from({ length: 16 }, (_, i) => (
              <path key={i} d={`M 0 0 L -60 ${-r * 1.5} L 60 ${-r * 1.5} Z`} fill={accent} opacity={0.35} transform={`rotate(${i * 22.5})`} />
            ))}
          </g>
          <g transform={`translate(0 ${r * 0.62})`}>
            <PropView id={id} frame={frame} fitW={r * (wide ? 1.9 : 1.62)} fitH={r * (wide ? 1.42 : 1.3)} />
          </g>
        </g>
        <circle r={r} fill="none" stroke={C.ink} strokeWidth={9} />
      </svg>
    </div>
  );
};

const SceneBody: React.FC<{ scene: ResolvedScene; voice: Voice; isFirst: boolean; seed: string; serial: boolean }> = ({ scene: s, voice, isFirst, seed, serial }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const clipId = useSvgId("inset");
  const labelTop = s.badge?.sub ? SAFE.top + 152 : isFirst ? SAFE.top + 80 : s.badge ? SAFE.top + 74 : SAFE.top + 30;
  const label = s.label ? (serial ? labelGeom(s.label, labelTop) : labelGeomLegacy(s.label, labelTop)) : null;
  const pl = placeScene(s, label ? label.box.y1 : 0);
  const Bg = BACKGROUND_COMPONENTS[s.background] ?? Object.values(BACKGROUND_COMPONENTS)[0];
  const accent = BG_ACCENT[s.background] ?? C.accent;

  const speakerPlace = s.speaker !== "none" ? (pl.chars[s.speaker] ?? null) : null;
  const mouth = mouthPosOf(s.speaker, speakerPlace);
  const focusPlace = s.focusSpeaker !== "none" ? (pl.chars[s.focusSpeaker] ?? null) : null;
  const focus = mouthPosOf(s.focusSpeaker, focusPlace) ?? mouth ?? { x: 540, y: 900 };
  const camFrame = s.camera === "shake" ? frame : frame + (s.startFrame - s.runStartFrame);
  const cam = cameraAt(s, camFrame, fps, focus, s.runDurationInFrames);
  const recrop = serial && s.mode === "narration" && s.layout === "prop-focus" ? NARRATION_RECROPS[s.index % NARRATION_RECROPS.length] : null;
  const camZ = Math.min(1.34, cam.z * (recrop?.z ?? 1));
  const pan = cam.x + (recrop?.x ?? 0);
  const panY = cam.y + (recrop?.y ?? 0);

  const speakerX = mouth ? worldScreenX(mouth, focus, camZ, pan) : null;

  const chunks = useMemo(() => {
    const opts = serial
      ? {
          words: s.words.map((w) => ({ frame: w.frame - s.startFrame, w: w.w })),
          spoken: s.spoken,
          warn: (m: string) => console.warn(`[reel] ${s.id}: ${m}`),
        }
      : undefined;
    return chunkCaption(s.caption, s.leadFrames, s.captionFrames, s.durationInFrames + 2, serial, opts, captionStyleFor(serial));
  }, [s.caption, s.leadFrames, s.captionFrames, s.durationInFrames, s.startFrame, s.words, s.spoken, s.id, serial]);

  const charProps = (who: string, place: CharPlace) => {
    const speaking = voice.speaking(who, frame);
    const absFrame = s.startFrame + frame;
    const prevPose = s.prevPoses[who] ?? null;
    const curPose = effPose(s, who);
    const settled = prevPose !== null && prevPose === curPose;
    const otherSpeaking = !speaking && CHARACTER_IDS.some((other) => other !== who && voice.speaking(other, frame));
    return {
      frame: absFrame,
      fps,
      speaking,
      amplitude: speaking ? voice.amp(who, frame) : 0,
      otherSpeaking,
      seed: `${seed}-${who}`,
      lookAt: place.lookAt,
      enterAt: settled ? absFrame - 100 : s.startFrame + 2 + Math.floor(rnd(seed + s.id + who, 1) * 4),
      fromPose: prevPose ?? undefined,
      scale: place.scale,
    };
  };

  const charBox = (place: CharPlace, child: React.ReactNode) => (
    <div style={{ position: "absolute", left: place.x - 350 * place.scale, top: place.feetY - 1260 * place.scale }}>{child}</div>
  );

  const insetPop = s.continuousFromPrev ? 1 : spring({ frame: frame - 4, fps, config: { damping: 12, stiffness: 150 } });
  const wideProp = Boolean(s.prop && PROP_INFO[s.prop]?.wideInsetScale);

  const world = (
    <div
      style={{
        position: "absolute",
        inset: 0,
        transformOrigin: `${cam.focus.x}px ${cam.focus.y}px`,
        scale: String(camZ),
        translate: `${-pan}px ${panY}px`,
        rotate: `${cam.rot}deg`,
      }}
    >
      {Bg ? <Bg frame={s.startFrame + frame} pan={pan} /> : null}
      {pl.groundProp && s.prop ? (
        <svg width={1080} height={1920} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
          <g transform={`translate(${pl.groundProp.x} ${pl.groundProp.y})`}>
            <PropView id={s.prop} frame={s.startFrame + frame} fitW={pl.groundProp.w} fitH={pl.groundProp.h} />
          </g>
        </svg>
      ) : null}
      {pl.inset && s.prop ? (
        <div
          style={{
            position: "absolute",
            left: pl.inset.cx - pl.inset.r,
            top: pl.inset.cy - pl.inset.r,
            width: pl.inset.r * 2,
            height: pl.inset.r * 2,
            scale: String(insetPop),
          }}
        >
          <svg width={pl.inset.r * 2} height={pl.inset.r * 2} viewBox={`${-pl.inset.r} ${-pl.inset.r} ${pl.inset.r * 2} ${pl.inset.r * 2}`} style={{ overflow: "visible" }}>
            <defs>
              <clipPath id={clipId}>
                <circle r={pl.inset.r} />
              </clipPath>
            </defs>
            <circle r={pl.inset.r} cx={12} cy={14} fill={C.ink} />
            <g clipPath={`url(#${clipId})`}>
              <circle r={pl.inset.r} fill={C.paper} />
              <g transform={`rotate(${(s.startFrame + frame) * 0.4})`}>
                {Array.from({ length: 16 }, (_, i) => (
                  <path key={i} d={`M 0 0 L -60 ${-pl.inset!.r * 1.5} L 60 ${-pl.inset!.r * 1.5} Z`} fill={accent} opacity={0.35} transform={`rotate(${i * 22.5})`} />
                ))}
              </g>
              <g transform={`translate(0 ${pl.inset.r * 0.62})`}>
                <PropView id={s.prop} frame={s.startFrame + frame} fitW={pl.inset.r * (wideProp ? 1.9 : 1.62)} fitH={pl.inset.r * (wideProp ? 1.42 : 1.3)} />
              </g>
            </g>
            <circle r={pl.inset.r} fill="none" stroke={C.ink} strokeWidth={9} />
          </svg>
        </div>
      ) : null}
      {pl.extraGround ? (
        <svg width={1080} height={1920} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
          <g transform={`translate(${pl.extraGround.x} ${pl.extraGround.y})`}>
            <PropView id={pl.extraGround.id} frame={s.startFrame + frame} fitW={pl.extraGround.w} fitH={pl.extraGround.h} />
          </g>
        </svg>
      ) : null}
      {pl.discs?.map((d, i) => (
        <PropDisc key={d.id} id={d.id} cx={d.cx} cy={d.cy} r={d.r} frame={s.startFrame + frame} pop={insetPop} accent={accent} clipId={`${clipId}-d${i}`} />
      ))}
      {CHARACTER_IDS.map((cid) => {
        const place = pl.chars[cid];
        const Comp = CHARACTER_COMPONENTS[cid];
        if (!place || !Comp) return null;
        return <React.Fragment key={cid}>{charBox(place, <Comp pose={effPose(s, cid)} {...charProps(cid, place)} />)}</React.Fragment>;
      })}
    </div>
  );

  const burstMinTop = label ? label.box.y1 + 12 : (isFirst ? SAFE.top + 70 : SAFE.top) + 10;
  const burst = s.burst ? burstGeom(s.burst, pl.burst.x, pl.burst.y, burstMinTop) : null;
  const obstacles: Box[] = [];
  if (label) obstacles.push(label.box);
  if (burst) obstacles.push(burst.box);
  for (const d of [pl.inset, ...(pl.discs ?? [])]) if (d) obstacles.push({ x0: d.cx - d.r * 0.9, x1: d.cx + d.r * 0.9, y0: d.cy - d.r * 0.9, y1: d.cy + d.r * 0.9 });
  const tagCaptionTop = captionTopFor(chunks, serial, speakerAccent(s.speaker), speakerX);
  if (mouth) obstacles.push({ x0: mouth.x - 70, x1: mouth.x + 70, y0: mouth.y + 40, y1: tagCaptionTop + 20 });
  const tags = placeNameTags(s, pl, obstacles, tagCaptionTop, serial);

  const effGrade = s.memory !== "none" ? s.memory : s.continuousFromPrev ? s.prevMemory : "none";
  const gradeFade =
    s.memory !== "none"
      ? s.continuousFromPrev && s.prevMemory !== s.memory
        ? interpolate(frame, [0, TRANSITION_FRAMES], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })
        : 1
      : s.continuousFromPrev && s.prevMemory !== "none"
        ? interpolate(frame, [0, TRANSITION_FRAMES], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })
        : 0;

  return (
    <AbsoluteFill style={{ backgroundColor: C.paper }}>
      <div style={{ position: "absolute", left: 22, top: 22, right: 22, bottom: 22, overflow: "hidden", border: `9px solid ${C.ink}`, borderRadius: 6 }}>
        <div style={{ position: "absolute", left: -31, top: -31, width: 1080, height: 1920 }}>{world}</div>
        <MemoryGradeOverlay grade={effGrade} fade={gradeFade} />
      </div>
      {s.badge && !serial ? (
        <SeriesTag
          text={s.badge.text}
          sub={s.badge.sub}
          opacity={interpolate(s.startFrame + frame, [s.badge.fromFrame, s.badge.fromFrame + 6], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}
        />
      ) : null}
      {s.label && label ? <LabelCard text={s.label} geom={label} frame={frame} fps={fps} accent={accent} delay={s.leadFrames} legacy={!serial} /> : null}
      {s.burst ? <Burst text={s.burst} frame={frame} fps={fps} cx={pl.burst.x} cy={pl.burst.y} minTop={burstMinTop} delay={s.leadFrames + 3} seed={`${seed}${s.id}`} /> : null}
      {tags.map((t) => (
        <NameTag key={t.who} name={t.name} sub={t.sub} x={t.x} y={t.y} frame={frame} fps={fps} color={t.color} />
      ))}
      {captionStyleFor(serial) === "chunks" ? (
        <CaptionChunks
          chunks={chunks}
          frame={frame}
          fps={fps}
          speakerX={speakerX}
          accent={speakerAccent(s.speaker)}
          fadeInFrames={s.continuousFromPrev ? 4 : 0}
        />
      ) : (
        <CaptionBubble chunks={chunks} frame={frame} fps={fps} tailTo={mouth ? { x: mouth.x - pan, y: mouth.y + 40 } : null} firstPopFrom={s.continuousFromPrev ? 0.94 : 0.6} fadeInFrames={s.continuousFromPrev ? 4 : 0} />
      )}
    </AbsoluteFill>
  );
};

const chunksForScene = (sc: ResolvedScene, serial: boolean) => {
  const opts = serial
    ? {
        words: sc.words.map((wd) => ({ frame: wd.frame - sc.startFrame, w: wd.w })),
        spoken: sc.spoken,
        warn: (m: string) => console.warn(`[reel] ${sc.id}: ${m}`),
      }
    : undefined;
  return chunkCaption(sc.caption, sc.leadFrames, sc.captionFrames, sc.durationInFrames + 2, serial, opts, captionStyleFor(serial));
};

export const PersistentRun: React.FC<{ scenes: ResolvedScene[]; seed: string; serial: boolean }> = ({ scenes: run, seed, serial }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const clipId = useSvgId("inset");
  const dialogue = useDialogueAmp();
  const runStart = run[0].startFrame;
  const runDur = run[run.length - 1].startFrame + run[run.length - 1].durationInFrames - runStart;
  const abs = runStart + frame;
  let curIdx = 0;
  for (let i = 0; i < run.length; i++) if (run[i].startFrame <= abs) curIdx = i;
  const cur = run[curIdx];
  const prev = curIdx > 0 ? run[curIdx - 1] : null;
  const local = abs - cur.startFrame;
  const inWindow = prev !== null && local < TRANSITION_FRAMES;
  const w = inWindow ? local / TRANSITION_FRAMES : 1;

  const labelGeomFor = (sc: ResolvedScene) => {
    if (!sc.label) return null;
    const top = sc.badge?.sub ? SAFE.top + 152 : sc.index === 0 ? SAFE.top + 80 : sc.badge ? SAFE.top + 74 : SAFE.top + 30;
    return serial ? labelGeom(sc.label, top) : labelGeomLegacy(sc.label, top);
  };
  const label = labelGeomFor(cur);
  const plCur = placeScene(cur, label ? label.box.y1 : 0);
  const plPrev = prev ? placeScene(prev, labelGeomFor(prev)?.box.y1 ?? 0) : plCur;
  const blendPlace = (a: CharPlace | null, b: CharPlace | null): CharPlace | null =>
    a && b && inWindow
      ? { x: lerp(a.x, b.x, w), feetY: lerp(a.feetY, b.feetY, w), scale: lerp(a.scale, b.scale, w), lookAt: lerp(a.lookAt, b.lookAt, w) }
      : (inWindow && w < 0.5 ? a : b) ?? a ?? b;
  const blendedChars = emptyChars();
  for (const cid of CHARACTER_IDS) {
    blendedChars[cid] = blendPlace(plPrev.chars[cid] ?? null, plCur.chars[cid] ?? null);
  }
  const pl: Placement = {
    chars: blendedChars,
    inset: plCur.inset,
    groundProp: plCur.groundProp,
    burst: plCur.burst,
    discs: plCur.discs,
    extraGround: plCur.extraGround,
  };
  const Bg = BACKGROUND_COMPONENTS[cur.background] ?? Object.values(BACKGROUND_COMPONENTS)[0];
  const accent = BG_ACCENT[cur.background] ?? C.accent;

  const speakerPlace = cur.speaker !== "none" ? (pl.chars[cur.speaker] ?? null) : null;
  const mouth = mouthPosOf(cur.speaker, speakerPlace);
  const focusPlace = cur.focusSpeaker !== "none" ? (pl.chars[cur.focusSpeaker] ?? null) : null;
  const focus = mouthPosOf(cur.focusSpeaker, focusPlace) ?? mouth ?? { x: 540, y: 900 };
  const camFor = (sc: ResolvedScene) => cameraAt(sc, sc.camera === "shake" ? abs - sc.startFrame : abs - runStart, fps, focus, runDur);
  let cam = camFor(cur);
  if (inWindow && prev) {
    const pc = camFor(prev);
    cam = { z: lerp(pc.z, cam.z, w), x: lerp(pc.x, cam.x, w), y: lerp(pc.y, cam.y, w), rot: lerp(pc.rot, cam.rot, w), focus };
  }
  const recrop = serial && cur.mode === "narration" && cur.layout === "prop-focus" ? NARRATION_RECROPS[cur.index % NARRATION_RECROPS.length] : null;
  const camZ = Math.min(1.34, cam.z * (recrop?.z ?? 1));
  const pan = cam.x + (recrop?.x ?? 0);
  const panY = cam.y + (recrop?.y ?? 0);

  const chunks = useMemo(() => chunksForScene(cur, serial), [cur, serial]);
  const speakerX = mouth ? worldScreenX(mouth, focus, camZ, pan) : null;
  const prevChunks = useMemo(() => (prev ? chunksForScene(prev, serial) : []), [prev, serial]);
  const prevMouthPos = prev && prev.speaker !== "none" ? mouthPosOf(prev.speaker, pl.chars[prev.speaker] ?? null) : null;

  const charProps = (who: string, place: CharPlace) => {
    const inSpeech = (w2: string) =>
      dialogue
        ? dialogue.speaking(w2, abs)
        : cur.speaker === w2 && local >= cur.leadFrames && local < cur.leadFrames + cur.speechFrames;
    const speaking = inSpeech(who);
    const curPose = effPose(cur, who);
    const prevPose = prev ? effPose(prev, who) : null;
    const settled = prevPose !== null && prevPose === curPose;
    const otherSpeaking = !speaking && CHARACTER_IDS.some((other) => other !== who && inSpeech(other));
    return {
      frame: abs,
      fps,
      speaking,
      amplitude: speaking ? (dialogue ? dialogue.amp(who, abs) : pseudoAmplitude(local - cur.leadFrames, `${seed}-${cur.id}`, cur.speechFrames)) : 0,
      otherSpeaking,
      seed: `${seed}-${who}`,
      lookAt: place.lookAt,
      enterAt: settled ? runStart - 100 : cur.startFrame + 2 + Math.floor(rnd(seed + cur.id + who, 1) * 4),
      fromPose: prevPose ?? undefined,
      scale: place.scale,
    };
  };

  const charBox = (place: CharPlace, child: React.ReactNode) => (
    <div style={{ position: "absolute", left: place.x - 350 * place.scale, top: place.feetY - 1260 * place.scale }}>{child}</div>
  );

  const insetPop = prev && prev.prop === cur.prop ? 1 : spring({ frame: local - 4, fps, config: { damping: 12, stiffness: 150 } });
  const wideProp = Boolean(cur.prop && PROP_INFO[cur.prop]?.wideInsetScale);

  const world = (
    <div
      style={{
        position: "absolute",
        inset: 0,
        transformOrigin: `${cam.focus.x}px ${cam.focus.y}px`,
        scale: String(camZ),
        translate: `${-pan}px ${panY}px`,
        rotate: `${cam.rot}deg`,
      }}
    >
      {Bg ? <Bg frame={abs} pan={pan} /> : null}
      {pl.groundProp && cur.prop ? (
        <svg width={1080} height={1920} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
          <g transform={`translate(${pl.groundProp.x} ${pl.groundProp.y})`}>
            <PropView id={cur.prop} frame={abs} fitW={pl.groundProp.w} fitH={pl.groundProp.h} />
          </g>
        </svg>
      ) : null}
      {pl.inset && cur.prop ? (
        <div
          style={{
            position: "absolute",
            left: pl.inset.cx - pl.inset.r,
            top: pl.inset.cy - pl.inset.r,
            width: pl.inset.r * 2,
            height: pl.inset.r * 2,
            scale: String(insetPop),
          }}
        >
          <svg width={pl.inset.r * 2} height={pl.inset.r * 2} viewBox={`${-pl.inset.r} ${-pl.inset.r} ${pl.inset.r * 2} ${pl.inset.r * 2}`} style={{ overflow: "visible" }}>
            <defs>
              <clipPath id={clipId}>
                <circle r={pl.inset.r} />
              </clipPath>
            </defs>
            <circle r={pl.inset.r} cx={12} cy={14} fill={C.ink} />
            <g clipPath={`url(#${clipId})`}>
              <circle r={pl.inset.r} fill={C.paper} />
              <g transform={`rotate(${abs * 0.4})`}>
                {Array.from({ length: 16 }, (_, i) => (
                  <path key={i} d={`M 0 0 L -60 ${-pl.inset!.r * 1.5} L 60 ${-pl.inset!.r * 1.5} Z`} fill={accent} opacity={0.35} transform={`rotate(${i * 22.5})`} />
                ))}
              </g>
              <g transform={`translate(0 ${pl.inset.r * 0.62})`}>
                <PropView id={cur.prop} frame={abs} fitW={pl.inset.r * (wideProp ? 1.9 : 1.62)} fitH={pl.inset.r * (wideProp ? 1.42 : 1.3)} />
              </g>
            </g>
            <circle r={pl.inset.r} fill="none" stroke={C.ink} strokeWidth={9} />
          </svg>
        </div>
      ) : null}
      {pl.extraGround ? (
        <svg width={1080} height={1920} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
          <g transform={`translate(${pl.extraGround.x} ${pl.extraGround.y})`}>
            <PropView id={pl.extraGround.id} frame={abs} fitW={pl.extraGround.w} fitH={pl.extraGround.h} />
          </g>
        </svg>
      ) : null}
      {pl.discs?.map((d, i) => (
        <PropDisc key={d.id} id={d.id} cx={d.cx} cy={d.cy} r={d.r} frame={abs} pop={insetPop} accent={accent} clipId={`${clipId}-d${i}`} />
      ))}
      {CHARACTER_IDS.map((cid) => {
        const place = pl.chars[cid];
        const Comp = CHARACTER_COMPONENTS[cid];
        if (!place || !Comp) return null;
        return <React.Fragment key={cid}>{charBox(place, <Comp pose={effPose(cur, cid)} {...charProps(cid, place)} />)}</React.Fragment>;
      })}
    </div>
  );

  const burstMinTop = label ? label.box.y1 + 12 : (cur.index === 0 ? SAFE.top + 70 : SAFE.top) + 10;
  const burst = cur.burst ? burstGeom(cur.burst, pl.burst.x, pl.burst.y, burstMinTop) : null;
  const obstacles: Box[] = [];
  if (label) obstacles.push(label.box);
  if (burst) obstacles.push(burst.box);
  for (const d of [pl.inset, ...(pl.discs ?? [])]) if (d) obstacles.push({ x0: d.cx - d.r * 0.9, x1: d.cx + d.r * 0.9, y0: d.cy - d.r * 0.9, y1: d.cy + d.r * 0.9 });
  const tagCaptionTop = captionTopFor(chunks, serial, speakerAccent(cur.speaker), speakerX);
  if (mouth) obstacles.push({ x0: mouth.x - 70, x1: mouth.x + 70, y0: mouth.y + 40, y1: tagCaptionTop + 20 });
  const tags = placeNameTags(cur, pl, obstacles, tagCaptionTop, serial);

  const levelOf = (g: ResolvedScene["memory"]) => (g === "none" ? 0 : 1);
  const gradeLevel = inWindow && prev ? lerp(levelOf(prev.memory), levelOf(cur.memory), w) : levelOf(cur.memory);
  const effGrade = cur.memory !== "none" ? cur.memory : prev?.memory ?? "none";

  return (
    <>
      <AbsoluteFill style={{ backgroundColor: C.paper }}>
        <div style={{ position: "absolute", left: 22, top: 22, right: 22, bottom: 22, overflow: "hidden", border: `9px solid ${C.ink}`, borderRadius: 6 }}>
          <div style={{ position: "absolute", left: -31, top: -31, width: 1080, height: 1920 }}>{world}</div>
          <MemoryGradeOverlay grade={effGrade} fade={gradeLevel} />
        </div>
        {cur.badge && !serial ? (
          <SeriesTag
            text={cur.badge.text}
            sub={cur.badge.sub}
            opacity={interpolate(abs, [cur.badge.fromFrame, cur.badge.fromFrame + 6], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}
          />
        ) : null}
        {cur.label && label ? <LabelCard text={cur.label} geom={label} frame={local} fps={fps} accent={accent} delay={cur.leadFrames} legacy={!serial} /> : null}
        {cur.burst ? <Burst text={cur.burst} frame={local} fps={fps} cx={pl.burst.x} cy={pl.burst.y} minTop={burstMinTop} delay={cur.leadFrames + 3} seed={`${seed}${cur.id}`} /> : null}
        {tags.map((t) => (
          <NameTag key={t.who} name={t.name} sub={t.sub} x={t.x} y={t.y} frame={local} fps={fps} color={t.color} />
        ))}
        {inWindow && prev ? (
          captionStyleFor(serial) === "chunks" ? (
            <CaptionChunks chunks={prevChunks} frame={abs - prev.startFrame} fps={fps} speakerX={prevMouthPos ? worldScreenX(prevMouthPos, focus, camZ, pan) : null} accent={speakerAccent(prev.speaker)} opacity={1 - w} />
          ) : (
            <CaptionBubble chunks={prevChunks} frame={abs - prev.startFrame} fps={fps} tailTo={prevMouthPos ? { x: prevMouthPos.x - pan, y: prevMouthPos.y + 40 } : null} opacity={1 - w} />
          )
        ) : captionStyleFor(serial) === "chunks" ? (
          <CaptionChunks chunks={chunks} frame={local} fps={fps} speakerX={speakerX} accent={speakerAccent(cur.speaker)} fadeInFrames={prev ? 4 : 0} />
        ) : (
          <CaptionBubble chunks={chunks} frame={local} fps={fps} tailTo={mouth ? { x: mouth.x - pan, y: mouth.y + 40 } : null} firstPopFrom={prev ? 0.94 : 0.6} fadeInFrames={prev ? 4 : 0} />
        )}
      </AbsoluteFill>
      {dialogue
        ? null
        : run.flatMap((sc) =>
            sc.audio ? [<Sequence key={sc.id} from={sc.startFrame - runStart + sc.leadFrames} layout="none" name={`voice ${sc.id}`}><Audio src={staticFile(sc.audio)} /></Sequence>] : [],
          )}
    </>
  );
};
