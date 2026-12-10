/**
 * Theme loader: reads theme/theme.json and theme/inventory.json so palette, fonts, caption style,
 * character definitions, backgrounds, and props are all pack-driven.
 */
import themeJson from "../../theme/theme.json" with { type: "json" };
import inventoryJson from "../../theme/inventory.json" with { type: "json" };

export type CaptionStyle = "chunks" | "bubble";

export type FontSpec = {
  family: string;
  weights: string[];
  subsets: string[];
  url?: string;
};

export type CharacterHead = {
  top: number;
  chin: number;
  halfW: number;
  shoulder: number;
  shoulderHalf: number;
};

export type CharacterDef = {
  name: string;
  sub: string;
  slot: "left" | "right";
  accentColor: string | null;
  mouthOffsetY: number;
  scale: number;
  head: CharacterHead;
  poses: string[];
};

export type PropMeta = {
  w: number;
  h: number;
  ground?: boolean;
  wideInsetScale?: boolean;
};

export type BackgroundMeta = {
  accent: string;
  dark?: boolean;
};

export type ThemeConfig = {
  version: number;
  id: string;
  brand: {
    name: string;
    watermark: string;
    tagline: string;
    ctaDefault: string;
    seriesTag: string;
    seriesPartTemplate: string;
  };
  video: {
    fps: number;
    width: number;
    height: number;
    stroke: number;
    safe: { top: number; bottom: number; left: number; right: number };
  };
  fonts: {
    caption: FontSpec;
    display: FontSpec;
    burst: FontSpec;
  };
  palette: Record<string, string>;
  language: {
    code: string;
    charsPerSec: number;
    widthFactor: number;
    labelWidthFactor: number;
    danglingWords: Record<string, number>;
  };
  caption: {
    style: CaptionStyle;
    comicStyle: CaptionStyle;
    maxWords: number;
    mergeSlack: number;
    minOnScreenSec: number;
    fontMinPx: number;
    fontMaxPx: number;
    maxLines: number;
    band: { top: number; bottom: number };
    speakerBias: number;
    speakerBiasMaxPx: number;
    strokeEm: number;
    accent?: Record<string, string | null>;
    accentBar: { height: number; gap: number; shadow: number; maxWidth: number; minWidth: number };
  };
  characters: Record<string, CharacterDef>;
  endCard?: {
    background?: string;
    pose?: string;
    emblem?: "atom" | "sparkle" | "none";
  };
};

export type InventoryConfig = {
  version: number;
  backgrounds: Record<string, BackgroundMeta>;
  props: Record<string, PropMeta>;
};

export const THEME = themeJson as ThemeConfig;
export const INVENTORY = inventoryJson as InventoryConfig;

export const BRAND = THEME.brand;

export const C = {
  ink: THEME.palette.ink ?? "#241d29",
  paper: THEME.palette.paper ?? "#fdf7ea",
  paperDark: THEME.palette.paperDark ?? "#efe3ca",
  primary: THEME.palette.primary ?? "#4a90a4",
  primaryDark: THEME.palette.primaryDark ?? "#2f6779",
  secondary: THEME.palette.secondary ?? "#d96b43",
  secondaryDark: THEME.palette.secondaryDark ?? "#a94b2a",
  accent: THEME.palette.accent ?? "#f4b942",
  accentDark: THEME.palette.accentDark ?? "#cf9420",
  leaf: THEME.palette.leaf ?? "#5d9c59",
  leafDark: THEME.palette.leafDark ?? "#3f743c",
  sky: THEME.palette.sky ?? "#9ad1d4",
  skyLight: THEME.palette.skyLight ?? "#cdebee",
  wood: THEME.palette.wood ?? "#a47148",
  woodDark: THEME.palette.woodDark ?? "#744b2c",
  brass: THEME.palette.brass ?? "#d9a93b",
  brassDark: THEME.palette.brassDark ?? "#a97a1d",
  white: THEME.palette.white ?? "#fffdf8",
  warmTint: THEME.palette.warmTint ?? "#b3652a",
  vignette: THEME.palette.vignette ?? "#241812",
  ...THEME.palette,
};

export const STROKE = THEME.video.stroke ?? 7;
export const FPS = THEME.video.fps ?? 30;
export const WIDTH = THEME.video.width ?? 1080;
export const HEIGHT = THEME.video.height ?? 1920;
export const SAFE = THEME.video.safe ?? { top: 250, bottom: 1500, left: 60, right: 940 };

export const captionFont = THEME.fonts.caption.family;
export const displayFont = THEME.fonts.display.family;
export const burstFont = THEME.fonts.burst.family;

export const CHARACTERS: Record<string, CharacterDef> = THEME.characters;
export const CHARACTER_IDS: string[] = Object.keys(CHARACTERS);

export const BACKGROUNDS: string[] = Object.keys(INVENTORY.backgrounds);
export const PROPS: string[] = Object.keys(INVENTORY.props);
export const PROP_INFO: Record<string, PropMeta> = INVENTORY.props;

export const BG_ACCENT: Record<string, string> = Object.fromEntries(
  Object.entries(INVENTORY.backgrounds).map(([id, meta]) => [id, meta.accent ?? C.accent]),
);
export const BG_IS_DARK: Record<string, boolean> = Object.fromEntries(
  Object.entries(INVENTORY.backgrounds).map(([id, meta]) => [id, Boolean(meta.dark)]),
);

export const LAYOUTS: string[] = ["duo", "prop-focus", "solo", ...CHARACTER_IDS];
export const SPEAKERS: string[] = [...CHARACTER_IDS, "none"];
export const SERIES_TAG = BRAND.seriesTag;

const characterAccents: Record<string, string | null> = Object.fromEntries(
  Object.entries(CHARACTERS).map(([id, ch]) => [id, THEME.caption.accent?.[id] !== undefined ? THEME.caption.accent[id] : ch.accentColor]),
);

export const CAPTION = {
  ...THEME.caption,
  accent: characterAccents,
};

export const LANGUAGE = {
  code: THEME.language?.code ?? "en",
  charsPerSec: THEME.language?.charsPerSec ?? 15,
  widthFactor: THEME.language?.widthFactor ?? 0.95,
  labelWidthFactor: THEME.language?.labelWidthFactor ?? 1.05,
  danglingWords: new Map<string, number>(
    Object.entries(THEME.language?.danglingWords ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
  ),
};

export const slotCharacters = () => {
  const entries = Object.entries(CHARACTERS);
  const left = entries.find(([, c]) => c.slot === "left")?.[0] ?? entries[0]?.[0] ?? null;
  const right = entries.find(([id, c]) => c.slot === "right" && id !== left)?.[0] ?? entries.find(([id]) => id !== left)?.[0] ?? null;
  return { left, right };
};
