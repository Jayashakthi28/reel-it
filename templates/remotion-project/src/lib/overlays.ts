// Pure overlay geometry (no React): label cards and caption chunks. Shared by scene/comic.tsx and
// scripts/check-bounds.mts so the safe-zone claim is measured from the same math the renderer uses.
import { CAPTION, FPS, HEIGHT, LANGUAGE, SAFE, type CaptionStyle } from "./theme.ts";
import { stripTags } from "./timeline.ts";
import { clamp, visualLength } from "./util.ts";

export type { CaptionStyle };

export type Box = { x0: number; y0: number; x1: number; y1: number };
export const boxesOverlap = (a: Box, b: Box, pad = 0) => a.x0 < b.x1 + pad && b.x0 < a.x1 + pad && a.y0 < b.y1 + pad && b.y0 < a.y1 + pad;

// ------------------------------------------------------------------- label cards

export const LABEL_MAX_W = SAFE.right - SAFE.left - 30;
const LABEL_CHROME = 12 + 54 + 22 + 18; // border + horizontal padding + bullet + gap
const LABEL_MIN_FONT = 34;
const LABEL_SAFE_PAD = 8; // -2deg tilt + the 8px drop shadow
const LABEL_PAD_X = 10;
const LABEL_WIDTH_FACTOR = LANGUAGE.labelWidthFactor;

const wrapLabel = (text: string, fontSize: number, textW: number) => {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && visualLength(next) * LABEL_WIDTH_FACTOR * fontSize > textW) {
      lines.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines;
};

/** Longest word must fit the text column, or the card would overflow its clamped width. */
const labelWordsFit = (text: string, fontSize: number, textW: number) =>
  text
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => visualLength(w) * LABEL_WIDTH_FACTOR * fontSize <= textW);

export type LabelGeom = {
  fontSize: number;
  lines: string[];
  width: number;
  height: number;
  left: number;
  top: number;
  box: Box;
};

/**
 * Label card geometry, clamped into the safe zone.
 */
export const labelGeom = (text: string, top: number): LabelGeom => {
  const len = visualLength(text);
  const textW = LABEL_MAX_W - LABEL_CHROME;
  let fontSize = clamp(860 / Math.max(len, 6), 40, 58);
  while (fontSize > LABEL_MIN_FONT && !labelWordsFit(text, fontSize, textW)) fontSize -= 2;
  const lines = wrapLabel(text, fontSize, textW);
  const maxLine = Math.max(1, ...lines.map((l) => visualLength(l)));
  const width = Math.min(LABEL_MAX_W, Math.ceil(maxLine * LABEL_WIDTH_FACTOR * fontSize + LABEL_CHROME));
  const height = lines.length * fontSize * 1.35 + 28 + 12;
  const rightLimit = SAFE.right - width - LABEL_SAFE_PAD;
  const left = Math.max(SAFE.left, Math.min(SAFE.left + LABEL_PAD_X, rightLimit));
  return {
    fontSize,
    lines,
    width,
    height,
    left,
    top,
    box: { x0: left - 4, y0: top - 20, x1: left + width + LABEL_SAFE_PAD, y1: top + height + 24 },
  };
};

/**
 * Comic label geometry, kept for compact step cards.
 */
export const labelGeomLegacy = (text: string, top: number): LabelGeom => {
  const len = visualLength(text);
  const fontSize = clamp(860 / Math.max(len, 6), 40, 58);
  const textW = LABEL_MAX_W - 12 - 54 - 22 - 18;
  const lineCount = Math.max(1, Math.ceil((len * LABEL_WIDTH_FACTOR * fontSize) / textW));
  const width = Math.min(LABEL_MAX_W, len * LABEL_WIDTH_FACTOR * fontSize + 12 + 54 + 40);
  const height = lineCount * fontSize * 1.35 + 28 + 12;
  return {
    fontSize,
    lines: greedyWrap(text, fontSize, textW, LABEL_WIDTH_FACTOR),
    width,
    height,
    left: SAFE.left + 10,
    top,
    box: { x0: SAFE.left, y0: top - 20, x1: SAFE.left + 10 + width + 10, y1: top + height + 10 + 24 },
  };
};

// ------------------------------------------------------------------- captions

export type CaptionChunk = { lines: string[]; start: number; end: number; fontSize: number; widthFactor?: number; style?: CaptionStyle };
export type CaptionWord = { frame: number; w: string };

export type CaptionTimingOpts = {
  words?: CaptionWord[];
  spoken?: string;
  warn?: (m: string) => void;
};

export const CAPTION_FONT = 54;
const CAPTION_MIN_FONT = 34;
export const CAPTION_MAX_W = 780;
const CAPTION_WIDTH_FACTOR = LANGUAGE.widthFactor;
const CHUNK_LEAD_FRAMES = 2;
const CHUNK_MIN_FRAMES = 10;

