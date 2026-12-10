/** Comic lettering & overlays: burst, step card, speech bubble captions, chunk captions, name tag, series badge, paper. */
import React, { useMemo } from "react";
import { interpolate, spring } from "remotion";
import type { MemoryGrade } from "../lib/schema";
import { boxesOverlap, captionChunkGeom, chunkCaption, LABEL_MAX_W, labelGeom, type Box, type CaptionChunk, type LabelGeom } from "../lib/overlays";
import { BRAND, burstFont, C, CAPTION, captionFont, displayFont, HEIGHT, SAFE } from "../lib/theme";
import { clamp, rnd, useSvgId, visualLength } from "../lib/util";

export { boxesOverlap, captionChunkGeom, chunkCaption, labelGeom };
export type { Box, CaptionChunk, LabelGeom };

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

export const burstGeom = (text: string, cx0: number, cy0: number, minTop: number) => {
  const { lines, fontSize, textW } = burstWrap(text);
  const rx = textW / 2 + 70;
  const ry = lines.length > 1 ? fontSize * 0.65 * lines.length + 12 : Math.max(rx * 0.55, fontSize * 1.4);
  const cx = clamp(cx0, SAFE.left + rx * 0.82, SAFE.right - rx * 0.82);
  const cy = Math.max(cy0, minTop + ry * 0.9);
  return { cx, cy, rx, ry, fontSize, lines, box: { x0: cx - rx * 1.05, y0: cy - ry * 1.05, x1: cx + rx * 1.05, y1: cy + ry * 1.05 } as Box };
};

export const Burst: React.FC<{ text: string; frame: number; fps: number; cx: number; cy: number; minTop: number; seed: string; delay: number; color?: string }> = ({
  text,
  frame,
  fps,
  cx: cx0,
  cy: cy0,
  minTop,
  seed,
  delay,
  color = C.accent,
}) => {
  const s = spring({ frame: frame - delay, fps, config: { damping: 9, stiffness: 180, mass: 0.7 } });
  if (frame < delay) return null;
  const { cx, cy, rx, ry, fontSize, lines } = burstGeom(text, cx0, cy0, minTop);
  const spikes = 18;
  const pts: string[] = [];
  for (let i = 0; i < spikes * 2; i++) {
    const a = (i / (spikes * 2)) * Math.PI * 2;
    const r = i % 2 ? 0.78 : 1 + rnd(seed, i) * 0.16;
    pts.push(`${Math.cos(a) * rx * r} ${Math.sin(a) * ry * r}`);
  }
  const wob = Math.sin(frame / 4) * 1.5;
  return (
    <div
      style={{
        position: "absolute",
        left: cx,
        top: cy,
        width: 0,
        height: 0,
        scale: String(s),
        rotate: `${-6 + wob}deg`,
      }}
    >
      <svg width={rx * 2.6} height={ry * 2.6} viewBox={`${-rx * 1.3} ${-ry * 1.3} ${rx * 2.6} ${ry * 2.6}`} style={{ position: "absolute", left: -rx * 1.3, top: -ry * 1.3, overflow: "visible" }}>
        <polygon points={pts.join(" ")} fill={C.ink} transform="translate(10 12)" opacity={0.85} />
        <polygon points={pts.join(" ")} fill={C.secondary} stroke={C.ink} strokeWidth={8} strokeLinejoin="round" />
        <polygon points={pts.join(" ")} fill={color} transform="scale(0.84)" />
      </svg>
      <div
        style={{
          position: "absolute",
          left: -rx,
          width: rx * 2,
          top: -(lines.length * fontSize * 1.3) / 2 - fontSize * 0.1,
          textAlign: "center",
          fontFamily: burstFont,
          fontWeight: 700,
          fontSize,
          lineHeight: 1.3,
          color: C.white,
          WebkitTextStroke: `${fontSize * 0.14}px ${C.ink}`,
          paintOrder: "stroke fill",
          whiteSpace: lines.length > 1 ? "normal" : "nowrap",
          textShadow: `0 6px 0 ${C.ink}`,
        }}
      >
        {lines.map((line, i) => (
          <React.Fragment key={i}>
            {i > 0 ? <br /> : null}
            {line}
          </React.Fragment>
        ))}
      </div>
    </div>
  );
};

