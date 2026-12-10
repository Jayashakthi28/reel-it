/**
 * Browser-side Google Font loader for the active theme.
 * Supports built-in @remotion/google-fonts packages and custom Google Fonts CSS URLs from theme.json.
 * Kept separate from src/lib/theme.ts so Node CLI scripts can import theme constants cleanly.
 */
import { continueRender, delayRender } from "remotion";
import { loadFont as loadFredoka } from "@remotion/google-fonts/Fredoka";
import { loadFont as loadNunito } from "@remotion/google-fonts/Nunito";
import { loadFont as loadInter } from "@remotion/google-fonts/Inter";
import { loadFont as loadPoppins } from "@remotion/google-fonts/Poppins";
import { loadFont as loadPlusJakartaSans } from "@remotion/google-fonts/PlusJakartaSans";
import { THEME, type FontSpec } from "./theme";

type FontLoader = (style: "normal", opts: { weights: string[]; subsets: string[] }) => { waitUntilDone: () => Promise<void> };

const BUNDLED_FONTS: Record<string, FontLoader> = {
  Fredoka: loadFredoka as unknown as FontLoader,
  Nunito: loadNunito as unknown as FontLoader,
  Inter: loadInter as unknown as FontLoader,
  Poppins: loadPoppins as unknown as FontLoader,
  "Plus Jakarta Sans": loadPlusJakartaSans as unknown as FontLoader,
};

let loaded = false;

const loadCustomUrl = (url: string) => {
  if (typeof document === "undefined") return;
  if (document.querySelector(`link[data-reel-it-font="${url}"]`)) return;
  const handle = delayRender(`Loading font ${url}`);
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = url;
  link.dataset.reelItFont = url;
  link.onload = () => {
    document.fonts.ready.then(() => continueRender(handle), () => continueRender(handle));
  };
  link.onerror = () => continueRender(handle);
  document.head.appendChild(link);
};

const loadSpec = (spec: FontSpec) => {
  const loader = BUNDLED_FONTS[spec.family];
  if (loader) {
    loader("normal", {
      weights: spec.weights,
      subsets: spec.subsets,
    });
    return;
  }
  const url =
    spec.url ??
    `https://fonts.googleapis.com/css2?family=${encodeURIComponent(spec.family)}:wght@${spec.weights.join(";")}&display=swap`;
  loadCustomUrl(url);
};

/** Call once in Root to load the theme's caption, display, and burst fonts. */
export const loadThemeFonts = () => {
  if (loaded || typeof document === "undefined") return;
  loaded = true;
  loadSpec(THEME.fonts.caption);
  loadSpec(THEME.fonts.display);
  loadSpec(THEME.fonts.burst);
};