const greedyWrap = (text: string, fontSize: number, maxW: number, factor: number) => {
  const maxEm = maxW / fontSize / factor;
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && visualLength(next) > maxEm) {
      lines.push(cur);
      cur = w;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  return lines;
};

const wrapWords = (text: string, fontSize: number) => greedyWrap(text, fontSize, CAPTION_MAX_W, CAPTION_WIDTH_FACTOR);

const LEGACY_CAPTION_MAX_W = 760;
const LEGACY_CAPTION_FACTOR = LANGUAGE.widthFactor;
const wrapWordsLegacy = (text: string, fontSize: number) => greedyWrap(text, fontSize, LEGACY_CAPTION_MAX_W, LEGACY_CAPTION_FACTOR);

const captionWordsFit = (text: string, fontSize: number) =>
  text
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => visualLength(w) * CAPTION_WIDTH_FACTOR * fontSize <= CAPTION_MAX_W);

const timeChunks = (
  texts: string[],
  fontSize: number,
  startFrame: number,
  speechFrames: number,
  endFrame: number,
  wrap: (text: string, fontSize: number) => string[] = wrapWords,
  weights?: number[],
  widthFactor: number = CAPTION_WIDTH_FACTOR,
): CaptionChunk[] => {
  const used = weights && weights.every((w) => w >= 0) && weights.some((w) => w > 0) ? weights : texts.map((t) => Math.max(1, visualLength(t)));
  const total = used.reduce((a, b) => a + b, 0);
  let t = startFrame;
  return texts.map((text, i) => {
    const d = (used[i] / total) * speechFrames;
    const chunk = {
      lines: wrap(text, fontSize),
      start: Math.round(t),
      end: i === texts.length - 1 ? endFrame : Math.round(t + d),
      fontSize,
      widthFactor,
    };
    t += d;
    return chunk;
  });
};

const speechKey = (text: string) => stripTags(text).replace(/[\p{P}\p{Z}\u200c\u200d]/gu, "").toLowerCase();
const keyLength = (text: string) => [...speechKey(text)].length;

const ALIGN_LOOKAHEAD = 4;
const PREFIX_MIN = 4;
const PREFIX_SHARE = 0.6;
const FUZZY_MIN_LEN = 6;
const FUZZY_MAX_EDIT_SHARE = 0.3;

const editDistance = (a: string[], b: string[]) => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
};

const wordMatch = (caption: string, spoken: string) => {
  if (!caption || !spoken) return 0;
  if (caption === spoken) return Infinity;
  const a = [...caption];
  const b = [...spoken];
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  if (n >= PREFIX_MIN && n >= PREFIX_SHARE * Math.min(a.length, b.length)) return n;
  if (Math.min(a.length, b.length) < FUZZY_MIN_LEN) return 0;
  const share = editDistance(a, b) / Math.max(a.length, b.length);
  return share <= FUZZY_MAX_EDIT_SHARE ? 1 + (1 - share) : 0;
};

/** Base characters with combining marks stripped for fuzzy ASR word matching. */
const skeletonKey = (t: string) => speechKey(t).normalize("NFD").replace(/\p{M}/gu, "");

const coverageMatch = (w: string, s: string) =>
  w.length > 0 &&
  s.length > 0 &&
  (w === s || (Math.min(w.length, s.length) >= 4 && editDistance([...w], [...s]) / Math.max(w.length, s.length) <= FUZZY_MAX_EDIT_SHARE));

const alignToWords = (chunks: string[], stream: string[]): number[] | null => {
  const ends: number[] = [];
  let spoken = 0;
  for (const w of stream) ends.push((spoken += keyLength(w)));
  let caption = 0;
  const starts = chunks.map((text) => {
    const at = caption;
    caption += keyLength(text);
    return at;
  });
  if (spoken === 0 || caption === 0) return null;
  const out: number[] = [];
  let wi = 0;
  let coveredTo = -1;
  for (let c = 0; c < chunks.length; c++) {
    while (wi < stream.length && ends[wi] <= starts[c]) wi++;
    while (wi <= coveredTo && wi < stream.length) wi++;
    const first = speechKey(chunks[c].split(/\s+/)[0] ?? "");
    let best = 0;
    let bestAt = -1;
    for (let j = wi; j < Math.min(stream.length, wi + ALIGN_LOOKAHEAD); j++) {
      const hit = wordMatch(first, speechKey(stream[j]));
      if (hit > best) {
        best = hit;
        bestAt = j;
        if (hit === Infinity) break;
      }
    }
    if (bestAt >= 0) wi = bestAt;
    if (out.length && wi <= out[out.length - 1]) wi = out[out.length - 1] + 1;
    if (wi >= stream.length) return null;
    out.push(wi);
    coveredTo = wi;
    let next = wi;
    const upTo = Math.min(stream.length, wi + ALIGN_LOOKAHEAD);
    for (const w of chunks[c].split(/\s+/).filter(Boolean).map(skeletonKey)) {
      let at = next;
      while (at < upTo && !coverageMatch(w, skeletonKey(stream[at]))) at++;
      if (at >= upTo) continue;
      coveredTo = at;
      next = at + 1;
    }
  }
  return out;
};

