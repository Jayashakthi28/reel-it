// Real font measurement for the layout gates: downloads the exact font file
// the renderer loads from Google Fonts (TTF or WOFF), parses its cmap + hmtx
// tables, and sums real glyph advances. No heuristic width factors: a caption
// that the real font cannot fit in its box fails the gate, whoever wrote it.
//
// Kerning and shaping substitutions are not applied (advances only), so the
// gate adds its own safety margin on top of the measured width; the numbers
// stay honest and reproducible offline once the font is cached under the OS
// temp dir (override with REEL_IT_FONT_CACHE). Set REEL_IT_FONT_OFFLINE=1 to
// require a warm cache and never touch the network.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";

export type FontMeasurer = {
  family: string;
  weight: number;
  /** Width of `text` in px at `size` px, from real TTF advances. */
  measure: (text: string, size: number) => number;
  /** Where the advances came from (cache path or fresh download). */
  source: string;
};

const FONT_CACHE = process.env.REEL_IT_FONT_CACHE || join(tmpdir(), "reel-it-fonts");

const safeName = (s: string) => s.replace(/[^A-Za-z0-9]+/g, "-").toLowerCase();
const cachePathFor = (family: string, weight: number) => join(FONT_CACHE, `${safeName(family)}-${weight}.font`);

/** Old-browser UAs make the CSS API return TTF/WOFF (not woff2 subsets). */
const UAS = [
  "Mozilla/5.0 (X11; U; Linux i686; en-US) AppleWebKit/534.16 (KHTML, like Gecko) Chrome/10.0.648.204 Safari/534.16",
  "Mozilla/5.0 (compatible; MSIE 9.0; Windows NT 6.1; Trident/5.0)",
];

const fetchTtfUrl = async (family: string, weight: number): Promise<string> => {
  const cssUrl = `https://fonts.googleapis.com/css2?family=${encodeURIComponent(family)}:wght@${weight}&display=swap`;
  let lastError = "";
  for (const ua of UAS) {
    try {
      const res = await fetch(cssUrl, { headers: { "User-Agent": ua } });
      if (!res.ok) {
        lastError = `HTTP ${res.status}`;
        continue;
      }
      const css = await res.text();
      const urls = [...css.matchAll(/url\((https:[^)]+)\)/g)].map((m) => m[1]);
      const ttf = urls.find((u) => u.endsWith(".ttf") || u.endsWith(".woff")) ?? urls[0];
      if (ttf) return ttf;
      lastError = "CSS held no font url";
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
    }
  }
  throw new Error(`measure-text: cannot fetch ${family} ${weight} from Google Fonts (${lastError})`);
};

type FontTables = {
  unitsPerEm: number;
  advances: Uint16Array;
  numGlyphs: number;
  glyphFor: (cp: number) => number;
};

const u16 = (b: Buffer, o: number) => b.readUInt16BE(o);
const i16 = (b: Buffer, o: number) => b.readInt16BE(o);
const u32 = (b: Buffer, o: number) => b.readUInt32BE(o);

/** WOFF container -> plain SFNT buffer (zlib-inflated tables), so one parser serves both. */
const woffToSfnt = (buf: Buffer): Buffer => {
  const numTables = u16(buf, 12);
  const flavor = u32(buf, 4);
  const parts: { tag: string; data: Buffer }[] = [];
  for (let i = 0; i < numTables; i++) {
    const at = 44 + i * 20;
    const tag = buf.toString("ascii", at, at + 4);
    const off = u32(buf, at + 4);
    const compLen = u32(buf, at + 8);
    const origLen = u32(buf, at + 12);
    const raw = buf.subarray(off, off + compLen);
    parts.push({ tag, data: compLen < origLen ? inflateSync(raw) : Buffer.from(raw) });
  }
  const headSize = 12 + numTables * 16;
  const totalSfnt = parts.reduce((n, p) => n + p.data.length, 0) + headSize;
  const out = Buffer.alloc(totalSfnt);
  out.writeUInt32BE(flavor, 0);
  out.writeUInt16BE(numTables, 4);
  let cursor = headSize;
  parts.forEach((p, i) => {
    const at = 12 + i * 16;
    out.write(p.tag, at, 4, "ascii");
    out.writeUInt32BE(0, at + 4);
    out.writeUInt32BE(cursor, at + 8);
    out.writeUInt32BE(p.data.length, at + 12);
    p.data.copy(out, cursor);
    cursor += p.data.length;
  });
  return out;
};

