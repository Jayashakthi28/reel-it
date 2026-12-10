// npm run check-captions -- <reel-id> [--verbose]
// Caption gate for the optional 1–3-word chunk form (theme `caption.style = "chunks"`).
// Reels using the default "bubble" style are reported and pass cleanly.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CHUNK_FONT_MIN, CHUNK_MAX_LINES, CHUNK_MERGE_SLACK, CHUNKS_MAX_WORDS, CHUNKS_MIN_FRAMES, chunkCaption } from "../src/lib/overlays.ts";
import { sceneCaptionText, sceneSpokenText } from "../src/lib/schema.ts";
import { CAPTION } from "../src/lib/theme.ts";
import { stripTags as strip } from "../src/lib/timeline.ts";
import { publicReelDir, reelIdArg, reelTiming } from "./lib.mts";

const id = reelIdArg();
const verbose = process.argv.includes("--verbose");
const script = JSON.parse(readFileSync(join(publicReelDir(id), "script.json"), "utf8"));
const serial = script.meta?.format === "serial-narrated";
const style = serial ? CAPTION.style : CAPTION.comicStyle;
const time = reelTiming(id);
const fps = 30;
const ms = (frames: number) => `${Math.round((frames / fps) * 1000)}ms`;
const sec = (frames: number) => (frames / fps).toFixed(2);

if (style !== "chunks") {
  console.log(`[captions] ${id}: caption style "${style}" (1–3-word chunks off) — nothing to gate`);
  process.exit(0);
}

const failures: string[] = [];
const fail = (m: string) => {
  failures.push(m);
  console.log(`  FAIL ${m}`);
};
const ok = (m: string) => {
  if (verbose) console.log(`  OK   ${m}`);
};

type Row = { id: string; chunks: number; min: number; max: number; words: number; merged: number; covered: number };
const rows: Row[] = [];
let totalChunks = 0;
const durations: number[] = [];
const wordsPerChunk: number[] = [];
let mergedChunks = 0;

console.log(`[captions] ${id}: ${time.scenes.length} scenes, style "${style}", floor ${ms(CHUNKS_MIN_FRAMES)}, max ${CHUNKS_MAX_WORDS} words (+${CHUNK_MERGE_SLACK} merged), ${CHUNK_FONT_MIN} px, ${CHUNK_MAX_LINES} lines`);
if (time.warnings.length) time.warnings.forEach((w) => console.log(`  note ${w}`));

script.scenes.forEach((s: any, i: number) => {
  const t = time.scenes[i];
  const caption = strip(sceneCaptionText(s) || sceneSpokenText(s));
  const words = caption.split(/\s+/).filter(Boolean);
  if (!words.length) return;
  const chunks = chunkCaption(caption, t.leadFrames, t.captionFrames, t.durationInFrames + 2, serial, { words: t.words, spoken: t.spoken }, style);
  const row: Row = { id: s.id, chunks: chunks.length, min: Infinity, max: 0, words: words.length, merged: 0, covered: 0 };
  if (!chunks.length) fail(`${s.id}: caption "${caption}" produced no chunks`);

  const printed = chunks.flatMap((c) => c.lines.join(" ").split(/\s+/).filter(Boolean));
  if (printed.join(" ") !== words.join(" ")) fail(`${s.id}: caption words not preserved (printed "${printed.join(" ")}" vs "${words.join(" ")}")`);
  if (chunks.length && chunks[0].start < t.leadFrames - 2) fail(`${s.id}: first chunk starts at ${chunks[0].start}, before the lead-in ${t.leadFrames}`);
  if (chunks.length && chunks[chunks.length - 1].end > t.durationInFrames + 2) fail(`${s.id}: last chunk ends at ${chunks[chunks.length - 1].end}, past the scene ${t.durationInFrames + 2}`);

  chunks.forEach((c, ci) => {
    const dur = c.end - c.start;
    const n = c.lines.join(" ").split(/\s+/).filter(Boolean).length;
    totalChunks++;
    durations.push(dur);
    wordsPerChunk.push(n);
    row.min = Math.min(row.min, dur);
    row.max = Math.max(row.max, dur);
    row.covered += dur;
    if (n > CHUNKS_MAX_WORDS) row.merged++;
    if (n > CHUNKS_MAX_WORDS + CHUNK_MERGE_SLACK) fail(`${s.id}[${ci}] "${c.lines.join(" ")}" has ${n} words (max ${CHUNKS_MAX_WORDS + CHUNK_MERGE_SLACK})`);
    if (c.lines.length > CHUNK_MAX_LINES) fail(`${s.id}[${ci}] "${c.lines.join(" ")}" needs ${c.lines.length} lines (max ${CHUNK_MAX_LINES})`);
    if (c.fontSize < CHUNK_FONT_MIN) fail(`${s.id}[${ci}] "${c.lines.join(" ")}" font ${c.fontSize} px < ${CHUNK_FONT_MIN}`);
    if (dur < CHUNKS_MIN_FRAMES) fail(`${s.id}[${ci}] "${c.lines.join(" ")}" is on screen ${ms(dur)} (< ${ms(CHUNKS_MIN_FRAMES)})`);
    if (dur <= 0) fail(`${s.id}[${ci}] "${c.lines.join(" ")}" has no on-screen time (${c.start}..${c.end})`);
    const next = chunks[ci + 1];
    if (next && next.start < c.end) fail(`${s.id}[${ci}] overlaps the next chunk (${c.start}..${c.end} then ${next.start})`);
    ok(`${s.id}[${ci}] ${sec(dur)}s ${n}w "${c.lines.join(" / ")}"`);
  });
  mergedChunks += row.merged;
  rows.push(row);
  if (verbose) console.log(`  ${s.id}: ${chunks.length} chunks, ${row.merged} merged, shortest ${ms(row.min)}, ${sec(row.covered)}s on screen`);
});

const med = (xs: number[]) => {
  const v = [...xs].sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : 0;
};
const hist = [0, 0, 0, 0, 0];
for (const n of wordsPerChunk) hist[Math.min(n, 4)]++;
console.log(
  `[captions] ${totalChunks} chunks over ${rows.length} lines — words/chunk 1:${hist[1]} 2:${hist[2]} 3:${hist[3]} 4+:${hist[4]} ` +
    `(merged ${mergedChunks}), on screen ${sec(med(durations))}s median / ${sec(durations.length ? Math.min(...durations) : 0)}s shortest / ` +
    `${sec(durations.length ? Math.max(...durations) : 0)}s longest`,
);
if (failures.length) {
  console.error(`[captions] ${failures.length} failure(s)`);
  process.exit(1);
}
console.log(`[captions] ${id}: PASS — every chunk >= ${ms(CHUNKS_MIN_FRAMES)}, ${CHUNKS_MAX_WORDS} words (+${CHUNK_MERGE_SLACK} merged), inside its scene`);