const timeChunksByWords = (
  texts: string[],
  fontSize: number,
  startFrame: number,
  endFrame: number,
  words: CaptionWord[],
): CaptionChunk[] | null => {
  const idx = alignToWords(texts, words.map((w) => w.w));
  if (!idx) return null;
  const onsets = idx.map((i) => words[i].frame);
  if (onsets.some((f, i) => !Number.isFinite(f) || (i > 0 && f < onsets[i - 1]))) return null;
  const n = texts.length;
  const floor = Math.round(startFrame);
  const starts: number[] = [];
  let cursor = floor;
  for (let c = 0; c < n; c++) {
    const room = endFrame - (n - c) * CHUNK_MIN_FRAMES;
    const want = Math.max(Math.round(onsets[c]) - CHUNK_LEAD_FRAMES, floor, cursor);
    const at = Math.min(want, Math.max(cursor, room));
    starts.push(at);
    cursor = at + CHUNK_MIN_FRAMES;
  }
  return texts.map((text, c) => ({
    lines: wrapWords(text, fontSize),
    start: starts[c],
    end: c === n - 1 ? Math.max(starts[c] + 1, endFrame) : starts[c + 1],
    fontSize,
    widthFactor: CAPTION_WIDTH_FACTOR,
  }));
};

const spokenWeights = (chunks: string[], stream: string[]): number[] | undefined => {
  const ends: number[] = [];
  let run = 0;
  for (const w of stream) ends.push((run += keyLength(w)));
  const idx = alignToWords(chunks, stream);
  if (!idx || run === 0) return undefined;
  const before = (i: number) => (i > 0 ? ends[i - 1] : 0);
  const spans = idx.map((first, c) => (c + 1 < idx.length ? ends[idx[c + 1] - 1] : run) - before(first));
  return spans.some((s) => s > 0) ? spans : undefined;
};

const CLAUSE_END = /[.,…!?;:]["'”’)]?$/;
const splitClauses = (text: string) => {
  const words = text.split(/\s+/).filter(Boolean);
  const clauses: string[] = [];
  let cur: string[] = [];
  for (const w of words) {
    cur.push(w);
    if (CLAUSE_END.test(w)) {
      clauses.push(cur.join(" "));
      cur = [];
    }
  }
  if (cur.length) clauses.push(cur.join(" "));
  return clauses;
};

const packClauses = (clauses: string[], fontSize: number, maxLines: number) => {
  const chunks: string[] = [];
  let cur: string[] = [];
  for (const c of clauses) {
    const trial = [...cur, c].join(" ");
    if (cur.length && wrapWords(trial, fontSize).length > maxLines) {
      chunks.push(cur.join(" "));
      cur = [c];
    } else cur.push(c);
  }
  if (cur.length) chunks.push(cur.join(" "));
  return chunks;
};

const splitChunk = (text: string, fontSize: number, maxLines: number): string[] => {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2 || wrapWords(text, fontSize).length <= maxLines) return [text];
  const total = visualLength(text);
  let best = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const diff = Math.abs(visualLength(words.slice(0, i).join(" ")) - total / 2);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return [words.slice(0, best).join(" "), words.slice(best).join(" ")];
};

type ChunkTimer = (chunks: string[], fontSize: number) => CaptionChunk[];

// ------------------------------------------------------------------- word chunks (optional style="chunks")

export const CHUNKS_MAX_WORDS = CAPTION.maxWords;
export const CHUNK_MERGE_SLACK = CAPTION.mergeSlack;
export const CHUNKS_MIN_FRAMES = Math.max(1, Math.round(CAPTION.minOnScreenSec * FPS));
export const CHUNK_FONT_MIN = CAPTION.fontMinPx;
export const CHUNK_FONT_MAX = CAPTION.fontMaxPx;
export const CHUNK_MAX_LINES = CAPTION.maxLines;
export const CHUNK_BAND = CAPTION.band;
export const CHUNK_MAX_W = SAFE.right - SAFE.left;
const CHUNK_WIDTH_FACTOR = LANGUAGE.widthFactor;
const CHUNK_SPEAKER_BIAS = CAPTION.speakerBias;
const CHUNK_SPEAKER_BIAS_MAX = CAPTION.speakerBiasMaxPx;

