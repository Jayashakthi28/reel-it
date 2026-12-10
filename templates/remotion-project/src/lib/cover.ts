/**
 * Pure cover geometry, layout, and contrast calculations (no React imports).
 * Shared by src/Cover.tsx and scripts/check-cover.mts so gate checks match rendered pixels.
 */
import defaultCoverThemeJson from "../../theme/cover.json" with { type: "json" };
import type { Box } from "./overlays.ts";
import { boxesOverlap } from "./overlays.ts";
import { seriesTitleText, type ReelScript } from "./schema.ts";
import {
  BACKGROUNDS,
  BG_ACCENT,
  BRAND,
  C,
  CHARACTER_IDS,
  CHARACTERS,
  HEIGHT,
  LANGUAGE,
  PROPS,
  WIDTH,
} from "./theme.ts";
import { clamp, visualLength } from "./util.ts";

export { boxesOverlap };
export type { Box };

export type Rect = { x: number; y: number; width: number; height: number };

export const COVER_LAYOUTS = ["top-hook", "bottom-hook", "hero-left", "hero-right"] as const;
export type CoverLayout = (typeof COVER_LAYOUTS)[number];

export type CoverThemeConfig = {
  version: number;
  canvas: {
    width: number;
    height: number;
    grid4x5: Rect;
    grid1x1: Rect;
    safeMarginX: number;
    safeMarginY: number;
  };
  fonts: {
    hook: { family: string; weight: number; minPx: number; maxPx: number; lineHeight: number };
    eyebrow: { family: string; weight: number; sizePx: number; lineHeight: number };
  };
  colors: {
    background: string;
    backing: string;
    text: string;
    accent: string;
    eyebrowBg: string;
    eyebrowText: string;
    border: string;
    burst: string;
  };
  layout: {
    defaultMode: CoverLayout;
    maxHookWords: number;
    minContrastRatio: number;
    minGlyphPx: number;
    maxFileBytes: number;
    showWatermark: boolean;
    showPropDisc: boolean;
    preferredPoses: string[];
  };
  defaults: {
    characters: Record<string, { pose?: string; scale?: number }>;
  };
};

export type CoverCharSpec = {
  id: string;
  pose?: string;
  scale?: number;
};

export type CoverBrief = {
  version?: number;
  reelId?: string;
  hookText: string;
  eyebrow?: string | null;
  layout?: CoverLayout;
  characters?: CoverCharSpec[];
  prop?: string | null;
  burst?: string | null;
  background?: {
    mode?: "theme" | "reel-frame";
    id?: string;
    frameSrc?: string | null;
    frameTimeSec?: number | null;
    scrimOpacity?: number;
  };
  paletteOverride?: Partial<CoverThemeConfig["colors"]>;
  faceBoxes?: Box[];
  // Generator record (ignored by the renderer): the 3 scored variants and
  // the pick the hookText above came from. See skills/cover-designer.
  selectedVariantId?: string;
  learnNewAnchor?: string;
  variants?: Array<Record<string, unknown>>;
};

export type CoverProps = {
  reelId: string;
  brief?: CoverBrief;
  coverTheme?: CoverThemeConfig;
  debugGrid?: boolean;
  resolved?: ResolvedCover;
};

export type ResolvedCoverChar = {
  id: string;
  pose: string;
  x: number;
  feetY: number;
  scale: number;
  lookAt: number;
  faceBox: Box;
};

export type ResolvedCover = {
  reelId: string;
  hookText: string;
  hookWords: number;
  eyebrow: string | null;
  layout: CoverLayout;
  backgroundId: string;
  backgroundMode: "theme" | "reel-frame";
  frameSrc: string | null;
  frameScrimOpacity: number;
  accentColor: string;
  colors: CoverThemeConfig["colors"];
  coverTheme: CoverThemeConfig;
  hookGeom: {
    lines: string[];
    fontSize: number;
    lineHeight: number;
    width: number;
    height: number;
    padX: number;
    padY: number;
    cardBox: Box;
    textBox: Box;
  };
  eyebrowGeom: {
    text: string;
    fontSize: number;
    box: Box;
  } | null;
  characters: ResolvedCoverChar[];
  manualFaceBoxes: Box[];
  propDisc: { id: string; cx: number; cy: number; r: number; box: Box } | null;
  burst: { text: string; cx: number; cy: number; minTop: number; box: Box } | null;
  grid4x5: Rect;
  grid1x1: Rect;
  gridSafe1x1: Box;
  gridSafe4x5: Box;
  warnings: string[];
};

