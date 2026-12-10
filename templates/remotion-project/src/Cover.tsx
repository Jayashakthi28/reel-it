/**
 * Remotion Still composition `Cover`: 1080x1920 comic-style reel cover driven by
 * script.json, theme/cover.json, and optional cover-brief.json.
 * Respects Instagram 4:5 (1080x1350) and 1:1 (1080x1080) profile-grid centre crops.
 */
import React from "react";
import { AbsoluteFill, CalculateMetadataFunction, Img, staticFile } from "remotion";
import {
  DEFAULT_COVER_THEME,
  resolveCover,
  type Box,
  type CoverBrief,
  type CoverProps,
  type CoverThemeConfig,
} from "./lib/cover";
import type { ReelScript } from "./lib/schema";
import { C, CHARACTERS, captionFont, displayFont, HEIGHT, PROP_INFO, WIDTH } from "./lib/theme";
import { useSvgId } from "./lib/util";
import { Burst, Watermark } from "./scene/comic";
import { BACKGROUND_COMPONENTS, CHARACTER_COMPONENTS, PropView } from "./theme/registry";

const fetchJson = async <T,>(path: string, signal?: AbortSignal): Promise<T | null> => {
  try {
    const res = await fetch(staticFile(path), { signal });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
};

export const calculateCoverMetadata: CalculateMetadataFunction<CoverProps> = async ({ props, abortSignal }) => {
  const id = props.reelId || "example";
  const base = `reels/${id}`;
  const script = await fetchJson<ReelScript>(`${base}/script.json`, abortSignal);
  if (!script) {
    throw new Error(`No script at public/${base}/script.json — run \`npm run prepare-reel -- ${id}\` first.`);
  }
  const briefFromFile = props.brief ? null : await fetchJson<CoverBrief>(`${base}/cover-brief.json`, abortSignal);
  const themeFromFile = props.coverTheme ? null : await fetchJson<CoverThemeConfig>("theme/cover.json", abortSignal);
  const coverTheme = props.coverTheme ?? themeFromFile ?? DEFAULT_COVER_THEME;
  const resolved = resolveCover({
    reelId: id,
    script,
    brief: props.brief ?? briefFromFile ?? undefined,
    coverTheme,
  });
  return {
    width: coverTheme.canvas.width || WIDTH,
    height: coverTheme.canvas.height || HEIGHT,
    defaultOutName: `${id}-cover`,
    props: {
      ...props,
      coverTheme,
      resolved,
    },
  };
};

const DebugBox: React.FC<{ box: Box; color: string; label: string; dashed?: boolean }> = ({
  box,
  color,
  label,
  dashed = false,
}) => (
  <div
    style={{
      position: "absolute",
      left: box.x0,
      top: box.y0,
      width: Math.max(2, box.x1 - box.x0),
      height: Math.max(2, box.y1 - box.y0),
      border: `4px ${dashed ? "dashed" : "solid"} ${color}`,
      boxSizing: "border-box",
      pointerEvents: "none",
    }}
  >
    <div
      style={{
        position: "absolute",
        left: 6,
        top: 6,
        background: color,
        color: "#ffffff",
        fontFamily: "monospace",
        fontWeight: 700,
        fontSize: 20,
        padding: "2px 8px",
        borderRadius: 4,
      }}
    >
      {label}
    </div>
  </div>
);

export const Cover: React.FC<CoverProps> = ({ resolved, debugGrid = false }) => {
  const clipId = useSvgId("cover-prop");
  if (!resolved) {
    return (
      <AbsoluteFill
        style={{
          backgroundColor: C.paper,
          justifyContent: "center",
          alignItems: "center",
          fontFamily: displayFont,
          fontSize: 48,
          color: C.ink,
        }}
      >
        Cover metadata not resolved
      </AbsoluteFill>
    );
  }

  const {
    colors,
    coverTheme,
    hookGeom,
    eyebrowGeom,
    characters,
    propDisc,
    burst,
    backgroundId,
    backgroundMode,
    frameSrc,
    frameScrimOpacity,
    accentColor,
    grid4x5,
    grid1x1,
    gridSafe1x1,
  } = resolved;

  const Bg = BACKGROUND_COMPONENTS[backgroundId] ?? Object.values(BACKGROUND_COMPONENTS)[0];
  const hookFontFamily = coverTheme.fonts.hook.family || displayFont;
  const eyebrowFontFamily = coverTheme.fonts.eyebrow.family || captionFont;

  return (
    <AbsoluteFill style={{ backgroundColor: colors.background }}>
      {/* Outer comic frame matching reel scenes */}
      <div
        style={{
          position: "absolute",
          left: 22,
          top: 22,
          right: 22,
          bottom: 22,
          overflow: "hidden",
          border: `9px solid ${colors.border}`,
          borderRadius: 6,
          backgroundColor: colors.background,
        }}
      >
        <div style={{ position: "absolute", left: -31, top: -31, width: WIDTH, height: HEIGHT }}>
          {backgroundMode === "reel-frame" && frameSrc ? (
            <>
              <Img
                src={staticFile(frameSrc)}
                style={{ position: "absolute", inset: 0, width: WIDTH, height: HEIGHT, objectFit: "cover" }}
              />
              <div
                style={{
                  position: "absolute",
                  inset: 0,
                  background: `linear-gradient(180deg, rgba(18,16,24,${frameScrimOpacity + 0.14}) 0%, rgba(18,16,24,${frameScrimOpacity * 0.55}) 55%, rgba(18,16,24,${frameScrimOpacity + 0.18}) 100%)`,
                }}
              />
            </>
          ) : (
            <>
              {Bg ? <Bg frame={30} pan={0} /> : null}
              {/* Subtle comic sunburst focus wash */}
              <svg
                width={WIDTH}
                height={HEIGHT}
                viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
                style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
              >
                <g transform={`translate(${WIDTH / 2} 1020)`}>
                  {Array.from({ length: 18 }, (_, i) => (
                    <path
                      key={i}
                      d="M 0 0 L -75 -1150 L 75 -1150 Z"
                      fill={accentColor}
                      opacity={0.14}
                      transform={`rotate(${i * 20})`}
                    />
                  ))}
                </g>
              </svg>
            </>
          )}

          {/* Expressive characters */}
          {characters.map((ch) => {
            const Comp = CHARACTER_COMPONENTS[ch.id];
            const def = CHARACTERS[ch.id];
            if (!Comp || !def) return null;
            const speaking = ch.pose === "talk" || ch.pose === "laugh";
            return (
              <div
                key={ch.id}
                style={{
                  position: "absolute",
                  left: ch.x - 350 * ch.scale,
                  top: ch.feetY - 1260 * ch.scale,
                }}
              >
                <Comp
                  pose={ch.pose}
                  frame={42}
                  fps={30}
                  speaking={speaking}
                  amplitude={speaking ? 0.52 : 0}
                  otherSpeaking={false}
                  seed={`cover-${resolved.reelId}-${ch.id}`}
                  lookAt={ch.lookAt}
                  enterAt={-60}
                  scale={ch.scale}
                />
              </div>
            );
          })}

          {/* Key prop callout disc */}
          {propDisc ? (
            <div
              style={{
                position: "absolute",
                left: propDisc.cx - propDisc.r,
                top: propDisc.cy - propDisc.r,
                width: propDisc.r * 2,
                height: propDisc.r * 2,
              }}
            >
              <svg
                width={propDisc.r * 2}
                height={propDisc.r * 2}
                viewBox={`${-propDisc.r} ${-propDisc.r} ${propDisc.r * 2} ${propDisc.r * 2}`}
                style={{ overflow: "visible" }}
              >
                <defs>
                  <clipPath id={clipId}>
                    <circle r={propDisc.r} />
                  </clipPath>
                </defs>
                <circle r={propDisc.r} cx={10} cy={12} fill={colors.border} />
                <g clipPath={`url(#${clipId})`}>
                  <circle r={propDisc.r} fill={C.paper} />
                  <g transform="rotate(14)">
                    {Array.from({ length: 16 }, (_, i) => (
                      <path
                        key={i}
                        d={`M 0 0 L -60 ${-propDisc.r * 1.5} L 60 ${-propDisc.r * 1.5} Z`}
                        fill={accentColor}
                        opacity={0.36}
                        transform={`rotate(${i * 22.5})`}
                      />
                    ))}
                  </g>
                  <g transform={`translate(0 ${propDisc.r * 0.6})`}>
                    <PropView
                      id={propDisc.id}
                      frame={20}
                      fitW={propDisc.r * (PROP_INFO[propDisc.id]?.wideInsetScale ? 1.85 : 1.62)}
                      fitH={propDisc.r * (PROP_INFO[propDisc.id]?.wideInsetScale ? 1.4 : 1.3)}
                    />
                  </g>
                </g>
                <circle r={propDisc.r} fill="none" stroke={colors.border} strokeWidth={9} />
              </svg>
            </div>
          ) : null}
        </div>
      </div>

      {/* Brand watermark outside the 1:1 grid crop */}
      {coverTheme.layout.showWatermark ? <Watermark /> : null}

      {/* High-contrast hook card inside the 1:1 grid-safe zone */}
      <div
        style={{
          position: "absolute",
          left: hookGeom.cardBox.x0,
          top: hookGeom.cardBox.y0,
          width: hookGeom.width,
          height: hookGeom.height,
          backgroundColor: colors.backing,
          border: `7px solid ${colors.border}`,
          borderRadius: 24,
          boxShadow: `10px 10px 0 ${colors.accent}`,
          boxSizing: "border-box",
          display: "flex",
          flexDirection: "column",
          justifyContent: "center",
          alignItems: "center",
          padding: `${hookGeom.padY}px ${hookGeom.padX}px`,
        }}
      >
        <div
          style={{
            fontFamily: hookFontFamily,
            fontWeight: coverTheme.fonts.hook.weight,
            fontSize: hookGeom.fontSize,
            lineHeight: hookGeom.lineHeight,
            color: colors.text,
            textAlign: "center",
            letterSpacing: 0.4,
            whiteSpace: "nowrap",
          }}
        >
          {hookGeom.lines.map((line, i) => (
            <div key={i}>{line}</div>
          ))}
        </div>
      </div>

      {/* Optional eyebrow badge anchored to top edge of hook card */}
      {eyebrowGeom ? (
        <div
          style={{
            position: "absolute",
            left: eyebrowGeom.box.x0,
            top: eyebrowGeom.box.y0,
            width: eyebrowGeom.box.x1 - eyebrowGeom.box.x0,
            height: eyebrowGeom.box.y1 - eyebrowGeom.box.y0,
            backgroundColor: colors.eyebrowBg,
            color: colors.eyebrowText,
            border: `5px solid ${colors.border}`,
            borderRadius: 999,
            boxShadow: `5px 6px 0 ${colors.border}`,
            boxSizing: "border-box",
            zIndex: 3,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            fontFamily: eyebrowFontFamily,
            fontWeight: coverTheme.fonts.eyebrow.weight,
            fontSize: eyebrowGeom.fontSize,
            lineHeight: 1.1,
            textTransform: "uppercase",
            letterSpacing: 1.2,
            rotate: "-1.5deg",
            whiteSpace: "nowrap",
          }}
        >
          {eyebrowGeom.text}
        </div>
      ) : null}

      {/* Optional comic burst in the 4:5 band */}
      {burst ? (
        <Burst
          text={burst.text}
          frame={42}
          fps={30}
          cx={burst.cx}
          cy={burst.cy}
          minTop={burst.minTop}
          seed={`cover-burst-${resolved.reelId}`}
          delay={0}
          color={colors.burst}
        />
      ) : null}

      {/* Optional profile-grid debug overlay */}
      {debugGrid ? (
        <div style={{ position: "absolute", inset: 0, pointerEvents: "none" }}>
          <div
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: WIDTH,
              height: grid4x5.y,
              background: "rgba(0, 0, 0, 0.35)",
            }}
          />
          <div
            style={{
              position: "absolute",
              left: 0,
              top: grid4x5.y + grid4x5.height,
              width: WIDTH,
              height: HEIGHT - (grid4x5.y + grid4x5.height),
              background: "rgba(0, 0, 0, 0.35)",
            }}
          />
          <DebugBox
            box={{ x0: grid4x5.x, y0: grid4x5.y, x1: grid4x5.x + grid4x5.width, y1: grid4x5.y + grid4x5.height }}
            color="#00bcd4"
            label="4:5 PROFILE GRID (1080x1350)"
            dashed
          />
          <DebugBox
            box={{ x0: grid1x1.x, y0: grid1x1.y, x1: grid1x1.x + grid1x1.width, y1: grid1x1.y + grid1x1.height }}
            color="#ff9800"
            label="1:1 CENTRE CROP (1080x1080)"
            dashed
          />
          <DebugBox box={gridSafe1x1} color="#2e7d32" label="1:1 SAFE MARGIN" dashed />
          <DebugBox box={hookGeom.cardBox} color="#1565c0" label="HOOK CARD" />
          {characters.map((ch) => (
            <DebugBox key={ch.id} box={ch.faceBox} color="#d81b60" label={`FACE: ${ch.id}`} />
          ))}
          {propDisc ? <DebugBox box={propDisc.box} color="#6a1b9a" label={`PROP: ${propDisc.id}`} /> : null}
        </div>
      ) : null}
    </AbsoluteFill>
  );
};