const bareWord = (w: string) => w.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "").toLowerCase();
const danglingCost = (w: string) => LANGUAGE.danglingWords.get(bareWord(w)) ?? 0;
const wordsOf = (text: string) => text.split(/\s+/).filter(Boolean);

const PLAN = {
  shortPerFrame: 10,
  overflowPerWord: 26,
  cut: 5,
  punct: -9,
  group: 3,
};

const wrapChunk = (text: string, fontSize: number): string[] => {
  const maxEm = CHUNK_MAX_W / (fontSize * CHUNK_WIDTH_FACTOR);
  if (visualLength(text) <= maxEm) return [text];
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length < 2) return [text];
  let best: { lines: string[]; maxLen: number } | null = null;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const maxLen = Math.max(visualLength(a), visualLength(b));
    if (!best || maxLen < best.maxLen) best = { lines: [a, b], maxLen };
  }
  return best!.lines;
};

export const fitChunkFont = (text: string): { fontSize: number; lines: string[]; fits: boolean } => {
  const lineFits = (line: string, fontSize: number) => visualLength(line) * CHUNK_WIDTH_FACTOR * fontSize <= CHUNK_MAX_W;
  for (let fontSize = CHUNK_FONT_MAX; fontSize >= CHUNK_FONT_MIN; fontSize -= 2) {
    const lines = wrapChunk(text, fontSize);
    if (lines.length <= CHUNK_MAX_LINES && lines.every((l) => lineFits(l, fontSize))) return { fontSize, lines, fits: true };
  }
  const lines = wrapChunk(text, CHUNK_FONT_MIN);
  return {
    fontSize: CHUNK_FONT_MIN,
    lines: lines.slice(0, CHUNK_MAX_LINES),
    fits: lines.length <= CHUNK_MAX_LINES && lines.every((l) => lineFits(l, CHUNK_FONT_MIN)),
  };
};

const chunkFits = (text: string) => fitChunkFont(text).fits;

export const planGroups = (words: string[], onsets: number[], startFrame: number, endFrame: number, maxWords: number): number[][] => {
  const n = words.length;
  const at = (k: number) => (k < n ? Math.max(startFrame, Math.min(endFrame - 1, Math.round(onsets[k]))) : endFrame);
  const best = new Array<number>(n + 1).fill(Infinity);
  const prev = new Array<number>(n + 1).fill(-1);
  best[0] = 0;
  for (let j = 1; j <= n; j++) {
    for (let len = Math.min(maxWords, j); len >= 1; len--) {
      const i = j - len;
      if (best[i] === Infinity) continue;
      const text = words.slice(i, j).join(" ");
      if (!chunkFits(text)) continue;
      let cost = best[i] + PLAN.group;
      const dur = at(j) - at(i);
      if (dur < CHUNKS_MIN_FRAMES) cost += (CHUNKS_MIN_FRAMES - dur) * PLAN.shortPerFrame;
      const last = words[j - 1];
      if (CLAUSE_END.test(last)) cost += PLAN.punct;
      else if (j < n) cost += PLAN.cut;
      if (j < n) {
        const dangle = danglingCost(last);
        if (dangle) cost += dangle;
      }
      if (len > CHUNKS_MAX_WORDS) cost += (len - CHUNKS_MAX_WORDS) * PLAN.overflowPerWord;
      if (cost < best[j]) {
        best[j] = cost;
        prev[j] = i;
      }
    }
  }
  if (best[n] === Infinity) {
    const out: number[][] = [];
    for (let i = 0; i < n; i += CHUNKS_MAX_WORDS) out.push(words.slice(i, i + CHUNKS_MAX_WORDS).map((_, k) => i + k));
    return out;
  }
  const cuts: number[] = [];
  for (let j = n; j > 0; j = prev[j]) cuts.push(prev[j]);
  cuts.reverse();
  const groups: number[][] = [];
  for (let k = 0; k < cuts.length; k++) groups.push(Array.from({ length: (k + 1 < cuts.length ? cuts[k + 1] : n) - cuts[k] }, (_, d) => cuts[k] + d));
  return groups;
};

