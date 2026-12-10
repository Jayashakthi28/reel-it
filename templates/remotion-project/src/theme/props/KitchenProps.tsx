/**
 * Kitchen Science props — original SVG art with origin at bottom-centre (0, 0), negative y up.
 */
import React from "react";
import { C, PROP_INFO } from "../../lib/theme";

export type PropComponentProps = { frame: number };

const k = {
  stroke: C.ink,
  strokeWidth: 6,
  strokeLinejoin: "round" as const,
  strokeLinecap: "round" as const,
};

export const OnionProp: React.FC<PropComponentProps> = ({ frame }) => {
  const wiggle = Math.sin(frame / 22) * 1.5;
  return (
    <g transform={`rotate(${wiggle})`}>
      <ellipse cx={0} cy={0} rx={105} ry={16} fill={C.ink} opacity={0.18} />
      {/* whole red onion */}
      <g transform="translate(-26 0)">
        <path
          d="M 0 -185 C -10 -152 -64 -128 -68 -68 C -72 -18 -36 -4 0 -4 C 36 -4 72 -18 68 -68 C 64 -128 10 -152 0 -185 Z"
          fill="#a94f78"
          {...k}
        />
        <path d="M -20 -145 C -38 -105 -42 -48 -18 -10" fill="none" stroke="#cf7ca0" strokeWidth={6} strokeLinecap="round" />
        <path d="M 16 -145 C 34 -105 38 -48 16 -10" fill="none" stroke="#85385b" strokeWidth={5} strokeLinecap="round" />
        <path d="M -10 -182 C -14 -204 -4 -212 0 -196 C 4 -212 14 -204 10 -182" fill={C.leaf} {...k} strokeWidth={4.5} />
      </g>
      {/* sliced onion half showing concentric rings */}
      <g transform="translate(52 -8) rotate(-14)">
        <ellipse cx={0} cy={-38} rx={44} ry={40} fill="#f7eef2" {...k} />
        <ellipse cx={0} cy={-38} rx={32} ry={29} fill="none" stroke="#b66087" strokeWidth={4.5} />
        <ellipse cx={0} cy={-38} rx={20} ry={18} fill="none" stroke="#cf7ca0" strokeWidth={4} />
        <ellipse cx={0} cy={-38} rx={9} ry={8} fill="#f4d47c" />
      </g>
    </g>
  );
};

export const BreadLoafProp: React.FC<PropComponentProps> = ({ frame }) => {
  const bob = Math.sin(frame / 26) * 2;
  return (
    <g transform={`translate(0 ${bob})`}>
      <ellipse cx={0} cy={2} rx={138} ry={18} fill={C.ink} opacity={0.18} />
      {/* main loaf */}
      <path
        d="M -126 -16 L -126 -62 C -126 -136 -56 -170 20 -170 C 86 -170 128 -128 128 -62 L 128 -16 C 128 -4 114 -2 98 -2 L -98 -2 C -114 -2 -126 -4 -126 -16 Z"
        fill="#d68c3e"
        {...k}
      />
      <path d="M -98 -106 C -64 -146 32 -156 84 -120" fill="none" stroke="#f2ba6d" strokeWidth={12} strokeLinecap="round" opacity={0.75} />
      {/* scoring slashes */}
      <path d="M -52 -136 L -28 -104 M -6 -144 L 18 -110 M 40 -138 L 62 -106" stroke="#9e5a1d" strokeWidth={7} strokeLinecap="round" />
      {/* front slice */}
      <g transform="translate(-48 4) rotate(-8)">
        <path
          d="M -46 -4 L -46 -64 C -54 -84 -32 -104 0 -104 C 32 -104 54 -84 46 -64 L 46 -4 Z"
          fill="#c4782b"
          {...k}
        />
        <path
          d="M -36 -12 L -36 -62 C -42 -76 -24 -92 0 -92 C 24 -92 42 -76 36 -62 L 36 -12 Z"
          fill="#faecd2"
          stroke={C.ink}
          strokeWidth={4}
        />
      </g>
    </g>
  );
};

export const SaltJarProp: React.FC<PropComponentProps> = ({ frame }) => {
  const tilt = Math.sin(frame / 24) * 2;
  return (
    <g transform={`rotate(${tilt})`}>
      <ellipse cx={0} cy={2} rx={86} ry={16} fill={C.ink} opacity={0.18} />
      {/* cork lid */}
      <path d="M -42 -218 L 42 -218 L 36 -184 L -36 -184 Z" fill="#c9935b" {...k} />
      {/* glass body */}
      <path
        d="M -50 -184 L 50 -184 L 68 -148 L 68 -20 C 68 -6 56 -2 40 -2 L -40 -2 C -56 -2 -68 -6 -68 -20 L -68 -148 Z"
        fill="#dceff2"
        {...k}
      />
      {/* salt mound inside */}
      <path d="M -58 -92 Q -22 -114 0 -100 Q 26 -116 58 -92 L 58 -14 L -58 -14 Z" fill={C.white} stroke="#c8dbe0" strokeWidth={4} />
      {/* salt sparkles */}
      <circle cx={-28} cy={-44} r={3.5} fill="#b7d2d9" />
      <circle cx={24} cy={-56} r={3.5} fill="#b7d2d9" />
      <circle cx={4} cy={-32} r={3} fill="#b7d2d9" />
      {/* glass highlight */}
      <path d="M -50 -140 L -50 -28" stroke="#ffffff" strokeWidth={8} strokeLinecap="round" opacity={0.75} />
      {/* label badge */}
      <rect x={-44} y={-88} width={88} height={42} rx={8} fill={C.paper} stroke={C.ink} strokeWidth={4.5} />
      <text x={0} y={-59} textAnchor="middle" fontWeight={800} fontSize={24} fill={C.ink}>
        SALT
      </text>
    </g>
  );
};

export const KITCHEN_PROPS: Record<string, React.FC<PropComponentProps>> = {
  onion: OnionProp,
  "bread-loaf": BreadLoafProp,
  "salt-jar": SaltJarProp,
};

export const PropView: React.FC<{ id: string; frame: number; fitW: number; fitH: number }> = ({ id, frame, fitW, fitH }) => {
  const Comp = KITCHEN_PROPS[id];
  const info = PROP_INFO[id];
  if (!Comp || !info) return null;
  const s = Math.min(fitW / info.w, fitH / info.h);
  return (
    <g transform={`scale(${s})`}>
      <Comp frame={frame} />
    </g>
  );
};
