/**
 * Scene layout — where the cast, the prop callouts and the burst sit in one scene.
 *
 * Pure geometry: no React, no Remotion. Shared by src/scene/Scene.tsx (the renderer) and
 * scripts/check-overlap.mts (the layout gate), so the gate measures the boxes that are actually
 * drawn instead of a second, drifting copy of the numbers.
 *
 * 2026-12-12: the note card ("highlight" paper) is an OVERLAY at a fixed spot in
 * the frame, while the round prop insets live inside the camera-zoomed world. Nothing kept the two
 * apart, so at the end of a push-in the disc had drifted up under the card and the prop was half
 * hidden. `placeScene` now clears the callouts of every text box in SCREEN space, at the scene's
 * maximum zoom (the worst frame): it slides the row down, and only shrinks it when the gap between
 * the card and the cast cannot hold it. Props always stay fully visible.
 */
import type { PropId, ResolvedScene } from "./schema.ts";
import { CHARACTERS, CHARACTER_IDS, PROP_INFO, SAFE, slotCharacters } from "./theme.ts";
import { burstGeom, clearDiscsOfBox, DISC_TEXT_PAD, seriesTagGeom, type Box, type PropDisc } from "./overlays.ts";

export type CharPlace = { x: number; feetY: number; scale: number; lookAt: number };
export type Placement = {
  chars: Record<string, CharPlace | null>;
  inset: PropDisc | null; // circular callout panel for the prop
  groundProp: { x: number; y: number; w: number; h: number } | null; // prop standing in the scene
  burst: { x: number; y: number };
  /** Multi-prop: extra callout discs and at most one extra ground prop (2-3 props per scene). */
  discs?: { id: PropId; cx: number; cy: number; r: number }[];
  extraGround?: { id: PropId; x: number; y: number; w: number; h: number } | null;
};

/** Camera zoom ceiling per authored move (the end of the move is the tightest frame). */
export const CAMERA_MAX_ZOOM = { "push-in": 1.16, "pan-left": 1.1, "pan-right": 1.1, shake: 1.05, static: 1.025 } as const;

/**
 * Serial narration re-crops: the same prop-focus plate, framed differently per scene index.
 * A second layer on top of the authored camera move; non-serial formats never use it.
 */
export const NARRATION_RECROPS = [
  { z: 1.0, x: 0, y: 0 }, // wide
  { z: 1.1, x: -55, y: -18 }, // medium, left
  { z: 1.2, x: 55, y: 26 }, // tight, right
  { z: 1.06, x: 40, y: -26 }, // medium, right
] as const;

/** An empty cast record keyed by the theme's character ids. */
export const emptyChars = (): Record<string, CharPlace | null> => {
  const out: Record<string, CharPlace | null> = {};
  for (const cid of CHARACTER_IDS) out[cid] = null;
  return out;
};

const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));

const headOf = (cid: string) => CHARACTERS[cid]?.head ?? { top: 1050, chin: 750, halfW: 155, shoulder: 700, shoulderHalf: 140 };
const mouthOffsetOf = (cid: string) => CHARACTERS[cid]?.mouthOffsetY ?? 820;

/** Lowest y a callout disc may reach: the highest visible head, in world px. */
const headTops = (pl: Placement): number[] =>
  Object.entries(pl.chars)
    .filter((entry): entry is [string, CharPlace] => entry[1] !== null)
    .map(([cid, p]) => p.feetY - headOf(cid).top * p.scale);

/**
 * The scene's tightest camera framing, as the renderer applies it to the world layer (scale about the
 * focus point, then the pan). Only the zoom is modelled: it is what lifts top-of-frame props onto the
 * fixed overlays. `fx`/`fy` are the focus in frame px (the speaker's mouth, or frame centre).
 */
export const maxZoom = (s: ResolvedScene, pl: Placement, serial: boolean): { z: number; fx: number; fy: number } => {
  const mouthOf = (cid: string, p: CharPlace) => ({ x: p.x, y: p.feetY - mouthOffsetOf(cid) * p.scale });
  const focusPlace = s.focusSpeaker !== "none" ? (pl.chars[s.focusSpeaker] ?? null) : null;
  const speakerPlace = s.speaker !== "none" ? (pl.chars[s.speaker] ?? null) : null;
  const focus =
    focusPlace && s.focusSpeaker !== "none"
      ? mouthOf(s.focusSpeaker, focusPlace)
      : speakerPlace && s.speaker !== "none"
        ? mouthOf(s.speaker, speakerPlace)
        : { x: 540, y: 900 };
  const recrop = serial && s.mode === "narration" && s.layout === "prop-focus" ? NARRATION_RECROPS[s.index % NARRATION_RECROPS.length] : null;
  const z = Math.min(1.34, (CAMERA_MAX_ZOOM[s.camera] ?? 1.1) * (recrop?.z ?? 1));
  return { z, fx: focus.x, fy: focus.y };
};

