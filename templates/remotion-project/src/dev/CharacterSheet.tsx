import React from "react";
import { AbsoluteFill, useCurrentFrame, useVideoConfig } from "remotion";
import { C, CHARACTER_IDS, CHARACTERS, displayFont, PROPS } from "../lib/theme";
import { CHARACTER_COMPONENTS, PropView } from "../theme/registry";

/** QA sheet: every pose of one pack character. */
export const CharacterSheet: React.FC<{ who?: string; speaking?: boolean }> = ({ who = CHARACTER_IDS[0], speaking = false }) => {
  const frame = useCurrentFrame() + 30;
  const { fps } = useVideoConfig();
  const def = CHARACTERS[who];
  const Comp = CHARACTER_COMPONENTS[who];
  if (!def || !Comp) {
    return <AbsoluteFill style={{ background: C.paper, justifyContent: "center", alignItems: "center", fontFamily: displayFont, fontSize: 40, color: C.ink }}>Unknown character: {who}</AbsoluteFill>;
  }
  const poses = def.poses;
  return (
    <AbsoluteFill style={{ background: C.paper }}>
      <div style={{ display: "flex", flexWrap: "wrap", padding: 20, gap: 0 }}>
        {poses.map((p, i) => (
          <div key={p} style={{ width: 520, height: 920, position: "relative", overflow: "hidden" }}>
            <div style={{ position: "absolute", left: 0, bottom: 10, width: 520, display: "flex", justifyContent: "center" }}>
              <Comp
                pose={p}
                frame={frame}
                fps={fps}
                speaking={speaking}
                amplitude={speaking ? 0.5 + 0.3 * Math.sin(i) : 0}
                otherSpeaking={false}
                seed={`${who}-${p}`}
                lookAt={def.slot === "right" ? -1 : 1}
                scale={0.68}
              />
            </div>
            <div style={{ position: "absolute", top: 10, left: 16, fontFamily: displayFont, fontSize: 34, color: C.ink }}>{p}</div>
          </div>
        ))}
      </div>
    </AbsoluteFill>
  );
};

/** Close-up of pack characters for checking face expressions. */
export const FaceSheet: React.FC = () => {
  const { fps } = useVideoConfig();
  const frame = useCurrentFrame() + 30;
  return (
    <AbsoluteFill style={{ background: C.paper, flexDirection: "row" }}>
      {CHARACTER_IDS.slice(0, 2).map((cid, idx) => {
        const Comp = CHARACTER_COMPONENTS[cid];
        const def = CHARACTERS[cid];
        if (!Comp || !def) return null;
        return (
          <div key={cid} style={{ position: "absolute", left: idx === 0 ? -340 : 360, top: idx === 0 ? -360 : -520 }}>
            <Comp pose="talk" frame={frame} fps={fps} speaking={idx === 0} amplitude={idx === 0 ? 0.5 : 0} otherSpeaking={idx === 1} seed={`face-${cid}`} lookAt={idx === 0 ? 1 : -1} scale={1.9} />
          </div>
        );
      })}
    </AbsoluteFill>
  );
};

/** All props from the active pack inventory in one sheet. */
export const LibrarySheet: React.FC = () => {
  const frame = useCurrentFrame() + 20;
  return (
    <AbsoluteFill style={{ background: C.paper }}>
      <svg width={2000} height={Math.max(1000, Math.ceil(PROPS.length / 4) * 500 + 100)}>
        {PROPS.map((p, i) => (
          <g key={p} transform={`translate(${250 + (i % 4) * 500} ${450 + Math.floor(i / 4) * 500})`}>
            <PropView id={p} frame={frame} fitW={420} fitH={360} />
            <text x={0} y={40} textAnchor="middle" fontFamily={displayFont} fontSize={30} fill={C.ink}>
              {p}
            </text>
          </g>
        ))}
      </svg>
    </AbsoluteFill>
  );
};
