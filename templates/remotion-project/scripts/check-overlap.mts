// npm run check-overlap -- <reel-id>
//
// Layout gate (2026-12-12): the note card ("highlight" paper), the pinned series
// badge and the hook burst are OVERLAYS drawn above the world, while the round prop insets are
// discs inside the camera-zoomed world. Nothing measured the two against each other, so the card
// could sit on top of a prop and hide it. This gate measures exactly what src/lib/layout.ts places
// and fails when any text box covers more than 2 % of a prop disc, scene by scene.
//
// It runs on the same geometry the renderer uses (src/lib/layout.ts placeScene + maxZoom, the same
// labelGeom/legacy, burstGeom and caption chunkers), at the scene's tightest camera zoom — the frame
// where a top-of-frame disc has risen furthest. Exits non-zero on any failure, like check-bounds.
//
// Boxes measured per scene:
//   note card  - the scene label (`visual.label_ta`), when the resolver keeps it
//   badge      - the pinned series badge (serials) / the comic series tag (scene 1)
//   burst      - the hook burst (`visual.burst_ta`)
//   captions   - the speech bubble (or the 1-3-word chunks), every chunk of the line
//
// A disc is fully visible when no box covers more than 2 % of it. The renderer clears the note card,
// the badge and the burst of every disc, so a failure here means the layout cannot resolve the scene
// (e.g. a prop row squeezed between a two-line note and the cast): the fix is a shorter note label or
// fewer props in that scene.
import {
  burstGeom,
  captionChunkBounds,
  captionChunkGeom,
  chunkCaption,
  labelGeom,
  labelGeomLegacy,
  seriesTagGeom,
  type Box,
  type CaptionChunk,
} from "../src/lib/overlays.ts";
import { maxZoom, placeScene, type Placement } from "../src/lib/layout.ts";
import { normaliseVisual, resolveMode, seriesTitleText, type ResolvedScene } from "../src/lib/schema.ts";
import { SERIES_TAG } from "../src/lib/theme.ts";
import { CAPTION, SAFE } from "../src/lib/theme.ts";
import { reelIdArg, reelTiming } from "./lib.mts";

/** Share of a prop disc a text box may cover before the frame reads as "the prop is hidden". */
const MAX_COVER = 0.02;

const stripTags = (t: unknown) => String(t ?? "").replace(/\[[^\]]*\]/g, " ").replace(/\s+([,.!?…])/g, "$1").replace(/\s+/g, " ").trim();
const labelKey = (t: string) => t.replace(/^[•●·*‣-]\s*/u, "");
const phraseWords = (t: string) =>
  labelKey(stripTags(t).replace(/\s+/g, " ").trim())
    .split(" ")
    .map((w) => w.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, ""))
    .filter(Boolean);
const containsPhrase = (words: string[], phrase: string[]) => phrase.length > 0 && words.some((_, i) => phrase.every((w, j) => words[i + j] === w));

const id = reelIdArg();
const legacy = process.argv.includes("--legacy");
const verbose = process.argv.includes("--verbose");
const time = reelTiming(id);
const script = time.script as any;
const serial = String(script.meta?.format ?? "comic") === "serial-narrated";
const style = serial ? CAPTION.style : CAPTION.comicStyle;
const scenes = (script.scenes ?? []) as any[];
const warn = (m: string) => console.log(`  WARN ${m}`);

// Same badge rules as src/lib/resolve.ts (a standalone series, of === 1, draws no badge).
const series = script.meta?.series;
const seriesOk = !!(series && seriesTitleText(series).trim() && Number(series.part) >= 1 && Number(series.of) >= 1);
const badgeOk = seriesOk && Number(series?.of) > 1;
const beats = scenes.map((s) => s.beat);
const framing = beats.indexOf("framing");
const badgeFrom = framing >= 0 ? framing : 0;

const discScreenBox = (d: { cx: number; cy: number; r: number }, cam: { z: number; fx: number; fy: number }): Box => {
  const cx = cam.fx + cam.z * (d.cx - cam.fx);
  const cy = cam.fy + cam.z * (d.cy - cam.fy);
  const r = d.r * cam.z;
  return { x0: cx - r, y0: cy - r, x1: cx + r, y1: cy + r };
};
const area = (b: Box) => Math.max(0, b.x1 - b.x0) * Math.max(0, b.y1 - b.y0);
const intersection = (a: Box, b: Box): Box => ({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });
const cover = (disc: Box, text: Box) => (area(disc) > 0 ? area(intersection(disc, text)) / area(disc) : 0);
const fmt = (b: Box) => `x ${Math.round(b.x0)}..${Math.round(b.x1)} y ${Math.round(b.y0)}..${Math.round(b.y1)}`;

type TextBox = { what: string; box: Box };

const failures: string[] = [];
let scenesChecked = 0;
let discsChecked = 0;
let overlaps = 0;
const badScenes: string[] = [];

console.log(`[overlap] ${id} (format ${serial ? "serial-narrated" : "comic"}, caption style ${style})`);

