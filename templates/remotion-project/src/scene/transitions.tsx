/** Comic scene transitions: panel slide, ink-splat iris, diagonal ink wipe. */
import React from "react";
import type { TransitionPresentation, TransitionPresentationComponentProps } from "@remotion/transitions";
import { AbsoluteFill } from "remotion";
import { C } from "../lib/theme";

type SlideProps = { dir: "left" | "up" };

const PanelSlide: React.FC<TransitionPresentationComponentProps<SlideProps>> = ({ children, presentationDirection, presentationProgress: p, passedProps }) => {
  if (presentationDirection === "exiting") {
    return <AbsoluteFill style={{ scale: String(1 - p * 0.06), filter: `brightness(${1 - p * 0.25})` }}>{children}</AbsoluteFill>;
  }
  const off = (1 - p) * 110;
  return (
    <AbsoluteFill
      style={{
        translate: passedProps.dir === "left" ? `${off}% 0%` : `0% ${off}%`,
        rotate: `${(1 - p) * (passedProps.dir === "left" ? 4 : -3)}deg`,
        boxShadow: `-14px 0 0 ${C.ink}`,
      }}
    >
      {children}
    </AbsoluteFill>
  );
};

export const panelSlide = (dir: SlideProps["dir"]): TransitionPresentation<SlideProps> => ({ component: PanelSlide, props: { dir } });

const blob = (r: number, seed: number) => {
  const n = 22;
  const pts: string[] = [];
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    const rr = r * (1 + 0.16 * Math.sin(i * 2.7 + seed) + 0.1 * Math.cos(i * 5.3 + seed));
    pts.push(`${540 + Math.cos(a) * rr},${960 + Math.sin(a) * rr}`);
  }
  return `polygon(${pts.map((p) => p.split(",").map((v) => `${v}px`).join(" ")).join(", ")})`;
};

type SplatProps = { flash: boolean; seed: number };
const InkSplat: React.FC<TransitionPresentationComponentProps<SplatProps>> = ({ children, presentationDirection, presentationProgress: p, passedProps }) => {
  if (presentationDirection === "exiting") {
    const flash = passedProps.flash ? Math.max(0, 1 - Math.abs(p - 0.5) * 4) : 0;
    return (
      <AbsoluteFill>
        {children}
        <AbsoluteFill style={{ background: "#fff", opacity: flash * 0.85 }} />
      </AbsoluteFill>
    );
  }
  const r = Math.pow(p, 1.4) * 1350;
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ background: C.ink, clipPath: blob(r * 1.06 + 20, passedProps.seed) }} />
      <AbsoluteFill style={{ clipPath: blob(r, passedProps.seed) }}>{children}</AbsoluteFill>
    </AbsoluteFill>
  );
};

export const inkSplat = (flash: boolean, seed: number): TransitionPresentation<SplatProps> => ({ component: InkSplat, props: { flash, seed } });

const InkWipe: React.FC<TransitionPresentationComponentProps<Record<string, never>>> = ({ children, presentationDirection, presentationProgress }) => {
  if (presentationDirection === "exiting") return <AbsoluteFill>{children}</AbsoluteFill>;
  const p = 1 - Math.pow(1 - presentationProgress, 2.2);
  const x = (1 - p) * 1400 - 160;
  const edge = (dx: number) => `polygon(${x + dx}px 0px, 1300px 0px, 1300px 1920px, ${x + dx - 160}px 1920px)`;
  return (
    <AbsoluteFill>
      <AbsoluteFill style={{ background: C.ink, clipPath: edge(-26) }} />
      <AbsoluteFill style={{ clipPath: edge(0) }}>{children}</AbsoluteFill>
    </AbsoluteFill>
  );
};

export const inkWipe = (): TransitionPresentation<Record<string, never>> => ({ component: InkWipe, props: {} });