export const estimateWordOnsets = (words: string[], startFrame: number, endFrame: number, spoken: CaptionWord[] | null): number[] => {
  const span = Math.max(1, endFrame - startFrame);
  const cum: number[] = [];
  let run = 0;
  for (const w of words) cum.push((run += Math.max(1, visualLength(w))));
  const total = run;
  const prop = () => cum.map((c, i) => startFrame + ((c - (cum[i] - Math.max(1, visualLength(words[i])))) / total) * span);
  if (!spoken || spoken.length < 2) return prop();
  const spokenCum: number[] = [];
  let srun = 0;
  for (const w of spoken) spokenCum.push((srun += Math.max(1, visualLength(w.w))));
  const spokenTotal = srun;
  if (spokenTotal <= 0) return prop();
  const timeAt = (charPos: number) => {
    const target = (charPos / total) * spokenTotal;
    let j = 0;
    while (j + 1 < spoken.length && spokenCum[j] < target) j++;
    const from = j > 0 ? spokenCum[j - 1] : 0;
    const len = Math.max(1, spokenCum[j] - from);
    const frac = clamp((target - from) / len, 0, 1);
    const t0 = spoken[j].frame;
    const t1 = j + 1 < spoken.length ? spoken[j + 1].frame : Math.max(t0 + 1, endFrame);
    return clamp(t0 + frac * (t1 - t0), startFrame, endFrame - 1);
  };
  let prev = startFrame;
  return cum.map((c, i) => {
    const at = Math.max(prev, timeAt(c - Math.max(1, visualLength(words[i])) / 2));
    prev = at;
    return at;
  });
};

export const timeWordChunks = (
  texts: string[],
  startFrame: number,
  endFrame: number,
  words: CaptionWord[],
): CaptionChunk[] | null => {
  const idx = alignToWords(texts, words.map((w) => w.w));
  if (!idx) return null;
  const onsets = idx.map((i) => words[i].frame);
  if (onsets.some((f, i) => !Number.isFinite(f) || (i > 0 && f < onsets[i - 1]))) return null;
  const floor = Math.round(startFrame);
  const starts: number[] = [];
  let cursor = floor;
  for (let c = 0; c < texts.length; c++) {
    const want = Math.max(Math.round(onsets[c]) - CHUNK_LEAD_FRAMES, floor, cursor);
    starts.push(Math.min(want, Math.max(cursor, endFrame - (texts.length - c))));
    cursor = starts[c] + 1;
  }
  return fromTexts(texts, starts, endFrame);
};

export const timeProportionalChunks = (
  texts: string[],
  startFrame: number,
  speechFrames: number,
  endFrame: number,
): CaptionChunk[] => {
  const used = texts.map((t) => Math.max(1, visualLength(t)));
  const total = used.reduce((a, b) => a + b, 0);
  const floor = Math.round(startFrame);
  let t = floor;
  const starts = texts.map((_, i) => {
    const at = Math.max(floor, Math.round(t));
    t += (used[i] / total) * speechFrames;
    return at;
  });
  return fromTexts(texts, starts, endFrame);
};

const fromTexts = (texts: string[], starts: number[], endFrame: number): CaptionChunk[] => {
  const floor = Math.round(starts[0] ?? 0);
  let cursor = floor;
  const ordered = starts.map((s) => {
    const at = Math.max(floor, cursor, Math.min(Math.round(s), Math.max(floor, endFrame - 1)));
    cursor = at + 1;
    return at;
  });
  return texts.map((text, i) => {
    const { fontSize, lines } = fitChunkFont(text);
    return {
      lines,
      start: ordered[i],
      end: i === texts.length - 1 ? Math.max(ordered[i] + 1, endFrame) : ordered[i + 1],
      fontSize,
      widthFactor: CHUNK_WIDTH_FACTOR,
      style: "chunks" as const,
    };
  });
};

const stretchToFloor = (chunks: CaptionChunk[], endFrame: number): CaptionChunk[] => {
  if (chunks.length < 2) return chunks;
  const original = chunks.map((c) => c.start);
  const starts = [...original];
  for (let i = 0; i + 1 < starts.length; i++) starts[i + 1] = Math.max(starts[i + 1], starts[i] + CHUNKS_MIN_FRAMES);
  if (starts[starts.length - 1] > endFrame - 1) return chunks;
  if (starts.every((s, i) => s === original[i])) return chunks;
  return fromTexts(chunks.map((c) => c.lines.join(" ")), starts, endFrame);
};

const timeTexts = (
  texts: string[],
  startFrame: number,
  speechFrames: number,
  endFrame: number,
  words: CaptionWord[] | null,
): { chunks: CaptionChunk[]; onWords: boolean } => {
  const timed = words ? timeWordChunks(texts, startFrame, endFrame, words) : null;
  return timed
    ? { chunks: timed, onWords: true }
    : { chunks: timeProportionalChunks(texts, startFrame, speechFrames, endFrame), onWords: false };
};