scenes.forEach((raw, i) => {
  const v = normaliseVisual(raw, warn);
  const t = time.scenes[i];
  const isFirst = i === 0;
  const badge = serial ? (badgeOk && i >= badgeFrom ? { text: seriesTitleText(series), sub: `${series.part}/${series.of}`, fromFrame: 0 } : null) : isFirst ? { text: SERIES_TAG, sub: null, fromFrame: 0 } : null;
  const mode = resolveMode(raw.mode, v.speaker, serial ? "serial-narrated" : "comic", warn, raw.id);

  // ---- the note card, with the resolver's duplicate-text drops (resolve.ts) --------------------
  let labelText = stripTags(raw.visual?.label_ta);
  if (badge?.sub && labelText && labelKey(labelText) === labelKey(badge.sub)) labelText = "";
  if (serial && labelText && containsPhrase(phraseWords(raw.caption_ta ?? ""), phraseWords(labelText))) labelText = "";
  const labelTop = badge?.sub ? SAFE.top + 152 : isFirst ? SAFE.top + 80 : badge ? SAFE.top + 74 : SAFE.top + 30;
  const label = labelText ? (serial ? labelGeom : labelGeomLegacy)(labelText, labelTop) : null;

  // ---- placement, exactly as the renderer computes it ------------------------------------------
  const scene = {
    id: String(raw.id),
    index: i,
    speaker: v.speaker,
    layout: v.layout,
    camera: v.camera,
    prop: v.prop,
    props: v.props,
    mode,
    badge,
    focusSpeaker: v.speaker,
    burst: stripTags(raw.visual?.burst_ta) || null,
  } as unknown as ResolvedScene;
  const pl: Placement = placeScene(scene, label ? label.box : null, serial, !legacy);
  const cam = maxZoom(scene, pl, serial);
  const discs = [
    ...(pl.inset ? [{ what: `inset:${v.prop}`, d: pl.inset }] : []),
    ...(pl.discs ?? []).map((d) => ({ what: `disc:${d.id}`, d })),
  ];

  // ---- every text box in the scene -------------------------------------------------------------
  const boxes: TextBox[] = [];
  if (label) boxes.push({ what: `note "${labelText}"`, box: label.box });
  if (badge) boxes.push({ what: "badge", box: seriesTagGeom(badge.text, badge.sub) });
  if (scene.burst) {
    const minTop = label ? label.box.y1 + 12 : (isFirst ? SAFE.top + 70 : SAFE.top) + 10;
    boxes.push({ what: `burst "${scene.burst}"`, box: burstGeom(scene.burst, pl.burst.x, pl.burst.y, minTop).box });
  }
  const caption = stripTags(raw.caption_ta || raw.text_ta || "");
  const chunks: CaptionChunk[] = chunkCaption(caption, t.leadFrames, t.captionFrames, t.durationInFrames + 2, serial, serial ? { words: t.words, spoken: t.spoken } : undefined, style);
  for (const [ci, c] of chunks.entries()) {
    if (style === "chunks") {
      const g = captionChunkGeom(c, 540, { accent: false });
      boxes.push({ what: `caption[${ci}] "${c.lines.join(" ")}"`, box: { x0: g.left, y0: g.top, x1: g.left + g.outer.width, y1: g.top + g.outer.height } });
    } else {
      const b = captionChunkBounds(c);
      boxes.push({ what: `bubble[${ci}] "${c.lines.join(" ")}"`, box: { x0: b.bubbleLeft, y0: b.top, x1: b.bubbleRight, y1: b.bottom } });
    }
  }
  // the caption bubble's tail runs up to the speaker's mouth; its box is the band itself, so a disc
  // above the band is already clear.

  scenesChecked++;
  const bad: string[] = [];
  // Check both the widest (z = 1) and the tightest (z = max) framing: the disc's top rises with zoom,
  // its bottom falls, so the two frames bound every overlap in between.
  const cams = [{ ...cam, z: 1 }, cam];
  for (const f of cams) {
    for (const { what, d } of discs) {
      const db = discScreenBox(d, f);
      for (const text of boxes) {
        const c = cover(db, text.box);
        if (c > MAX_COVER) bad.push(`${what} ${fmt(db)} covered ${(c * 100).toFixed(1)} % by ${text.what} ${fmt(text.box)} (zoom ${f.z.toFixed(2)})`);
      }
    }
  }
  discsChecked += discs.length;
  if (bad.length) badScenes.push(raw.id);
  const seen = new Set<string>();
  for (const b of bad) {
    if (seen.has(b)) continue;
    seen.add(b);
    overlaps++;
    console.log(`  FAIL ${raw.id}: ${b}`);
    failures.push(`${raw.id} ${b}`);
  }
  const discTxt = discs.map((d) => `${d.what}@(${d.d.cx},${d.d.cy})r${d.d.r}`).join(" ") || "no callout disc";
  console.log(`[scene] ${raw.id} ${v.layout}/${v.speaker} ${discTxt}${bad.length ? ` :: ${bad.length} overlap(s)` : ""}`);
  if (verbose) for (const b of boxes) console.log(`        text ${b.what} ${fmt(b.box)}`);
});

if (!scenesChecked) {
  console.error(`[overlap] ${id}: no scenes in script.json`);
  process.exit(2);
}
if (failures.length) {
  console.error(`[overlap] ${id}: ${badScenes.length}/${scenesChecked} scene(s) with a text/prop overlap (${overlaps} pair(s)): ${badScenes.join(", ")}`);
  process.exit(1);
}
console.log(`[overlap] ${id}: ${scenesChecked} scene(s), ${discsChecked} callout disc(s), no text covers a prop inset (<= ${(MAX_COVER * 100).toFixed(0)} % of the disc)`);
