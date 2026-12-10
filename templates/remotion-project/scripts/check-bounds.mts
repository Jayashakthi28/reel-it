// npm run check-bounds -- <reel-id>
// Measures label cards and captions on the real resolved timeline and exits non-zero if any
// overlay leaves the safe zone or breaks chunking rules. Also validates multi-prop counts/ids.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CHUNK_BAND,
  CHUNK_FONT_MAX,
  CHUNK_FONT_MIN,
  CHUNK_MAX_LINES,
  CHUNK_MERGE_SLACK,
  CHUNKS_MAX_WORDS,
  captionChunkBounds,
  captionChunkGeom,
  chunkCaption,
  labelGeom,
  labelGeomLegacy,
  type CaptionChunk,
} from "../src/lib/overlays.ts";
import { sceneCaptionText, sceneSpokenText, seriesTitleText, visualLabelText } from "../src/lib/schema.ts";
import { CAPTION, HEIGHT, PROPS, SAFE } from "../src/lib/theme.ts";
import { stripTags } from "../src/lib/timeline.ts";
import { publicReelDir, reelIdArg, reelTiming } from "./lib.mts";

const id = reelIdArg();
const script = JSON.parse(readFileSync(join(publicReelDir(id), "script.json"), "utf8"));
const serial = script.meta?.format === "serial-narrated";
const series = script.meta?.series;
const seriesTitle = seriesTitleText(series).trim();
const seriesOk = !!(series && seriesTitle && Number(series.part) >= 1 && Number(series.of) >= 1);
const badgeOk = seriesOk && Number(series?.of) > 1;
const beats = (script.scenes as any[]).map((s) => s.beat);
const framing = beats.indexOf("framing");
const badgeFrom = framing >= 0 ? framing : 0;
const time = reelTiming(id);