const wordAwareChunks = (
  text: string,
  startFrame: number,
  speechFrames: number,
  endFrame: number,
  words: CaptionWord[] | null,
  spoken: CaptionWord[] | null,
  warn?: (m: string) => void,
): CaptionChunk[] => {
  const captionWords = wordsOf(text);
  if (!captionWords.length) return [];
  const onsets = estimateWordOnsets(captionWords, startFrame, endFrame, spoken && spoken.length ? spoken : null);
  let texts = planGroups(captionWords, onsets, startFrame, endFrame, CHUNKS_MAX_WORDS).map((g) => g.map((k) => captionWords[k]).join(" "));
  let timed = timeTexts(texts, startFrame, speechFrames, endFrame, words);
  let chunks = timed.chunks;
  for (let guard = 0; guard < 24; guard++) {
    const short = chunks.findIndex((c) => c.end - c.start < CHUNKS_MIN_FRAMES);
    if (short < 0) break;
    const tries = [short + 1, short - 1].filter((k) => k >= 0 && k < texts.length);
    let merged: string[] | null = null;
    for (const k of tries) {
      const lo = Math.min(k, short);
      const joined = `${texts[lo]} ${texts[lo + 1]}`;
      if (wordsOf(joined).length > CHUNKS_MAX_WORDS + CHUNK_MERGE_SLACK || !chunkFits(joined)) continue;
      merged = [...texts.slice(0, lo), joined, ...texts.slice(lo + 2)];
      break;
    }
    if (!merged) break;
    texts = merged;
    timed = timeTexts(texts, startFrame, speechFrames, endFrame, words);
    chunks = timed.chunks;
  }
  chunks = stretchToFloor(chunks, endFrame);
  const shortest = chunks.slice(0, -1).reduce((m, c) => Math.min(m, c.end - c.start), Infinity);
  if (shortest < CHUNKS_MIN_FRAMES) {
    warn?.(`caption chunk under ${(CHUNKS_MIN_FRAMES / FPS).toFixed(2)}s (${shortest} frames) after every repair`);
  }
  if (words && !timed.onWords) warn?.("caption/word alignment failed -> proportional chunk timing");
  return chunks;
};

export type Rect = { left: number; top: number; width: number; height: number };

export type CaptionChunkGeom = {
  left: number;
  top: number;
  width: number;
  height: number;
  lines: string[];
  fontSize: number;
  accent: Rect | null;
  outer: Rect;
};

export const captionChunkGeom = (chunk: CaptionChunk, speakerX?: number | null, opts?: { accent?: boolean }): CaptionChunkGeom => {
  const bar = CAPTION.accentBar;
  const lineH = chunk.fontSize * 1.28;
  const height = chunk.lines.length * lineH;
  const width = Math.min(
    CHUNK_MAX_W,
    Math.ceil(Math.max(1, ...chunk.lines.map((l) => visualLength(l) * (chunk.widthFactor ?? CHUNK_WIDTH_FACTOR) * chunk.fontSize))),
  );
  const withAccent = opts?.accent !== false;
  const accentH = withAccent ? bar.gap + bar.height + bar.shadow : 0;
  const blockH = height + accentH;
  const bandTop = CHUNK_BAND.top * HEIGHT;
  const bandBottom = CHUNK_BAND.bottom * HEIGHT;
  const topMin = Math.max(SAFE.top, bandTop);
  const topMax = Math.max(topMin, Math.min(SAFE.bottom, bandBottom) - blockH);
  const centreY = ((CHUNK_BAND.top + CHUNK_BAND.bottom) / 2) * HEIGHT;
  const top = Math.round(clamp(centreY - blockH / 2, topMin, topMax));
  let cx = SAFE.left + (SAFE.right - SAFE.left) / 2;
  if (typeof speakerX === "number" && Number.isFinite(speakerX)) {
    cx += clamp((speakerX - cx) * CHUNK_SPEAKER_BIAS, -CHUNK_SPEAKER_BIAS_MAX, CHUNK_SPEAKER_BIAS_MAX);
  }
  const half = width / 2;
  cx = clamp(cx, SAFE.left + half, SAFE.right - half);
  const left = Math.round(cx - width / 2);
  const barW = Math.round(Math.min(bar.maxWidth, Math.max(bar.minWidth, width * 0.28)));
  return {
    left,
    top,
    width,
    height,
    lines: chunk.lines,
    fontSize: chunk.fontSize,
    accent: withAccent ? { left: left + Math.round((width - barW) / 2), top: top + height + bar.gap, width: barW, height: bar.height + bar.shadow } : null,
    outer: { left, top, width, height: blockH },
  };
};