export const LabelCard: React.FC<{ text: string; geom: LabelGeom; frame: number; fps: number; accent: string; delay: number; legacy?: boolean }> = ({
  text,
  geom,
  frame,
  fps,
  accent,
  delay,
  legacy = false,
}) => {
  if (frame < delay) return null;
  const s = spring({ frame: frame - delay, fps, config: { damping: 14, stiffness: 160 } });
  const outer: React.CSSProperties = {
    position: "absolute",
    left: geom.left,
    top: geom.top,
    translate: `${interpolate(s, [0, 1], [-700, 0])}px 0px`,
    rotate: "-2deg",
    ...(legacy ? { maxWidth: LABEL_MAX_W } : { width: geom.width }),
  };
  const inner: React.CSSProperties = {
    background: C.paper,
    border: `6px solid ${C.ink}`,
    borderRadius: 14,
    boxShadow: `8px 10px 0 ${C.ink}`,
    padding: "14px 28px 14px 26px",
    display: "flex",
    alignItems: "center",
    gap: 18,
    ...(legacy ? {} : { boxSizing: "border-box", width: "100%" }),
  };
  const textStyle: React.CSSProperties = {
    fontFamily: displayFont,
    fontWeight: 700,
    fontSize: geom.fontSize,
    lineHeight: 1.35,
    color: C.ink,
    ...(legacy ? {} : { minWidth: 0, flex: 1, overflowWrap: "normal" }),
  };
  return (
    <div style={outer}>
      <div style={inner}>
        <div style={{ width: 22, height: 22, borderRadius: 11, background: accent, border: `4px solid ${C.ink}`, flexShrink: 0 }} />
        <div style={textStyle}>
          {legacy
            ? text
            : geom.lines.map((line, i) => (
                <React.Fragment key={i}>
                  {i > 0 ? <br /> : null}
                  {line}
                </React.Fragment>
              ))}
        </div>
      </div>
      <div style={{ position: "absolute", top: -18, left: 40, width: 110, height: 34, background: "rgba(244,185,66,0.75)", rotate: "-6deg", border: "2px solid rgba(36,29,41,0.3)" }} />
    </div>
  );
};

export const CaptionBubble: React.FC<{
  chunks: CaptionChunk[];
  frame: number;
  fps: number;
  tailTo: { x: number; y: number } | null;
  firstPopFrom?: number;
  fadeInFrames?: number;
  opacity?: number;
}> = ({ chunks, frame, fps, tailTo, firstPopFrom = 0.6, fadeInFrames = 0, opacity = 1 }) => {
  const idx = chunks.findIndex((c) => frame >= c.start && frame < c.end);
  if (idx < 0) return null;
  const chunk = chunks[idx];
  const local = frame - chunk.start;
  const pop = spring({ frame: local, fps, config: { damping: 13, stiffness: 220, mass: 0.6 } });
  const first = idx === 0;
  const bubbleScale = first ? interpolate(pop, [0, 1], [firstPopFrom, 1]) : interpolate(pop, [0, 1], [0.94, 1]);
  const left = SAFE.left;
  const width = SAFE.right - SAFE.left;
  const narr = tailTo === null;
  const tailX = tailTo ? clamp(tailTo.x, left + 120, left + width - 120) - left : width / 2;
  const lean = tailTo ? clamp((tailTo.x - left - tailX) * 0.5, -60, 60) : 0;
  const fadeIn = first && fadeInFrames > 0 ? interpolate(local, [0, fadeInFrames], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) : 1;
  const fade = fadeIn * opacity;
  return (
    <div
      style={{
        position: "absolute",
        left,
        width,
        bottom: HEIGHT - SAFE.bottom + 6,
        scale: String(bubbleScale),
        opacity: fade,
        transformOrigin: narr ? "50% 50%" : `${tailX}px 0px`,
      }}
    >
      {!narr ? (
        <svg width={160} height={110} viewBox="-80 -104 160 110" style={{ position: "absolute", left: tailX - 80, top: -98, overflow: "visible" }}>
          <path d={`M -42 6 L ${lean} -96 L 42 6 Z`} fill={C.white} stroke={C.ink} strokeWidth={7} strokeLinejoin="round" />
        </svg>
      ) : null}
      <div
        style={{
          position: "relative",
          background: narr ? C.accent : C.white,
          border: `7px solid ${C.ink}`,
          borderRadius: narr ? 4 : 60,
          boxShadow: `9px 10px 0 ${C.ink}`,
          padding: "22px 36px 26px",
          fontFamily: captionFont,
          fontWeight: 800,
          fontSize: chunk.fontSize,
          lineHeight: 1.36,
          color: C.ink,
          textAlign: "center",
          whiteSpace: "normal",
        }}
      >
        {chunk.lines.map((line, i) => (
          <React.Fragment key={i}>
            {i > 0 ? <br /> : null}
            {line}
          </React.Fragment>
        ))}
      </div>
      {!narr ? (
        <div style={{ position: "absolute", left: tailX - 36, top: 0, width: 72, height: 9, background: C.white }} />
      ) : null}
    </div>
  );
};