export const DEFAULT_COVER_THEME = defaultCoverThemeJson as CoverThemeConfig;

export const rectToBox = (r: Rect, padX = 0, padY = 0): Box => ({
  x0: r.x + padX,
  y0: r.y + padY,
  x1: r.x + r.width - padX,
  y1: r.y + r.height - padY,
});

export const boxInside = (inner: Box, outer: Box): boolean =>
  inner.x0 >= outer.x0 && inner.x1 <= outer.x1 && inner.y0 >= outer.y0 && inner.y1 <= outer.y1;

export const parseHexColor = (hex: string): { r: number; g: number; b: number } | null => {
  const clean = hex.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(clean)) {
    return {
      r: parseInt(clean[0] + clean[0], 16),
      g: parseInt(clean[1] + clean[1], 16),
      b: parseInt(clean[2] + clean[2], 16),
    };
  }
  if (/^[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(clean)) {
    return {
      r: parseInt(clean.slice(0, 2), 16),
      g: parseInt(clean.slice(2, 4), 16),
      b: parseInt(clean.slice(4, 6), 16),
    };
  }
  return null;
};

export const relativeLuminance = (hex: string): number => {
  const rgb = parseHexColor(hex);
  if (!rgb) return 0;
  const lin = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(rgb.r) + 0.7152 * lin(rgb.g) + 0.0722 * lin(rgb.b);
};

export const contrastRatio = (fgHex: string, bgHex: string): number => {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
};

export const countWords = (text: string): number =>
  text
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;

export const mergeCoverTheme = (override?: Partial<CoverThemeConfig> | null): CoverThemeConfig => {
  if (!override) return DEFAULT_COVER_THEME;
  return {
    ...DEFAULT_COVER_THEME,
    ...override,
    canvas: { ...DEFAULT_COVER_THEME.canvas, ...(override.canvas ?? {}) },
    fonts: {
      hook: { ...DEFAULT_COVER_THEME.fonts.hook, ...(override.fonts?.hook ?? {}) },
      eyebrow: { ...DEFAULT_COVER_THEME.fonts.eyebrow, ...(override.fonts?.eyebrow ?? {}) },
    },
    colors: { ...DEFAULT_COVER_THEME.colors, ...(override.colors ?? {}) },
    layout: { ...DEFAULT_COVER_THEME.layout, ...(override.layout ?? {}) },
    defaults: {
      characters: { ...DEFAULT_COVER_THEME.defaults.characters, ...(override.defaults?.characters ?? {}) },
    },
  };
};

const wrapHookWords = (words: string[], fontSize: number, maxTextW: number, widthFactor: number): string[] => {
  const fit = (s: string) => visualLength(s) * widthFactor * fontSize;
  const single = words.join(" ");
  if (fit(single) <= maxTextW) return [single];
  // Try balanced 2-line split first for punchy poster symmetry.
  if (words.length >= 2) {
    let best: { lines: [string, string]; maxW: number } | null = null;
    for (let i = 1; i < words.length; i++) {
      const a = words.slice(0, i).join(" ");
      const b = words.slice(i).join(" ");
      const maxW = Math.max(fit(a), fit(b));
      if (!best || maxW < best.maxW) best = { lines: [a, b], maxW };
    }
    if (best && best.maxW <= maxTextW) return best.lines;
  }
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const next = cur ? `${cur} ${w}` : w;
    if (cur && fit(next) > maxTextW) {
      lines.push(cur);
      cur = w;
    } else {
      cur = next;
    }
  }
  if (cur) lines.push(cur);
  return lines;
};