const widthAwareChunks = (text: string, time: ChunkTimer): CaptionChunk[] => {
  const clauses = splitClauses(text);
  for (let fontSize = CAPTION_FONT; fontSize >= CAPTION_MIN_FONT; fontSize -= 2) {
    let chunks = packClauses(clauses, fontSize, 2);
    for (let guard = 0; guard < 3 && chunks.length < 3; guard++) {
      const i = chunks.findIndex((c) => wrapWords(c, fontSize).length > 2 || !captionWordsFit(c, fontSize));
      if (i < 0) break;
      const parts = splitChunk(chunks[i], fontSize, 2);
      if (parts.length < 2) break;
      chunks = [...chunks.slice(0, i), ...parts, ...chunks.slice(i + 1)];
    }
    if (
      chunks.length <= 3 &&
      chunks.every((c) => wrapWords(c, fontSize).length <= 2 && captionWordsFit(c, fontSize))
    ) {
      return time(chunks, fontSize);
    }
  }
  const chunks = packClauses(clauses, CAPTION_MIN_FONT, 3);
  while (chunks.length > 3) chunks[chunks.length - 2] += ` ${chunks.pop()}`;
  return time(chunks, CAPTION_MIN_FONT);
};

export const chunkCaption = (
  text: string,
  startFrame: number,
  speechFrames: number,
  endFrame: number,
  widthAware = false,
  opts?: CaptionTimingOpts,
  style: CaptionStyle = "bubble",
): CaptionChunk[] => {
  if (style === "chunks") {
    const words = opts?.words?.length ? opts.words : null;
    return wordAwareChunks(text, startFrame, speechFrames, endFrame, words, words ?? [], opts?.warn);
  }
  if (!widthAware) {
    const legacyLines = wrapWordsLegacy(text, CAPTION_FONT);
    if (legacyLines.length <= 2) return timeChunks([text], CAPTION_FONT, startFrame, speechFrames, endFrame, wrapWordsLegacy, undefined, LEGACY_CAPTION_FACTOR);
    if (legacyLines.length <= 4) {
      const groups: string[][] = [];
      for (let i = 0; i < legacyLines.length; i += 2) groups.push(legacyLines.slice(i, i + 2));
      return timeChunks(groups.map((g) => g.join(" ")), CAPTION_FONT, startFrame, speechFrames, endFrame, wrapWordsLegacy, undefined, LEGACY_CAPTION_FACTOR);
    }
  }
  const words = opts?.words?.length ? opts.words : null;
  const stream = words ? words.map((w) => w.w) : (opts?.spoken ?? "").split(/\s+/).filter(Boolean);
  let byWords = words !== null;
  let warned = false;
  const time: ChunkTimer = (chunks, fontSize) => {
    if (chunks.length === 0) return [];
    if (byWords && words) {
      const timed = timeChunksByWords(chunks, fontSize, startFrame, endFrame, words);
      if (timed) return timed;
      byWords = false;
      if (!warned) {
        warned = true;
        opts?.warn?.("caption/word alignment failed -> proportional caption timing");
      }
    }
    return timeChunks(chunks, fontSize, startFrame, speechFrames, endFrame, wrapWords, spokenWeights(chunks, stream));
  };
  return widthAwareChunks(text, time);
};

export const captionChunkBounds = (chunk: CaptionChunk) => {
  const maxLineEm = Math.max(1, ...chunk.lines.map((l) => visualLength(l)));
  const halfText = (maxLineEm * (chunk.widthFactor ?? CAPTION_WIDTH_FACTOR) * chunk.fontSize) / 2;
  const height = chunk.lines.length * chunk.fontSize * 1.36 + 22 + 26 + 14;
  const bottom = SAFE.bottom - 6;
  return {
    bubbleLeft: SAFE.left,
    bubbleRight: SAFE.right,
    textLeft: 540 - halfText,
    textRight: 540 + halfText,
    top: bottom - height,
    bottom,
  };
};

// ------------------------------------------------------------------- hook burst (pure geometry)
// Moved out of scene/comic.tsx (2026-12-12) so the layout pass and the overlap gate can measure the
// starburst without a bundler. Borderless ink/text metrics only; the component reads this geometry.

export const burstWrap = (text: string) => {
  const lenOf = (s: string) => visualLength(s) * 1.1;
  const totalLen = lenOf(text);
  const font1 = clamp(560 / Math.max(totalLen, 3), 34, 96);
  const words = text.split(/\s+/).filter(Boolean);
  if (font1 >= 48 || words.length < 2) return { lines: [text], fontSize: font1, textW: totalLen * font1 };
  let best: { lines: [string, string]; maxLen: number } | null = null;
  for (let i = 1; i < words.length; i++) {
    const a = words.slice(0, i).join(" ");
    const b = words.slice(i).join(" ");
    const maxLen = Math.max(lenOf(a), lenOf(b));
    if (!best || maxLen < best.maxLen) best = { lines: [a, b], maxLen };
  }
  const fontSize = clamp(660 / Math.max(best!.maxLen, 3), 40, 64);
  return { lines: best!.lines, fontSize, textW: best!.maxLen * fontSize };
};