const failures: string[] = [];
const check = (what: string, ok: boolean) => {
  console.log(`  ${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const style = serial ? CAPTION.style : CAPTION.comicStyle;
const bandTop = CHUNK_BAND.top * HEIGHT;
const bandBottom = CHUNK_BAND.bottom * HEIGHT;
const SPEAKER_SAMPLES = [0, SAFE.left, 540, SAFE.right, 1080];

const checkChunk = (sceneId: string, ci: number, chunk: CaptionChunk, accent: boolean, words: number) => {
  const g = captionChunkGeom(chunk, 540, { accent });
  console.log(
    `[caption] ${sceneId}[${ci}] font=${chunk.fontSize} lines=${chunk.lines.length} words=${words} ` +
      `x=${g.outer.left}..${g.outer.left + g.outer.width} y=${g.top}..${g.top + g.outer.height}` +
      `${g.accent ? ` bar=${g.accent.width}x${g.accent.height}@y${g.accent.top}` : " bar=none"} :: "${chunk.lines.join(" / ")}"`,
  );
  check(`${sceneId}[${ci}] caption words ${words} <= ${CHUNKS_MAX_WORDS + CHUNK_MERGE_SLACK}`, words <= CHUNKS_MAX_WORDS + CHUNK_MERGE_SLACK);
  check(`${sceneId}[${ci}] caption lines ${chunk.lines.length} <= ${CHUNK_MAX_LINES}`, chunk.lines.length <= CHUNK_MAX_LINES);
  check(`${sceneId}[${ci}] caption font ${chunk.fontSize} within ${CHUNK_FONT_MIN}..${CHUNK_FONT_MAX}`, chunk.fontSize >= CHUNK_FONT_MIN && chunk.fontSize <= CHUNK_FONT_MAX);
  check(`${sceneId}[${ci}] caption block y ${g.top}..${g.top + g.outer.height} inside ${bandTop}–${bandBottom}`, g.top >= bandTop && g.top + g.outer.height <= bandBottom);
  check(`${sceneId}[${ci}] caption block y inside ${SAFE.top}..${SAFE.bottom}`, g.top >= SAFE.top && g.top + g.outer.height <= SAFE.bottom);
  for (const x of SPEAKER_SAMPLES) {
    const s = captionChunkGeom(chunk, x, { accent });
    const inside = s.outer.left >= SAFE.left && s.outer.left + s.outer.width <= SAFE.right;
    check(`${sceneId}[${ci}] caption x ${s.outer.left}..${s.outer.left + s.outer.width} inside ${SAFE.left}..${SAFE.right} (speaker=${x})`, inside);
    if (!s.accent) continue;
    const barInside =
      s.accent.left >= SAFE.left &&
      s.accent.left + s.accent.width <= SAFE.right &&
      s.accent.left >= s.outer.left &&
      s.accent.left + s.accent.width <= s.outer.left + s.outer.width;
    check(`${sceneId}[${ci}] accent bar x inside block & safe zone (speaker=${x})`, barInside);
    check(`${sceneId}[${ci}] accent bar y inside band (speaker=${x})`, s.accent.top >= bandTop && s.accent.top + s.accent.height <= bandBottom);
  }
};

console.log(`[bounds] ${id} (format ${serial ? "serial-narrated" : "comic"}, caption style ${style})`);
(script.scenes as any[]).forEach((s, i) => {
  const rawProps = [s.visual?.prop, ...(Array.isArray(s.visual?.props) ? s.visual.props : [])].filter(Boolean).map(String);
  if (rawProps.length) {
    const uniq = [...new Set(rawProps)];
    console.log(`[props] ${s.id} ${uniq.join(" + ")}`);
    check(`${s.id} props count ${uniq.length} <= 3`, uniq.length <= 3);
    for (const p of uniq) check(`${s.id} prop "${p}" in inventory`, PROPS.includes(p));
  }
  const isFirst = i === 0;
  const hasBadge = serial ? badgeOk && i >= badgeFrom : isFirst;
  const labelTop = hasBadge ? SAFE.top + (serial ? 152 : 80) : isFirst ? SAFE.top + 80 : SAFE.top + 30;
  const labelText = stripTags(visualLabelText(s.visual));
  if (labelText) {
    const g = (serial ? labelGeom : labelGeomLegacy)(labelText, labelTop);
    const right = g.left + g.width;
    console.log(`[label] ${s.id} "${labelText}" font=${g.fontSize} lines=${g.lines.length} x=${g.left}..${right} boxX=${g.box.x0}..${g.box.x1} y=${g.box.y0}..${g.box.y1}`);
    check(`${s.id} label x ${g.left}..${right} inside ${SAFE.left}..${SAFE.right}`, g.left >= SAFE.left && right <= SAFE.right && g.box.x1 <= SAFE.right);
    check(`${s.id} label y ${g.box.y0}..${g.box.y1} inside ${SAFE.top}..${SAFE.bottom}`, g.box.y0 >= SAFE.top && g.box.y1 <= SAFE.bottom);
  }
  const caption = stripTags(sceneCaptionText(s) || sceneSpokenText(s));
  const t = time.scenes[i];
  const words = serial ? t.words : [];
  const chunks = chunkCaption(caption, t.leadFrames, t.captionFrames, t.durationInFrames + 2, serial, serial ? { words, spoken: t.spoken } : undefined, style);
  if (style === "chunks") {
    const accent = CAPTION.accent[String(s.speaker)] ?? null;
    chunks.forEach((c, ci) => checkChunk(s.id, ci, c, accent !== null, c.lines.join(" ").split(/\s+/).filter(Boolean).length));
    chunks.forEach((c, ci) => {
      const next = chunks[ci + 1];
      check(`${s.id}[${ci}] caption start ${c.start} >= lead ${t.leadFrames} - 2`, c.start >= t.leadFrames - 2);
      check(`${s.id}[${ci}] caption end ${c.end} <= scene end ${t.durationInFrames + 2}`, c.end <= t.durationInFrames + 2);
      check(`${s.id}[${ci}] caption ${c.start}..${c.end} ordered and non-empty`, c.end > c.start && (!next || next.start >= c.end));
    });
    const printed = chunks.flatMap((c) => c.lines.join(" ").split(/\s+/).filter(Boolean));
    const wanted = caption.split(/\s+/).filter(Boolean);
    check(`${s.id} caption words preserved in order (${printed.length}/${wanted.length})`, printed.join(" ") === wanted.join(" "));
  } else {
    check(`${s.id} caption chunks ${chunks.length} <= 3`, chunks.length <= 3);
    chunks.forEach((c, ci) => {
      const b = captionChunkBounds(c);
      console.log(`[caption] ${s.id}[${ci}] font=${c.fontSize} lines=${c.lines.length} textX=${b.textLeft.toFixed(1)}..${b.textRight.toFixed(1)} bubbleX=${b.bubbleLeft}..${b.bubbleRight} y=${b.top.toFixed(1)}..${b.bottom} :: "${c.lines.join(" / ")}"`);
      check(`${s.id}[${ci}] caption lines ${c.lines.length} <= 2`, c.lines.length <= 2);
      check(`${s.id}[${ci}] caption x ${b.textLeft.toFixed(1)}..${b.textRight.toFixed(1)} inside ${SAFE.left}..${SAFE.right}`, b.textLeft >= SAFE.left && b.textRight <= SAFE.right);
      check(`${s.id}[${ci}] caption y ${b.top.toFixed(1)}..${b.bottom} inside ${SAFE.top}..${SAFE.bottom}`, b.top >= SAFE.top && b.bottom <= SAFE.bottom);
    });
  }
});

if (failures.length) {
  console.error(`[bounds] ${failures.length} failure(s)`);
  process.exit(1);
}
console.log(`[bounds] all label cards and ${style} captions inside the safe zone`);