const placeSceneBase = (s: ResolvedScene, labelBottom = 0): Placement => {
  const hasProp = s.prop !== null;
  const propMeta = hasProp ? PROP_INFO[s.prop!] : undefined;
  const ground = Boolean(propMeta?.ground);
  const wide = Boolean(propMeta?.wideInsetScale);
  const zMax = CAMERA_MAX_ZOOM[s.camera] ?? 1.1;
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

  const soloId = CHARACTERS[s.layout] ? s.layout : s.speaker !== "none" && CHARACTERS[s.speaker] ? s.speaker : (leftId ?? CHARACTER_IDS[0]);
  const soloSlot = soloId ? (CHARACTERS[soloId]?.slot ?? "left") : "left";
  const soloScale = 1.3 * (soloId ? (CHARACTERS[soloId]?.scale ?? 1) : 1);
  const soloMouth = soloId ? mouthOffsetOf(soloId) : 850;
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

/** Every callout disc for the scene, in world (pre-camera) coordinates. */
const calloutDiscs = (pl: Placement): PropDisc[] => [pl.inset, ...(pl.discs ?? [])].filter((d): d is PropDisc => d !== null);

/**
 * Keep every callout disc out of the lettering. The overlays are drawn after (above) the world, so a
 * disc a text box touches loses that part of its prop. Measured in screen space at the scene's
 * tightest zoom, because that is the frame where a top-of-frame disc has risen furthest:
 *   1. the note card, then
 *   2. the pinned series badge, then
 *   3. the hook burst, with the same routine.
 * The whole row shifts together (so the props stay aligned); it shrinks only when the gap between the
 * card and the cast cannot hold it. Discs stay fully inside the frame.
 */
const clearCallouts = (pl: Placement, s: ResolvedScene, label: Box | null, serial: boolean): Placement => {
  const callouts = calloutDiscs(pl);
  if (!callouts.length) return pl;
  const cam = maxZoom(s, pl, serial);
  const toScreen = (d: PropDisc): PropDisc => ({ cx: cam.fx + cam.z * (d.cx - cam.fx), cy: cam.fy + cam.z * (d.cy - cam.fy), r: d.r * cam.z });
  const toWorld = (d: PropDisc): PropDisc => ({ cx: cam.fx + (d.cx - cam.fx) / cam.z, cy: cam.fy + (d.cy - cam.fy) / cam.z, r: d.r / cam.z });
  const floor = Math.min(
    1500, // never into the caption band
    ...headTops(pl).map((y) => cam.fy + cam.z * (y - cam.fy)),
  );
  let screen = callouts.map(toScreen);
  if (label) screen = clearDiscsOfBox(screen, label, floor);
  if (s.badge && (!serial || s.badge.sub)) screen = clearDiscsOfBox(screen, seriesTagGeom(s.badge.text, s.badge.sub), floor);
  if (s.burst) {
    const minTop = label ? label.y1 + 12 : (s.index === 0 ? SAFE.top + 70 : SAFE.top) + 10;
    // the star is drawn with soft ink, not a paper card: a slightly tighter pad is enough
    screen = clearDiscsOfBox(screen, burstGeom(s.burst, pl.burst.x, pl.burst.y, minTop).box, floor, { pad: DISC_TEXT_PAD - 6 });
  }
  const world = screen.map(toWorld);
  let i = 0;
  const nextInset = pl.inset
    ? (() => {
        const w = world[i++];
        return { cx: Math.round(w.cx), cy: Math.round(w.cy), r: Math.round(w.r) };
      })()
    : null;
  const nextDiscs = pl.discs
    ? pl.discs.map((d) => {
        const w = world[i++];
        return { ...d, cx: Math.round(w.cx), cy: Math.round(w.cy), r: Math.round(w.r) };
      })
    : undefined;
  return { ...pl, inset: nextInset, discs: nextDiscs };
};

/**
 * Multi-prop placement: scenes resolving to 2-3 props (visual.prop + visual.props) show them all.
 * - duo / prop-focus: every prop becomes a callout disc in a row (uniform radii).
 * - solo (either side): the primary prop keeps its exact base placement (inset or ground); extras
 *   become callout discs in a column on the free side, and the burst moves to open top-centre space.
 *
 * `label` is the note card's box (null when the scene has none); `serial` selects the narration
 * re-crops, which change the camera zoom the clearance is measured at. `clear = false` returns the
 * raw placement without the text/disc separation — used only by the gate's before/after report.
 */
export const placeScene = (s: ResolvedScene, label: Box | null = null, serial = false, clear = true): Placement => {
  const labelBottom = label?.y1 ?? 0;
  const pl = placeSceneBase(s, labelBottom);
  const list = s.props?.length ? s.props : s.prop ? [s.prop] : [];
  if (list.length >= 2) {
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
  }
  return clear ? clearCallouts(pl, s, label, serial) : pl;
};