/** Where a burst with this text ends up (size from text length, clamped into the safe zone, below `minTop`). */
export const burstGeom = (text: string, cx0: number, cy0: number, minTop: number) => {
  const { lines, fontSize, textW } = burstWrap(text);
  const rx = textW / 2 + 70;
  const ry = lines.length > 1 ? fontSize * 0.65 * lines.length + 12 : Math.max(rx * 0.55, fontSize * 1.4);
  const cx = clamp(cx0, SAFE.left + rx * 0.82, SAFE.right - rx * 0.82);
  const cy = Math.max(cy0, minTop + ry * 0.9);
  return { cx, cy, rx, ry, fontSize, lines, box: { x0: cx - rx * 1.05, y0: cy - ry * 1.05, x1: cx + rx * 1.05, y1: cy + ry * 1.05 } as Box };
};

/**
 * The top badge's painted box (src/scene/comic.tsx SeriesTag: a centred pill/card). Approximated from
 * the same font sizes and paddings the component uses, with the burst's measured 1.6× advance
 * factor, so the overlap gate can keep prop callouts out from under it.
 */
export const seriesTagGeom = (text: string, sub: string | null | undefined): Box => {
  const serial = !!sub;
  const fontSize = serial ? 34 : 30;
  const width = Math.min(SAFE.right - SAFE.left, Math.ceil(visualLength(text) * 1.6 * fontSize) + (serial ? 60 : 48) + (serial ? 12 : 6) + 10);
  const height = (serial ? 34 * 1.25 + 30 * 1.15 + 26 : 30 * 1.3 + 20) + 12;
  const top = SAFE.top + (serial ? 12 : 4);
  return { x0: 540 - width / 2, x1: 540 + width / 2, y0: top, y1: top + height };
};

// ------------------------------------------------------- prop callout discs vs lettering (2026-12-12)
// The note card ("highlight" paper) is drawn ON TOP of the round prop
// insets, hiding part of the prop. The card is fixed at the top of the frame while the discs live in
// the camera-zoomed world, so the renderer needs a placement pass that keeps the two apart in SCREEN
// space (see src/lib/layout.ts) and a gate that measures it (scripts/check-overlap.mts).

/** A circular callout panel (the prop inset / disc) in frame px. */
export type PropDisc = { cx: number; cy: number; r: number };

/** Painted bounds of a callout disc: the circle plus its ink ring and its hard drop shadow. */
export const discBounds = (d: PropDisc, pad = 0): Box => ({
  x0: d.cx - d.r - pad,
  x1: d.cx + d.r + pad,
  y0: d.cy - d.r - pad,
  y1: d.cy + d.r + pad,
});

/** Gap kept between a text box and a callout disc. */
export const DISC_TEXT_PAD = 18;
/** A disc below this radius stops reading as a window onto the prop. */
export const DISC_MIN_R = 96;
/** Bottom limit on the shrink, in case the free band is even shorter than DISC_MIN_R allows. */
export const DISC_MIN_SCALE = 0.45;

/**
 * Move (or, when there is no room, shrink) a row of callout discs so it never touches `obstacle`:
 * first slide the whole row down by the least amount that clears the box, and only when the row
 * would then fall past `floor` shrink it into the free band directly under the box. Returns the
 * input untouched when nothing intersects, so scenes that already fit keep today's placement.
 *
 * `floor` is the lowest y a disc may reach (the characters' heads): props stay above the cast.
 */
export const clearDiscsOfBox = (
  discs: PropDisc[],
  obstacle: Box | null,
  floor: number,
  opts: { pad?: number; minR?: number; minScale?: number; shrink?: boolean } = {},
): PropDisc[] => {
  if (!obstacle || !discs.length) return discs;
  const pad = opts.pad ?? DISC_TEXT_PAD;
  if (!discs.some((d) => boxesOverlap(discBounds(d), obstacle, pad))) return discs;
  const top = obstacle.y1 + pad; // the row's new top: just under the text box
  const rMax = Math.max(...discs.map((d) => d.r));
  const slide = top - Math.min(...discs.map((d) => d.cy - d.r));
  if (slide > 0 && discs.every((d) => d.cy + d.r + slide <= floor)) return discs.map((d) => ({ ...d, cy: d.cy + slide }));
  if (opts.shrink === false) return discs;
  const band = Math.max(0, floor - top);
  const k = clamp(band / (2 * rMax), opts.minScale ?? DISC_MIN_SCALE, 1);
  const minR = opts.minR ?? DISC_MIN_R;
  const rTop = Math.max(minR, Math.round(rMax * k));
  return discs.map((d) => ({ ...d, cy: top + rTop, r: Math.max(minR, Math.round(d.r * k)) }));
};