const defaultHookFromScript = (script?: ReelScript | null): string => {
  const raw = String(
    script?.meta?.title ??
      script?.meta?.title_en ??
      script?.meta?.title_ta ??
      script?.scenes?.[0]?.caption ??
      script?.scenes?.[0]?.text ??
      BRAND.name ??
      "Watch This",
  )
    .replace(/\[[^\]]*\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const words = raw.split(/\s+/).filter(Boolean);
  if (words.length <= 6) return raw;
  return words.slice(0, 6).join(" ");
};

const defaultPropFromScript = (script?: ReelScript | null): string | null => {
  if (!script?.scenes?.length) return PROPS[0] ?? null;
  for (const s of script.scenes) {
    const p = s.visual?.prop;
    if (p && PROPS.includes(p)) return p;
    const extra = s.visual?.props?.find((x) => PROPS.includes(x));
    if (extra) return extra;
  }
  return PROPS[0] ?? null;
};

const defaultBackgroundFromScript = (script?: ReelScript | null): string => {
  const bg = script?.scenes?.[0]?.visual?.background;
  if (bg && BACKGROUNDS.includes(bg)) return bg;
  return BACKGROUNDS[0] ?? "kitchen";
};

const defaultCharacters = (
  brief: CoverBrief | undefined,
  script: ReelScript | null | undefined,
  layout: CoverLayout,
  theme: CoverThemeConfig,
  warn: (m: string) => void,
): { id: string; pose: string; scale: number }[] => {
  if (brief?.characters !== undefined) {
    const valid: { id: string; pose: string; scale: number }[] = [];
    for (const c of brief.characters) {
      if (!CHARACTERS[c.id]) {
        warn(`unknown cover character "${c.id}" -> skipped`);
        continue;
      }
      const allowed = CHARACTERS[c.id].poses;
      const defCfg = theme.defaults.characters[c.id] ?? {};
      const preferred = c.pose ?? defCfg.pose ?? theme.layout.preferredPoses.find((p) => allowed.includes(p)) ?? allowed[0] ?? "idle";
      const pose = allowed.includes(preferred) ? preferred : (warn(`unknown pose "${preferred}" for "${c.id}" -> idle`), "idle");
      valid.push({ id: c.id, pose, scale: c.scale ?? defCfg.scale ?? 1 });
    }
    return layout === "hero-left" || layout === "hero-right" ? valid.slice(0, 1) : valid.slice(0, 2);
  }

  // Auto-select from script speakers (or all pack characters up to 2).
  const firstSpeaker = script?.scenes?.find((s) => s.speaker !== "none" && CHARACTERS[s.speaker])?.speaker;
  const ids =
    layout === "hero-left" || layout === "hero-right"
      ? [firstSpeaker ?? CHARACTER_IDS[0]].filter(Boolean)
      : CHARACTER_IDS.slice(0, 2);

  return ids.map((id, idx) => {
    const allowed = CHARACTERS[id].poses;
    const defCfg = theme.defaults.characters[id] ?? {};
    const scenePose = script?.scenes?.[0]?.visual?.poses?.[id];
    const fallbackPose =
      defCfg.pose ??
      (scenePose && allowed.includes(scenePose) ? scenePose : undefined) ??
      theme.layout.preferredPoses[idx % theme.layout.preferredPoses.length] ??
      "surprised";
    const pose = allowed.includes(fallbackPose) ? fallbackPose : (allowed[0] ?? "idle");
    return { id, pose, scale: defCfg.scale ?? 1 };
  });
};

export const faceBoxAt = (cid: string, x: number, feetY: number, scale: number): Box => {
  const h = CHARACTERS[cid]?.head ?? { top: 1050, chin: 750, halfW: 155, shoulder: 700, shoulderHalf: 140 };
  return {
    x0: Math.round(x - h.halfW * scale),
    x1: Math.round(x + h.halfW * scale),
    y0: Math.round(feetY - h.top * scale),
    y1: Math.round(feetY - h.chin * scale),
  };
};

export const resolveCover = (opts: {
  reelId: string;
  script?: ReelScript | null;
  brief?: CoverBrief;
  coverTheme?: Partial<CoverThemeConfig> | null;
}): ResolvedCover => {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  const coverTheme = mergeCoverTheme(opts.coverTheme);
  const colors: CoverThemeConfig["colors"] = {
    ...coverTheme.colors,
    ...(opts.brief?.paletteOverride ?? {}),
  };

  const canvasW = coverTheme.canvas.width || WIDTH;
  const canvasH = coverTheme.canvas.height || HEIGHT;
  const grid4x5 = coverTheme.canvas.grid4x5;
  const grid1x1 = coverTheme.canvas.grid1x1;
  const gridSafe1x1 = rectToBox(grid1x1, coverTheme.canvas.safeMarginX, coverTheme.canvas.safeMarginY);
  const gridSafe4x5 = rectToBox(grid4x5, coverTheme.canvas.safeMarginX, coverTheme.canvas.safeMarginY);

  const rawLayout = opts.brief?.layout ?? coverTheme.layout.defaultMode;
  const layout: CoverLayout = (COVER_LAYOUTS as readonly string[]).includes(rawLayout)
    ? (rawLayout as CoverLayout)
    : (warn(`unknown cover layout "${rawLayout}" -> ${coverTheme.layout.defaultMode}`), coverTheme.layout.defaultMode);

  const hookText = (opts.brief?.hookText ?? defaultHookFromScript(opts.script)).replace(/\s+/g, " ").trim();
  const hookWords = countWords(hookText);

  // Default eyebrow comes from the script series title only. Falling back to
  // the brand name would duplicate the watermark shown in the corner.
  const eyebrowRaw =
    opts.brief?.eyebrow !== undefined
      ? opts.brief.eyebrow
      : seriesTitleText(opts.script?.meta?.series).trim() || null;
  const eyebrow = eyebrowRaw && eyebrowRaw.trim() ? eyebrowRaw.trim() : null;

  const backgroundMode: "theme" | "reel-frame" =
    opts.brief?.background?.mode === "reel-frame" && opts.brief.background.frameSrc ? "reel-frame" : "theme";
  const backgroundId =
    opts.brief?.background?.id && BACKGROUNDS.includes(opts.brief.background.id)
      ? opts.brief.background.id
      : defaultBackgroundFromScript(opts.script);
  const frameSrc = backgroundMode === "reel-frame" ? (opts.brief?.background?.frameSrc ?? null) : null;
  const frameScrimOpacity = clamp(opts.brief?.background?.scrimOpacity ?? 0.28, 0, 0.85);
  const accentColor = BG_ACCENT[backgroundId] ?? colors.accent ?? C.accent;

  // Measure hook card geometry inside gridSafe1x1 width.
  const padX = 34;
  const padY = 24;
  const borderExtra = 10; // border + hard comic drop shadow
  const maxCardW = gridSafe1x1.x1 - gridSafe1x1.x0 - borderExtra;
  const maxTextW = maxCardW - padX * 2;
  const widthFactor = Math.max(1.06, LANGUAGE.labelWidthFactor || 1.08);
  const words = hookText.split(/\s+/).filter(Boolean);
  let fontSize = coverTheme.fonts.hook.maxPx;
  let lines = wrapHookWords(words.length ? words : ["Hook"], fontSize, maxTextW, widthFactor);
  while (fontSize > coverTheme.fonts.hook.minPx) {
    const longest = Math.max(1, ...lines.map((l) => visualLength(l) * widthFactor * fontSize));
    if (lines.length <= 2 && longest <= maxTextW) break;
    fontSize -= 2;
    lines = wrapHookWords(words.length ? words : ["Hook"], fontSize, maxTextW, widthFactor);
  }
  // Final clamp if a single giant token exceeds maxTextW even at minPx.
  const longestLineW = Math.max(1, ...lines.map((l) => visualLength(l) * widthFactor * fontSize));
  const textW = Math.min(maxTextW, Math.ceil(longestLineW));
  const lineH = Math.round(fontSize * coverTheme.fonts.hook.lineHeight);
  const textH = lines.length * lineH;
  const cardW = Math.min(maxCardW, textW + padX * 2);
  const cardH = textH + padY * 2;
  // Centre the full card box (including border/shadow allowance) so the
  // widest possible card still lands inside the safe margin.
  const cardLeft = Math.round((canvasW - cardW - borderExtra) / 2);

  const eyebrowFont = coverTheme.fonts.eyebrow.sizePx;
  const eyebrowH = eyebrow ? Math.round(eyebrowFont * coverTheme.fonts.eyebrow.lineHeight + 16) : 0;
  // The pill renders uppercase (CSS text-transform), which is wider than
  // the source casing — measure the uppercase string or the edges clip.
  const eyebrowW = eyebrow
    ? Math.min(maxCardW - 40, Math.ceil(visualLength(eyebrow.toUpperCase()) * widthFactor * eyebrowFont + 60))
    : 0;

  let cardTop: number;
  if (layout === "bottom-hook") {
    cardTop = Math.round(gridSafe1x1.y1 - cardH - 12);
  } else {
    // Top of the 1:1 safe area. The eyebrow pill sits mostly above the card
    // (14 px overlap, see eyebrowGeom below), so reserve its full height
    // plus a small margin above the card.
    cardTop = Math.round(gridSafe1x1.y0 + (eyebrow ? eyebrowH + 8 : 6));
  }

  const cardBox: Box = {
    x0: cardLeft,
    y0: cardTop,
    x1: cardLeft + cardW + borderExtra,
    y1: cardTop + cardH + borderExtra,
  };
  const textBox: Box = {
    x0: cardLeft + padX,
    y0: cardTop + padY,
    x1: cardLeft + padX + textW,
    y1: cardTop + padY + textH,
  };

  const eyebrowGeom = eyebrow
    ? {
        text: eyebrow,
        fontSize: eyebrowFont,
        box: {
          x0: Math.round((canvasW - eyebrowW) / 2),
          // Pill anchored to the card's top edge: mostly above it, 14 px overlap.
          y0: Math.round(cardTop - eyebrowH + 14),
          x1: Math.round((canvasW + eyebrowW) / 2),
          y1: Math.round(cardTop + 14),
        },
      }
    : null;

  // Resolve prop disc (optional; suppressed only if explicitly null or disabled).
  const requestedProp = opts.brief?.prop === undefined ? defaultPropFromScript(opts.script) : opts.brief.prop;
  const propId = requestedProp && PROPS.includes(requestedProp) ? requestedProp : null;
  if (requestedProp && !propId) warn(`unknown cover prop "${requestedProp}" -> omitted`);

  // Resolve characters & positions so faces stay inside gridSafe1x1 without overlapping hook card.
  const charSpecs = defaultCharacters(opts.brief, opts.script, layout, coverTheme, warn);
  const characters: ResolvedCoverChar[] = [];

  // Character rigs draw 60*scale below the feetY reference (shoe soles), so
  // visual feet sit at headTop + (head.top + 60) * scale.
  const RIG_SOLE = 60;
  const placeCharacter = (
    id: string,
    pose: string,
    x: number,
    targetHeadTop: number,
    scaleMult: number,
    lookAt: number,
    alignVisualFeetTo?: number,
  ) => {
    const def = CHARACTERS[id];
    const baseScale = def?.scale ?? 1;
    const head = def?.head ?? { top: 1050, chin: 750, halfW: 155, shoulder: 700, shoulderHalf: 140 };
    let scale = Number((baseScale * scaleMult).toFixed(3));
    let headTop = targetHeadTop;
    const maxHeadTop = gridSafe1x1.y1 - 24 - (head.top - head.chin) * scale;
    headTop = Math.min(headTop, maxHeadTop);
    // Keep shoes inside the canvas: shrink (never below 55% of desired)
    // rather than letting feet fall off the bottom edge.
    const rigH = head.top + RIG_SOLE;
    const maxScaleByFeet = (canvasH - 24 - headTop) / rigH;
    if (maxScaleByFeet > 0 && scale > maxScaleByFeet) {
      scale = Number(Math.max(maxScaleByFeet, scale * 0.55).toFixed(3));
    }
    if (alignVisualFeetTo !== undefined) {
      // Bottom-hook: both characters stand behind the foreground banner on
      // one floor line just under it; shrink the taller rig if needed so
      // its face still fits below the top of the 1:1 safe area.
      const maxScaleByAlign = (alignVisualFeetTo - (gridSafe1x1.y0 + 36)) / rigH;
      if (maxScaleByAlign > 0 && scale > maxScaleByAlign) {
        scale = Number(Math.max(maxScaleByAlign, scale * 0.55).toFixed(3));
      }
      headTop = Math.round(alignVisualFeetTo - rigH * scale);
      headTop = Math.min(headTop, gridSafe1x1.y1 - 24 - (head.top - head.chin) * scale);
    }
    const feetY = Math.round(headTop + head.top * scale);
    const faceBox = faceBoxAt(id, x, feetY, scale);
    characters.push({ id, pose, x, feetY, scale, lookAt, faceBox });
  };

  let propDisc: ResolvedCover["propDisc"] = null;
  const showProp = coverTheme.layout.showPropDisc && propId !== null;

  if (layout === "hero-left" || layout === "hero-right") {
    const isLeft = layout === "hero-left";
    const c = charSpecs[0];
    if (c) {
      const charX = isLeft ? 310 : canvasW - 310;
      const headTop = Math.max(cardBox.y1 + 28, 795);
      placeCharacter(c.id, c.pose, charX, headTop, c.scale * 1.12, isLeft ? 0.55 : -0.55);
    }
    if (showProp && propId) {
      const r = 185;
      const cx = isLeft ? 775 : 305;
      const cy = Math.round(clamp(cardBox.y1 + 28 + r + 50, cardBox.y1 + r + 24, gridSafe1x1.y1 - r - 18));
      propDisc = { id: propId, cx, cy, r, box: { x0: cx - r - 8, y0: cy - r - 8, x1: cx + r + 14, y1: cy + r + 16 } };
    }
  } else if (layout === "bottom-hook") {
    const maxTop = Math.max(gridSafe1x1.y0 + 24, 485);
    const availH = Math.max(260, (eyebrowGeom ? eyebrowGeom.box.y0 : cardBox.y0) - maxTop - 24);
    const scaleFactor = availH < 420 ? 0.88 : 0.96;
    // Shoes peek out just below the foreground banner, on one shared floor line.
    const floorLine = cardBox.y1 + 36;
    if (charSpecs.length === 0) {
      // Reel-frame background with no drawn characters: keep the prop disc.
      if (showProp && propId) {
        const r = 175;
        const cx = 775;
        const cy = Math.round(maxTop + r + 30);
        propDisc = { id: propId, cx, cy, r, box: { x0: cx - r - 8, y0: cy - r - 8, x1: cx + r + 14, y1: cy + r + 16 } };
      }
    } else if (charSpecs.length === 1) {
      const c = charSpecs[0];
      const charX = showProp ? 315 : 540;
      placeCharacter(c.id, c.pose, charX, maxTop + 12, c.scale * scaleFactor, showProp ? 0.5 : 0, floorLine);
      if (showProp && propId) {
        const r = 175;
        const cx = 775;
        const cy = Math.round(maxTop + r + 30);
        propDisc = { id: propId, cx, cy, r, box: { x0: cx - r - 8, y0: cy - r - 8, x1: cx + r + 14, y1: cy + r + 16 } };
      }
    } else if (charSpecs.length >= 2) {
      const [c0, c1] = charSpecs;
      placeCharacter(c0.id, c0.pose, 240, maxTop + 28, c0.scale * scaleFactor, 0.75, floorLine);
      placeCharacter(c1.id, c1.pose, canvasW - 240, maxTop + 12, c1.scale * scaleFactor, -0.75, floorLine);
      if (showProp && propId) {
        const r = 135;
        const cx = 540;
        const lowestChin = Math.max(...characters.map((ch) => ch.faceBox.y1));
        const topLimit = (eyebrowGeom ? eyebrowGeom.box.y0 : cardBox.y0) - r - 20;
        const cy = Math.round(Math.min(topLimit, Math.max(lowestChin + r + 14, maxTop + 340)));
        propDisc = { id: propId, cx, cy, r, box: { x0: cx - r - 8, y0: cy - r - 8, x1: cx + r + 14, y1: cy + r + 16 } };
      }
    }
  } else {
    // "top-hook" (default)
    const contentTop = cardBox.y1 + 28;
    if (charSpecs.length === 1) {
      const c = charSpecs[0];
      const charX = showProp ? 310 : 540;
      placeCharacter(c.id, c.pose, charX, Math.max(contentTop + 16, 795), c.scale * 1.1, showProp ? 0.55 : 0);
      if (showProp && propId) {
        const r = 185;
        const cx = 775;
        const cy = Math.round(clamp(contentTop + r + 50, contentTop + r + 20, gridSafe1x1.y1 - r - 18));
        propDisc = { id: propId, cx, cy, r, box: { x0: cx - r - 8, y0: cy - r - 8, x1: cx + r + 14, y1: cy + r + 16 } };
      }
    } else if (charSpecs.length === 0) {
      // Reel-frame backgrounds draw no characters; the prop disc still
      // belongs on the cover (right of centre, below the hook card).
      if (showProp && propId) {
        const r = 185;
        const cx = 775;
        const cy = Math.round(clamp(contentTop + r + 50, contentTop + r + 20, gridSafe1x1.y1 - r - 18));
        propDisc = { id: propId, cx, cy, r, box: { x0: cx - r - 8, y0: cy - r - 8, x1: cx + r + 14, y1: cy + r + 16 } };
      }
    } else if (charSpecs.length >= 2) {
      const [c0, c1] = charSpecs;
      const headY0 = Math.max(contentTop + 36, 825);
      const headY1 = Math.max(contentTop + 12, 785);
      placeCharacter(c0.id, c0.pose, 245, headY0, c0.scale, 0.75);
      placeCharacter(c1.id, c1.pose, canvasW - 245, headY1, c1.scale, -0.75);
      if (showProp && propId) {
        const r = 142;
        const cx = 540;
        const lowestChin = Math.max(...characters.map((ch) => ch.faceBox.y1));
        const cy = Math.round(clamp(lowestChin + r + 24, contentTop + r + 160, gridSafe1x1.y1 - r - 18));
        propDisc = { id: propId, cx, cy, r, box: { x0: cx - r - 8, y0: cy - r - 8, x1: cx + r + 14, y1: cy + r + 16 } };
      }
    }
  }

  // Optional comic burst in the 4:5 upper or lower band so it never collides with 1:1 faces/hook.
  let burst: ResolvedCover["burst"] = null;
  const burstText = opts.brief?.burst?.trim() || null;
  if (burstText) {
    const inBottom = layout === "bottom-hook";
    const cx = 825;
    const cy = inBottom ? 355 : 1555;
    const rx = Math.max(125, visualLength(burstText) * 32 + 56);
    const ry = 66;
    burst = {
      text: burstText,
      cx,
      cy,
      minTop: inBottom ? 295 : 1490,
      box: { x0: cx - rx, y0: cy - ry, x1: cx + rx, y1: cy + ry },
    };
  }

  void canvasH;
  return {
    reelId: opts.reelId,
    hookText,
    hookWords,
    eyebrow,
    layout,
    backgroundId,
    backgroundMode,
    frameSrc,
    frameScrimOpacity,
    accentColor,
    colors,
    coverTheme,
    hookGeom: {
      lines,
      fontSize,
      lineHeight: coverTheme.fonts.hook.lineHeight,
      width: cardW,
      height: cardH,
      padX,
      padY,
      cardBox,
      textBox,
    },
    eyebrowGeom,
    characters,
    manualFaceBoxes: opts.brief?.faceBoxes ?? [],
    propDisc,
    burst,
    grid4x5,
    grid1x1,
    gridSafe1x1,
    gridSafe4x5,
    warnings,
  };
};
