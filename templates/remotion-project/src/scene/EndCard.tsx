import React from "react";
import { AbsoluteFill, interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import { BACKGROUNDS, BRAND, C, captionFont, CHARACTER_IDS, CHARACTERS, displayFont, SAFE, THEME } from "../lib/theme";
import { BACKGROUND_COMPONENTS, CHARACTER_COMPONENTS } from "../theme/registry";

const Emblem: React.FC<{ kind: "atom" | "sparkle" | "none" }> = ({ kind }) => {
  if (kind === "none") return null;
  if (kind === "sparkle") {
    return (
      <svg width={130} height={110} viewBox="-65 -55 130 110" style={{ marginBottom: -8 }}>
        <path
          d="M 0 -48 L 12 -12 L 48 0 L 12 12 L 0 48 L -12 12 L -48 0 L -12 -12 Z"
          fill={C.accent}
          stroke={C.ink}
          strokeWidth={7}
          strokeLinejoin="round"
        />
      </svg>
    );
  }
  return (
    <svg width={150} height={110} viewBox="-75 -55 150 110" style={{ marginBottom: -8 }}>
      <ellipse cx={0} cy={0} rx={56} ry={22} fill="none" stroke={C.ink} strokeWidth={9} transform="rotate(-28)" />
      <ellipse cx={0} cy={0} rx={56} ry={22} fill="none" stroke={C.primary} strokeWidth={4} transform="rotate(-28)" />
      <ellipse cx={0} cy={0} rx={56} ry={22} fill="none" stroke={C.ink} strokeWidth={9} transform="rotate(28)" />
      <ellipse cx={0} cy={0} rx={56} ry={22} fill="none" stroke={C.accent} strokeWidth={4} transform="rotate(28)" />
      <circle cx={0} cy={0} r={14} fill={C.secondary} stroke={C.ink} strokeWidth={6} />
    </svg>
  );
};

/** Closing card: pack brand wordmark + tagline + CTA, with pack characters waving goodbye. */
export const EndCard: React.FC<{ cta: string; seed: string }> = ({ cta, seed }) => {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const bgId = THEME.endCard?.background && BACKGROUND_COMPONENTS[THEME.endCard.background]
    ? THEME.endCard.background
    : (BACKGROUNDS[0] ?? Object.keys(BACKGROUND_COMPONENTS)[0]);
  const Bg = BACKGROUND_COMPONENTS[bgId];
  const logo = spring({ frame: frame - 1, fps, config: { damping: 10, stiffness: 150 } });
  const ctaIn = spring({ frame: frame - 14, fps, config: { damping: 14 } });
  const common = { fps, amplitude: 0, otherSpeaking: false, speaking: false };
  const pose = THEME.endCard?.pose ?? "laugh";
  const emblemKind = THEME.endCard?.emblem ?? "atom";

  return (
    <AbsoluteFill style={{ background: C.paper }}>
      <div style={{ position: "absolute", left: 22, top: 22, right: 22, bottom: 22, overflow: "hidden", border: `9px solid ${C.ink}`, borderRadius: 6 }}>
        <div style={{ position: "absolute", left: -31, top: -31, width: 1080, height: 1920 }}>
          {Bg ? <Bg frame={frame} pan={0} /> : null}
          {CHARACTER_IDS.map((cid, idx) => {
            const Comp = CHARACTER_COMPONENTS[cid];
            const def = CHARACTERS[cid];
            if (!Comp || !def) return null;
            const isLeft = def.slot === "left" || (def.slot !== "right" && idx === 0);
            const scale = (isLeft ? 0.84 : 0.82) * (def.scale ?? 1);
            const x = isLeft ? 300 : 790;
            const feetY = isLeft ? 2010 : 1990;
            const lookAt = isLeft ? 0.6 : -0.6;
            const charPose = def.poses.includes(pose) ? pose : (def.poses[0] ?? "idle");
            return (
              <div key={cid} style={{ position: "absolute", left: x - 350 * scale, top: feetY - 1260 * scale }}>
                <Comp pose={charPose} frame={frame + 40} seed={`${seed}-end-${cid}`} lookAt={lookAt} scale={scale} {...common} />
              </div>
            );
          })}
        </div>
      </div>
      <div style={{ position: "absolute", top: SAFE.top + 60, left: 0, right: 0, display: "flex", flexDirection: "column", alignItems: "center" }}>
        <div style={{ scale: String(logo), rotate: "-3deg", display: "flex", flexDirection: "column", alignItems: "center" }}>
          <Emblem kind={emblemKind} />
          <div
            style={{
              fontFamily: displayFont,
              fontWeight: 700,
              fontSize: BRAND.name.length > 12 ? 110 : 140,
              lineHeight: 1.1,
              color: C.paper,
              WebkitTextStroke: `20px ${C.ink}`,
              paintOrder: "stroke fill",
              textShadow: `0 12px 0 ${C.ink}`,
              textAlign: "center",
            }}
          >
            {BRAND.name}
          </div>
          {BRAND.tagline ? (
            <div style={{ fontFamily: captionFont, fontWeight: 800, fontSize: 38, color: C.ink, marginTop: 8, textAlign: "center" }}>
              {BRAND.tagline}
            </div>
          ) : null}
        </div>
        <div
          style={{
            marginTop: 48,
            maxWidth: SAFE.right - SAFE.left - 20,
            translate: `0px ${interpolate(ctaIn, [0, 1], [80, 0])}px`,
            opacity: ctaIn,
            background: C.white,
            border: `7px solid ${C.ink}`,
            borderRadius: 26,
            boxShadow: `10px 12px 0 ${C.ink}`,
            padding: "22px 34px",
            fontFamily: captionFont,
            fontWeight: 800,
            fontSize: 50,
            lineHeight: 1.35,
            textAlign: "center",
            color: C.ink,
          }}
        >
          {cta}
        </div>
      </div>
    </AbsoluteFill>
  );
};