export const CaptionChunks: React.FC<{
  chunks: CaptionChunk[];
  frame: number;
  fps: number;
  speakerX?: number | null;
  accent?: string | null;
  opacity?: number;
  fadeInFrames?: number;
}> = ({ chunks, frame, fps, speakerX = null, accent = null, opacity = 1, fadeInFrames = 0 }) => {
  const idx = chunks.findIndex((c) => frame >= c.start && frame < c.end);
  if (idx < 0) return null;
  const chunk = chunks[idx];
  const local = frame - chunk.start;
  const pop = spring({ frame: local, fps, config: { damping: 14, stiffness: 260, mass: 0.5 } });
  const scale = interpolate(pop, [0, 1], [0.94, 1]);
  const fadeIn = fadeInFrames > 0 ? interpolate(local, [0, fadeInFrames], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" }) : 1;
  const geom = captionChunkGeom(chunk, speakerX, { accent: accent !== null });
  const lineH = chunk.fontSize * 1.28;
  return (
    <div
      style={{
        position: "absolute",
        left: geom.left,
        top: geom.top,
        width: geom.width,
        height: geom.outer.height,
        scale: String(scale),
        opacity: fadeIn * opacity,
        transformOrigin: "50% 50%",
        pointerEvents: "none",
      }}
    >
      <div
        style={{
          fontFamily: captionFont,
          fontWeight: 800,
          fontSize: chunk.fontSize,
          lineHeight: 1.28,
          color: C.white,
          textAlign: "center",
          whiteSpace: "nowrap",
          WebkitTextStroke: `${Math.round(chunk.fontSize * CAPTION.strokeEm)}px ${C.ink}`,
          paintOrder: "stroke fill",
          textShadow: `0 6px 0 rgba(36,29,41,0.55), 0 0 18px rgba(36,29,41,0.38)`,
        }}
      >
        {chunk.lines.map((line, i) => (
          <div key={i} style={{ height: lineH }}>
            {line}
          </div>
        ))}
      </div>
      {accent && geom.accent ? (
        <div
          style={{
            position: "absolute",
            left: geom.accent.left - geom.left,
            top: geom.accent.top - geom.top,
            width: geom.accent.width,
            height: geom.accent.height - CAPTION.accentBar.shadow,
            borderRadius: Math.round(CAPTION.accentBar.height / 2),
            background: accent,
            boxShadow: `0 ${CAPTION.accentBar.shadow}px 0 ${C.ink}`,
            opacity: 0.9,
          }}
        />
      ) : null}
    </div>
  );
};

export const nameTagSize = (name: string) => ({ w: visualLength(name) * 44 + 54 + 16, h: 118 });

export const NameTag: React.FC<{ name: string; sub: string; x: number; y: number; frame: number; fps: number; color: string }> = ({ name, sub, x, y, frame, fps, color }) => {
  const s = spring({ frame: frame - 8, fps, config: { damping: 12 } });
  const out = interpolate(frame, [80, 92], [1, 0], { extrapolateLeft: "clamp", extrapolateRight: "clamp" });
  if (frame < 8 || out <= 0) return null;
  return (
    <div style={{ position: "absolute", left: x, top: y, scale: String(s * out), translate: "-50% 0", rotate: "-3deg" }}>
      <div
        style={{
          background: color,
          border: `5px solid ${C.ink}`,
          borderRadius: 10,
          padding: "6px 22px 10px",
          boxShadow: `6px 7px 0 ${C.ink}`,
          textAlign: "center",
          whiteSpace: "nowrap",
        }}
      >
        <div style={{ fontFamily: displayFont, fontWeight: 700, fontSize: 44, color: C.white, WebkitTextStroke: `8px ${C.ink}`, paintOrder: "stroke fill", lineHeight: 1.3 }}>{name}</div>
        {sub ? <div style={{ fontFamily: captionFont, fontWeight: 700, fontSize: 26, color: C.ink, lineHeight: 1.1 }}>{sub}</div> : null}
      </div>
    </div>
  );
};

export const SeriesTag: React.FC<{ text: string; sub?: string | null; opacity: number }> = ({ text, sub, opacity }) => {
  const serial = !!sub;
  return (
    <div style={{ position: "absolute", top: SAFE.top + (serial ? 12 : 4), left: 0, right: 0, display: "flex", justifyContent: "center", opacity }}>
      <div
        style={{
          background: serial ? C.paper : C.ink,
          color: serial ? C.ink : C.paper,
          fontFamily: displayFont,
          fontWeight: 700,
          fontSize: 30,
          padding: serial ? "8px 30px 10px" : "6px 24px 8px",
          borderRadius: 30,
          border: serial ? `6px solid ${C.ink}` : `3px solid ${C.accent}`,
          boxShadow: serial ? "0 10px 20px rgba(36,29,41,0.38)" : undefined,
          lineHeight: 1.3,
          textAlign: "center",
          whiteSpace: "nowrap",
        }}
      >
        {sub ? (
          <>
            <div style={{ fontSize: 34, lineHeight: 1.25 }}>{text}</div>
            <div style={{ fontSize: 30, lineHeight: 1.15 }}>{sub}</div>
          </>
        ) : (
          text
        )}
      </div>
    </div>
  );
};

export const MemoryGradeOverlay: React.FC<{ grade: MemoryGrade; fade?: number }> = ({ grade, fade = 1 }) => {
  const id = useSvgId("memory");
  if (grade === "none" || fade <= 0) return null;
  const sepia = grade === "sepia" || grade === "both";
  const vignette = grade === "vignette" || grade === "both";
  return (
    <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
      {sepia ? (
        <div style={{ position: "absolute", inset: 0, background: C.warmTint, opacity: 0.2 * fade, mixBlendMode: "multiply" }} />
      ) : null}
      {vignette ? (
        <svg width={1080} height={1920} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
          <defs>
            <radialGradient id={`${id}-vg`} cx="50%" cy="48%" r="75%">
              <stop offset="0.60" stopColor={C.vignette} stopOpacity={0} />
              <stop offset="1" stopColor={C.vignette} stopOpacity={0.45 * fade} />
            </radialGradient>
          </defs>
          <rect width={1080} height={1920} fill={`url(#${id}-vg)`} />
        </svg>
      ) : null}
    </div>
  );
};

export const Watermark: React.FC = () => {
  if (!BRAND.watermark) return null;
  return (
    <div
      style={{
        position: "absolute",
        left: 52,
        top: 46,
        fontFamily: displayFont,
        fontWeight: 700,
        fontSize: 30,
        color: C.paper,
        opacity: 0.78,
        WebkitTextStroke: `6px ${C.ink}`,
        paintOrder: "stroke fill",
        letterSpacing: 1,
      }}
    >
      {BRAND.watermark}
    </div>
  );
};

export const PaperTexture: React.FC = () => {
  const id = useSvgId("paper");
  return useMemo(
    () => (
      <svg width={1080} height={1920} style={{ position: "absolute", inset: 0, pointerEvents: "none", mixBlendMode: "multiply" }}>
        <defs>
          <filter id={`${id}-grain`} x="0" y="0" width="100%" height="100%">
            <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves={2} seed={7} />
            <feColorMatrix values="0 0 0 0 0.45  0 0 0 0 0.35  0 0 0 0 0.25  0 0 0 0.55 0" />
          </filter>
          <radialGradient id={`${id}-vig`} cx="50%" cy="48%" r="75%">
            <stop offset="0.65" stopColor="#fff" stopOpacity={0} />
            <stop offset="1" stopColor="#7a5a3a" stopOpacity={0.35} />
          </radialGradient>
        </defs>
        <rect width={1080} height={1920} filter={`url(#${id}-grain)`} opacity={0.22} />
        <rect width={1080} height={1920} fill={`url(#${id}-vig)`} />
      </svg>
    ),
    [id],
  );
};
