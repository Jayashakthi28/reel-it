/**
 * Kitchen background for the Kitchen Science example theme.
 * Tall scenery stays at frame edges (x < 110 or x > 990) so nothing overlaps character heads.
 */
import React from "react";
import { C, STROKE } from "../../lib/theme";
import { useSvgId } from "../../lib/util";

export type BgProps = { frame: number; pan: number };

const Layer: React.FC<{ pan: number; factor: number; children: React.ReactNode }> = ({ pan, factor, children }) => (
  <g transform={`translate(${pan * (1 - factor)} 0)`}>{children}</g>
);

export const KitchenBg: React.FC<BgProps> = ({ frame, pan }) => {
  const id = useSvgId("kitchen");
  const bob = Math.sin(frame / 28) * 3;
  return (
    <svg viewBox="0 0 1080 1920" width={1080} height={1920} style={{ position: "absolute", inset: 0, overflow: "visible" }}>
      <defs>
        <pattern id={`${id}-tiles`} width={90} height={54} patternUnits="userSpaceOnUse">
          <rect width={90} height={54} fill={C.white} />
          <path d="M 0 54 L 90 54 M 45 0 L 45 27 M 0 27 L 90 27 M 90 27 L 90 54" stroke="#dfd4be" strokeWidth={3} />
        </pattern>
        <pattern id={`${id}-floor`} width={120} height={120} patternUnits="userSpaceOnUse">
          <rect width={120} height={120} fill="#e9d2b0" />
          <rect width={60} height={60} fill="#dfc197" />
          <rect x={60} y={60} width={60} height={60} fill="#dfc197" />
        </pattern>
      </defs>

      {/* warm kitchen wall */}
      <Layer pan={pan} factor={0.15}>
        <rect x={-300} y={-200} width={1700} height={1400} fill="#fbf0d9" />
        {/* sunlit window on the far left edge (x < 105) */}
        <g transform="translate(-80 420)">
          <rect x={0} y={0} width={185} height={420} rx={10} fill={C.skyLight} stroke={C.ink} strokeWidth={STROKE} />
          <line x1={92} y1={0} x2={92} y2={420} stroke={C.ink} strokeWidth={5} />
          <line x1={0} y1={210} x2={185} y2={210} stroke={C.ink} strokeWidth={5} />
          <polygon points="30,40 160,40 140,180 10,180" fill="#ffffff" opacity={0.35} />
          <rect x={-10} y={420} width={210} height={26} rx={6} fill={C.wood} stroke={C.ink} strokeWidth={5} />
          {/* tiny herb pot on window sill */}
          <path d="M 105 420 L 145 420 L 140 375 L 110 375 Z" fill={C.secondary} stroke={C.ink} strokeWidth={4} />
          <g transform={`translate(125 375) rotate(${bob})`}>
            <path d="M 0 0 C -14 -24 -22 -36 -8 -44 C 4 -34 2 -14 0 0 Z" fill={C.leaf} stroke={C.ink} strokeWidth={4} />
            <path d="M 0 0 C 14 -28 24 -38 10 -46 C -2 -34 -2 -14 0 0 Z" fill={C.leaf} stroke={C.ink} strokeWidth={4} />
          </g>
        </g>
        {/* spice shelf on far right edge (x > 975) */}
        <g transform="translate(975 610)">
          <rect x={0} y={70} width={180} height={22} rx={6} fill={C.wood} stroke={C.ink} strokeWidth={5} />
          <rect x={16} y={14} width={44} height={56} rx={8} fill={C.accent} stroke={C.ink} strokeWidth={4.5} />
          <rect x={72} y={24} width={40} height={46} rx={8} fill={C.primary} stroke={C.ink} strokeWidth={4.5} />
        </g>
      </Layer>

      {/* tiled backsplash behind counter */}
      <Layer pan={pan} factor={0.35}>
        <rect x={-300} y={900} width={1700} height={280} fill={`url(#${id}-tiles)`} />
        <line x1={-300} y1={900} x2={1400} y2={900} stroke={C.ink} strokeWidth={6} />
      </Layer>

      {/* wooden countertop + cabinets + floor */}
      <Layer pan={pan} factor={0.65}>
        <rect x={-300} y={1180} width={1700} height={56} fill={C.wood} stroke={C.ink} strokeWidth={STROKE} />
        <line x1={-300} y1={1202} x2={1400} y2={1202} stroke={C.woodDark} strokeWidth={5} opacity={0.55} />
        <rect x={-300} y={1236} width={1700} height={344} fill="#87b2b5" stroke={C.ink} strokeWidth={STROKE} />
        {[-120, 140, 400, 660, 920].map((x) => (
          <g key={x}>
            <rect x={x} y={1268} width={220} height={275} rx={12} fill="#9bc2c4" stroke={C.ink} strokeWidth={5} />
            <circle cx={x + 190} cy={1380} r={9} fill={C.brass} stroke={C.ink} strokeWidth={3.5} />
          </g>
        ))}
        <rect x={-300} y={1580} width={1700} height={500} fill={`url(#${id}-floor)`} stroke={C.ink} strokeWidth={STROKE} />
      </Layer>
    </svg>
  );
};