const parseTtf = (input: Buffer): FontTables => {
  if (input.length < 12) throw new Error("measure-text: font file too small");
  const magic = input.toString("ascii", 0, 4);
  if (magic === "wOF2") throw new Error("measure-text: got woff2 (WOFF/TTF expected; the CSS fetch UA list may need an older entry)");
  const buf = magic === "wOFF" ? woffToSfnt(input) : input;
  const numTables = u16(buf, 4);
  const tables = new Map<string, { off: number; len: number }>();
  for (let i = 0; i < numTables; i++) {
    const at = 12 + i * 16;
    const tag = buf.toString("ascii", at, at + 4);
    tables.set(tag, { off: u32(buf, at + 8), len: u32(buf, at + 12) });
  }
  const need = (...tags: string[]) => {
    for (const tag of tags) if (!tables.has(tag)) throw new Error(`measure-text: missing ${tag} table (not a plain TTF?)`);
  };
  need("head", "maxp", "hhea", "hmtx", "cmap");
  const head = tables.get("head")!.off;
  const unitsPerEm = u16(buf, head + 18);
  const numGlyphs = u16(buf, tables.get("maxp")!.off + 4);
  const numH = u16(buf, tables.get("hhea")!.off + 34);
  const hmtxOff = tables.get("hmtx")!.off;
  const advances = new Uint16Array(numGlyphs);
  for (let g = 0; g < numGlyphs; g++) advances[g] = u16(buf, hmtxOff + Math.min(g, numH - 1) * 4);

  // Pick the widest cmap subtable we can read: format 12 preferred, else 4.
  const cmapOff = tables.get("cmap")!.off;
  const nSub = u16(buf, cmapOff + 2);
  let fmt12 = -1;
  let fmt4 = -1;
  for (let i = 0; i < nSub; i++) {
    const at = cmapOff + 4 + i * 8;
    const off = cmapOff + u32(buf, at + 4);
    const format = u16(buf, off);
    if (format === 12 && fmt12 < 0) fmt12 = off;
    if (format === 4 && fmt4 < 0) fmt4 = off;
  }
  let glyphFor: (cp: number) => number;
  if (fmt12 >= 0) {
    const nGroups = u32(buf, fmt12 + 12);
    glyphFor = (cp) => {
      let lo = 0;
      let hi = nGroups - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        const at = fmt12 + 16 + mid * 12;
        const start = u32(buf, at);
        const end = u32(buf, at + 4);
        if (cp < start) hi = mid - 1;
        else if (cp > end) lo = mid + 1;
        else return u32(buf, at + 8) + (cp - start);
      }
      return 0;
    };
  } else if (fmt4 >= 0) {
    const segCount = u16(buf, fmt4 + 6) / 2;
    const endOff = fmt4 + 14;
    const startOff = endOff + 2 * segCount + 2;
    const deltaOff = startOff + 2 * segCount;
    const rangeOff = deltaOff + 2 * segCount;
    glyphFor = (cp) => {
      if (cp > 0xffff) return 0;
      for (let s = 0; s < segCount; s++) {
        const end = u16(buf, endOff + s * 2);
        if (cp > end) continue;
        const start = u16(buf, startOff + s * 2);
        if (cp < start) return 0;
        const delta = i16(buf, deltaOff + s * 2);
        const ro = u16(buf, rangeOff + s * 2);
        if (ro === 0) return (cp + delta) & 0xffff;
        const glyphIndexOff = rangeOff + s * 2 + ro + (cp - start) * 2;
        const gid = u16(buf, glyphIndexOff);
        return gid ? (gid + delta) & 0xffff : 0;
      }
      return 0;
    };
  } else {
    throw new Error("measure-text: no format 4/12 cmap subtable (unsupported font)");
  }
  return { unitsPerEm, advances, numGlyphs, glyphFor };
};

/** Load (or download + cache) one family/weight and return its advance measurer. */
export const loadFontMeasurer = async (family: string, weight: number): Promise<FontMeasurer> => {
  const path = cachePathFor(family, weight);
  let buf: Buffer;
  let source: string;
  if (existsSync(path)) {
    buf = readFileSync(path);
    source = path;
  } else {
    if (process.env.REEL_IT_FONT_OFFLINE === "1")
      throw new Error(`measure-text: ${path} is not cached and REEL_IT_FONT_OFFLINE=1 (run once with network, or unset it)`);
    const url = await fetchTtfUrl(family, weight);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`measure-text: download of ${url} failed with HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
    mkdirSync(FONT_CACHE, { recursive: true });
    writeFileSync(path, buf);
    source = url;
  }
  const font = parseTtf(buf);
  const measure = (text: string, size: number) => {
    let units = 0;
    for (const ch of text) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp === 0x200c || cp === 0x200d) continue;
      const gid = Math.min(font.glyphFor(cp), font.numGlyphs - 1);
      units += font.advances[gid] ?? 0;
    }
    return (units / font.unitsPerEm) * size;
  };
  return { family, weight, measure, source };
};
