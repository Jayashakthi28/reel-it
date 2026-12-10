import { useId } from "react";
import { random } from "remotion";

/** Deterministic pseudo-random in [0,1) for (seed, n). */
export const rnd = (seed: string, n: number) => random(`${seed}-${n}`);

/** SVG-safe unique id prefix (React's useId contains colons). */
export const useSvgId = (name: string) =>
  `${name}-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

export const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Smooth deterministic wobble (sum of sines) — cheap stand-in for noise. */
export const wobble = (t: number, seed = 0) =>
  Math.sin(t * 1.3 + seed * 3.1) * 0.6 +
  Math.sin(t * 2.7 + seed * 1.7) * 0.3 +
  Math.sin(t * 5.1 + seed * 0.9) * 0.1;

/** Zero-width joiners and Unicode combining marks carry no horizontal advance. */
const COMBINING_RE = /\p{M}/u;

const isWideIdeograph = (cp: number) =>
  (cp >= 0x3000 && cp <= 0x9fff) || (cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0xff00 && cp <= 0xffef);

/** Rough visual width of a string in "em-ish" units across Latin and non-Latin scripts. */
export const visualLength = (s: string) => {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp === 0x200c || cp === 0x200d || COMBINING_RE.test(ch)) continue;
    if (ch === " ") w += 0.28;
    else if (/[.,!?…:;'"\-–—]/.test(ch)) w += 0.3;
    else if (/[iltfjI1]/.test(ch)) w += 0.34;
    else if (/[mwMW@]/.test(ch)) w += 0.74;
    else if (/[A-Z]/.test(ch)) w += 0.62;
    else if (isWideIdeograph(cp)) w += 0.95;
    else if (cp >= 0x0590) w += 0.68;
    else w += 0.54;
  }
  return w;
};
