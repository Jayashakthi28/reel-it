/**
 * Shared 2D rig system for code-drawn characters.
 *
 * Conventions
 * - Character space: origin at the feet centre, y grows downwards (SVG), units ≈ px at scale 1.
 * - "L" = the arm on the SCREEN-left, "R" = the arm on the SCREEN-right (characters are never mirrored).
 * - Arm rotation: SVG degrees applied to a bone that hangs straight down; positive = clockwise.
 * - Poses are authored either as FK (shoulder abduction + elbow flex, degrees) or as an IK hand
 *   target in character space. Both resolve to two angles which we tween between.
 * - Every random-looking motion (blinks, nods, pseudo lip-flap) is seeded => deterministic renders.
 */
import React from "react";
import { interpolate, spring } from "remotion";
import { C, STROKE } from "../lib/theme";
import { clamp, lerp, rnd, wobble } from "../lib/util";

export type HandShape = "rest" | "open" | "point" | "fist" | "palm";
export type EyeMode = "open" | "wide" | "happy" | "half" | "closed";
export type MouthShape =
  | "closed"
  | "small"
  | "wide"
  | "O"
  | "smile"
  | "laugh"
  | "smirk";

export type ArmPose =
  | {
      sh: number;
      el: number;
      hand: HandShape;
      handRot?: number;
      upperScale?: number;
    }
  | {
      ik: [number, number];
      bend: "down" | "out" | "up" | "in";
      hand: HandShape;
      handRot?: number;
      upperScale?: number;
    };

export type FacePose = {
  brow: number;
  browTilt: number;
  browAsym?: number;
  eyes: EyeMode;
  look: [number, number];
  mouth: MouthShape;
  talkHappy?: boolean;
};

export type BodyPose = {
  L: ArmPose;
  R: ArmPose;
  lean: number;
  headTilt: number;
  headLift: number;
  chest: number;
  shake?: number;
  face: FacePose;
  gesture?: number;
};

export type RigDims = {
  shoulderX: number;
  shoulderY: number;
  upper: number;
  fore: number;
  hand: number;
  neckY: number;
  headY: number;
  waistY: number;
};

export type CharacterRigProps = RigInput & {
  pose: string;
  scale?: number;
};

export type ArmAngles = { a1: number; a2: number; hand: HandShape; handRot: number; upperScale: number };

const deg = (r: number) => (r * 180) / Math.PI;
const dirAngle = (vx: number, vy: number) => deg(Math.atan2(-vx, vy));

export const solveArm = (pose: ArmPose, side: -1 | 1, d: RigDims): ArmAngles => {
  const upperScale = pose.upperScale ?? 1;
  if ("sh" in pose) {
    return {
      a1: side < 0 ? pose.sh : -pose.sh,
      a2: side < 0 ? -pose.el : pose.el,
      hand: pose.hand,
      handRot: (pose.handRot ?? 0) * -side,
      upperScale,
    };
  }
  const sx = side * d.shoulderX;
  const sy = d.shoulderY;
  const L1 = d.upper * upperScale;
  const L2 = d.fore + d.hand;
  let tx = pose.ik[0] - sx;
  let ty = pose.ik[1] - sy;
  let dist = Math.hypot(tx, ty);
  const maxR = L1 + L2 - 1;
  const minR = Math.abs(L1 - L2) + 1;
  if (dist > maxR || dist < minR) {
    const k = clamp(dist, minR, maxR) / Math.max(dist, 0.001);
    tx *= k;
    ty *= k;
    dist = Math.hypot(tx, ty);
  }
  const base = dirAngle(tx, ty);
  const a = deg(Math.acos(clamp((L1 * L1 + dist * dist - L2 * L2) / (2 * L1 * dist), -1, 1)));
  const candidates = [base + a, base - a].map((a1) => {
    const r = (a1 * Math.PI) / 180;
    const ex = -Math.sin(r) * L1;
    const ey = Math.cos(r) * L1;
    const a2abs = dirAngle(tx - ex, ty - ey);
    return { a1, ex, ey, a2: a2abs - a1 };
  });
  const score = (c: (typeof candidates)[number]) => {
    switch (pose.bend) {
      case "down":
        return c.ey;
      case "up":
        return -c.ey;
      case "out":
        return c.ex * side;
      case "in":
        return -c.ex * side;
    }
  };
  const best = score(candidates[0]) >= score(candidates[1]) ? candidates[0] : candidates[1];
  let a2 = best.a2;
  while (a2 > 180) a2 -= 360;
  while (a2 < -180) a2 += 360;
  return { a1: best.a1, a2, hand: pose.hand, handRot: (pose.handRot ?? 0) * -side, upperScale };
};

const lerpAngle = (a: number, b: number, t: number) => {
  let d = b - a;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return a + d * t;
};

export type RigInput = {
  frame: number;
  fps: number;
  speaking: boolean;
  amplitude: number;
  otherSpeaking: boolean;
  seed: string;
  lookAt: number;
  enterAt?: number;
  fromPose?: string;
};

export type RigState = {
  L: ArmAngles;
  R: ArmAngles;
  lean: number;
  headRot: number;
  headDy: number;
  breath: number;
  chest: number;
  eyeOpen: number;
  eyes: EyeMode;
  look: [number, number];
  brow: number;
  browTilt: number;
  browAsym: number;
  mouth: MouthShape;
  bob: number;
};

export const blinkOpen = (frame: number, seed: string) => {
  let t = 8 + Math.floor(rnd(seed + "b", 0) * 40);
  let i = 1;
  while (t + 6 < frame) {
    t += 55 + Math.floor(rnd(seed + "b", i) * 75);
    if (rnd(seed + "d", i) < 0.15 && t + 6 < frame) t += 7;
    i++;
  }
  const k = frame - t;
  if (k < 0 || k > 5) return 1;
  return [0.55, 0.05, 0, 0.2, 0.6, 0.9][k];
};

export const computeRig = (
  dims: RigDims,
  poses: Record<string, BodyPose>,
  poseName: string,
  inp: RigInput,
): RigState => {
  const target = poses[poseName] ?? poses.idle;
  const idle = (inp.fromPose && poses[inp.fromPose]) || poses.idle;
  const { frame, fps } = inp;
  const t = frame / fps;
  const enter = inp.enterAt ?? 2;
  const s = spring({ frame: frame - enter, fps, config: { damping: 11, stiffness: 140, mass: 0.8 } });
  const antic = interpolate(frame - enter, [-4, 0, 3], [0, 1, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const amp = inp.speaking ? inp.amplitude : 0;
  const gesture = target.gesture ?? 0;

  const arm = (side: -1 | 1) => {
    const key = side < 0 ? "L" : "R";
    const from = solveArm(idle[key], side, dims);
    const to = solveArm(target[key], side, dims);
    const sp = key === "L" ? s : spring({ frame: frame - enter - 2, fps, config: { damping: 11, stiffness: 140, mass: 0.8 } });
    const g =
      gesture *
      (inp.speaking ? 1 : 0.15) *
      (Math.sin(t * 3.1 + (side < 0 ? 0 : 1.9)) * 7 + amp * 14 * Math.sin(t * 7.3 + side));
    const idleSwing = Math.sin(t * 1.1 + side) * 1.6;
    return {
      a1: lerpAngle(from.a1, to.a1, sp) + idleSwing - side * g * 0.35,
      a2: lerpAngle(from.a2, to.a2, sp) + side * g,
      hand: sp > 0.4 ? to.hand : from.hand,
      handRot: lerp(from.handRot, to.handRot, sp),
      upperScale: lerp(from.upperScale, to.upperScale, clamp(sp)),
    } as ArmAngles;
  };

  const breath = Math.sin((t * Math.PI * 2) / 3.4 + rnd(inp.seed, 9) * 6);
  const shake = (target.shake ?? 0) * Math.sin(t * 22) * (inp.speaking ? 1 : 0.5);

  let bob = amp * 5 * Math.sin(t * 9.0);
  if (!inp.speaking && inp.otherSpeaking) {
    const nodPhase = (frame + Math.floor(rnd(inp.seed, 3) * 40)) % 70;
    bob += nodPhase < 12 ? Math.sin((nodPhase / 12) * Math.PI) * 4 : 0;
  }

  const f = target.face;
  const dartPhase = Math.floor((frame + rnd(inp.seed, 5) * 60) / 50);
  const dart = rnd(inp.seed + "dart", dartPhase) < 0.25 ? (rnd(inp.seed + "dx", dartPhase) - 0.5) * 1.2 : 0;
  const look: [number, number] = [
    clamp(f.look[0] + inp.lookAt * 0.55 + dart, -1, 1),
    f.look[1],
  ];

  const blink = blinkOpen(frame, inp.seed);
  const eyes = f.eyes;
  let eyeOpen = blink * (eyes === "half" ? 0.6 : 1);
  if (eyes === "closed") eyeOpen = 0;

  let mouth: MouthShape = f.mouth;
  if (inp.speaking) {
    const a = amp;
    const variant = rnd(inp.seed + "m", Math.floor(frame / 3));
    if (a < 0.09) mouth = f.talkHappy ? "smile" : "closed";
    else if (a < 0.3) mouth = variant < 0.2 ? "O" : "small";
    else if (f.talkHappy) mouth = "laugh";
    else mouth = variant < 0.18 ? "O" : "wide";
  }

  return {
    L: arm(-1),
    R: arm(1),
    lean: lerp(idle.lean, target.lean, s) + Math.sin(t * 0.9 + rnd(inp.seed, 1) * 5) * 0.5 + shake * 0.4,
    headRot:
      lerp(idle.headTilt, target.headTilt, s) +
      wobble(t * 0.8, rnd(inp.seed, 2) * 10) * 1.8 +
      shake +
      amp * 2.5 * Math.sin(t * 6.1),
    headDy: lerp(idle.headLift, target.headLift, s) + bob - antic * 4 + breath * 1.2,
    breath,
    chest: lerp(idle.chest, target.chest, s),
    eyeOpen,
    eyes,
    look,
    brow: lerp(idle.face.brow, f.brow, s) - amp * 4,
    browTilt: lerp(idle.face.browTilt, f.browTilt, s),
    browAsym: lerp(idle.face.browAsym ?? 0, f.browAsym ?? 0, s),
    mouth,
    bob,
  };
};

export const pseudoAmplitude = (frame: number, seed: string, activeFrames: number) => {
  if (frame < 0 || frame >= activeFrames) return 0;
  const syll = Math.floor(frame / 4);
  const word = Math.floor(frame / 17);
  const gap = rnd(seed + "w", word) < 0.18 && frame % 17 < 6;
  if (gap) return 0.02;
  const a = rnd(seed + "s", syll);
  const b = rnd(seed + "s", syll + 1);
  const k = (frame % 4) / 4;
  return clamp(lerp(a, b, k) * 0.85 + 0.05);
};

export const limbPath = (len: number, w0: number, w1: number) => {
  const a = w0 / 2;
  const b = w1 / 2;
  return `M ${-a} 0 C ${-a} ${-a * 1.3} ${a} ${-a * 1.3} ${a} 0 L ${b} ${len} C ${b} ${len + b * 1.3} ${-b} ${len + b * 1.3} ${-b} ${len} Z`;
};

export type Mode = "ink" | "fill";

export const Part: React.FC<{
  d: string;
  fill: string;
  mode: Mode;
  w?: number;
  transform?: string;
}> = ({ d, fill, mode, w = STROKE, transform }) =>
  mode === "ink" ? (
    <path d={d} fill={C.ink} stroke={C.ink} strokeWidth={w * 2} strokeLinejoin="round" transform={transform} />
  ) : (
    <path d={d} fill={fill} transform={transform} />
  );

type HandPart = { d: string; t?: string; own?: boolean };

export const handParts = (shape: HandShape, side: -1 | 1): { parts: HandPart[]; lines: string } => {
  const th = -side;
  const mitten =
    "M -26 0 L -28 46 C -29 60 -28 74 -25 84 C -23 92 -12 92 -12 84 C -11 94 1 94 1 86 C 2 96 14 96 14 86 C 16 92 27 90 27 80 C 29 64 29 48 27 38 L 25 0 Z";
  const thumbOpen = `M ${th * 22} 8 C ${th * 46} 8 ${th * 60} 28 ${th * 54} 42 C ${th * 48} 52 ${th * 34} 44 ${th * 22} 34 Z`;
  switch (shape) {
    case "fist":
      return {
        parts: [
          { d: "M -26 0 C -32 16 -30 42 -16 52 C -4 60 16 58 24 46 C 32 32 30 12 24 0 Z" },
          { d: `M ${th * 10} 18 C ${th * 22} 12 ${th * 34} 18 ${th * 32} 30 C ${th * 30} 40 ${th * 16} 40 ${th * 6} 36 Z`, own: true },
        ],
        lines: "M -18 44 Q -12 50 -4 46 M -2 47 Q 6 52 12 44",
      };
    case "point": {
      const fx = -th * 9;
      return {
        parts: [
          { d: "M -26 0 C -32 16 -30 42 -16 50 C -4 56 16 54 24 44 C 32 30 30 10 24 0 Z" },
          { d: `M ${fx - 9} 30 L ${fx - 9} 78 C ${fx - 9} 90 ${fx + 9} 90 ${fx + 9} 78 L ${fx + 9} 30 Z`, own: true },
          { d: `M ${th * 12} 8 C ${th * 32} 4 ${th * 42} 18 ${th * 36} 30 C ${th * 30} 38 ${th * 18} 34 ${th * 8} 30 Z`, own: true },
        ],
        lines: `M ${-th * 22} 38 Q ${-th * 14} 46 ${-th * 2} 44 M ${th * 4} 46 Q ${th * 12} 50 ${th * 20} 42 M ${fx - 6} 64 L ${fx + 6} 64`,
      };
    }
    case "palm":
    case "open":
      return {
        parts: [{ d: mitten }, { d: thumbOpen, own: true }],
        lines: "M -12 84 L -12 54 M 1 86 L 1 52 M 14 86 L 14 54 M -16 28 Q 0 38 16 28",
      };
    case "rest":
    default:
      return {
        parts: [
          { d: "M -22 0 C -28 18 -27 44 -20 60 C -15 72 -2 76 8 74 C 20 71 25 58 25 42 C 26 24 24 10 21 0 Z" },
          { d: `M ${th * 12} 6 C ${th * 26} 8 ${th * 30} 26 ${th * 24} 40 C ${th * 18} 44 ${th * 12} 36 ${th * 10} 26 Z`, own: true },
        ],
        lines: "M -8 56 L -8 70 M 4 58 L 4 73 M 15 54 L 15 66",
      };
  }
};

export type ArmLook = {
  sleeveLen: number;
  sleeveW0: number;
  sleeveW1: number;
  armW0: number;
  armW1: number;
  foreW0: number;
  foreW1: number;
  sleeve: string;
  sleeveShade: string;
  skin: string;
  skinShade: string;
  bangles?: boolean;
  sleeveTrim?: string;
  handScale?: number;
};

export const Arm: React.FC<{
  side: -1 | 1;
  ang: ArmAngles;
  dims: RigDims;
  look: ArmLook;
  mode: Mode;
}> = ({ side, ang, dims, look, mode }) => {
  const up = dims.upper * ang.upperScale;
  const hand = handParts(ang.hand, side);
  const hs = look.handScale ?? 1;
  return (
    <g transform={`translate(${side * dims.shoulderX} ${dims.shoulderY}) rotate(${ang.a1})`}>
      <g transform={`scale(1 ${ang.upperScale})`}>
        <Part d={limbPath(dims.upper, look.armW0, look.armW1)} fill={look.skin} mode={mode} />
      </g>
      <g transform={`translate(0 ${up}) rotate(${ang.a2})`}>
        <Part d={limbPath(dims.fore, look.foreW0, look.foreW1)} fill={look.skin} mode={mode} />
        <g transform={`translate(0 ${dims.fore - 6}) rotate(${ang.handRot}) scale(${hs})`}>
          {hand.parts.map((p, i) => (
            <Part key={i} d={p.d} transform={p.t} fill={look.skin} mode={mode} w={STROKE * 0.85} />
          ))}
          {mode === "fill" ? (
            <>
              <path d="M -14 16 Q 0 24 14 16" fill="none" stroke={look.skinShade} strokeWidth={6} strokeLinecap="round" opacity={0.7} />
              <path d={hand.lines} fill="none" stroke={C.ink} strokeWidth={3.4} strokeLinecap="round" />
              {hand.parts
                .filter((p) => p.own)
                .map((p, i) => (
                  <path key={i} d={p.d} transform={p.t} fill={look.skin} stroke={C.ink} strokeWidth={4.5} strokeLinejoin="round" />
                ))}
            </>
          ) : null}
        </g>
        {mode === "fill" ? (
          <>
            <path
              d={`M ${(side * look.foreW0) / 2 - side * 9} 8 L ${(side * look.foreW1) / 2 - side * 7} ${dims.fore - 10}`}
              stroke={look.skinShade}
              strokeWidth={9}
              strokeLinecap="round"
            />
            {look.bangles ? (
              <g>
                {[0, 1, 2].map((i) => (
                  <rect
                    key={i}
                    x={-look.foreW1 / 2 - 4}
                    y={dims.fore - 30 + i * 9}
                    width={look.foreW1 + 8}
                    height={6}
                    rx={3}
                    fill={i === 1 ? C.secondary : C.brass}
                    stroke={C.ink}
                    strokeWidth={2}
                  />
                ))}
              </g>
            ) : null}
          </>
        ) : null}
      </g>
      <Part
        d={`M ${-look.sleeveW0 / 2} -6 C ${-look.sleeveW0 / 2} -40 ${look.sleeveW0 / 2} -40 ${look.sleeveW0 / 2} -6 L ${look.sleeveW1 / 2} ${look.sleeveLen} L ${-look.sleeveW1 / 2} ${look.sleeveLen + 3} Z`}
        fill={look.sleeve}
        mode={mode}
        transform={`scale(1 ${Math.max(0.75, ang.upperScale)})`}
      />
      {mode === "fill" ? (
        <g transform={`scale(1 ${Math.max(0.75, ang.upperScale)})`}>
          <path
            d={`M ${(side * look.sleeveW0) / 2 - side * 10} 0 L ${(side * look.sleeveW1) / 2 - side * 9} ${look.sleeveLen - 4}`}
            stroke={look.sleeveShade}
            strokeWidth={14}
            strokeLinecap="round"
          />
          {look.sleeveTrim ? (
            <path
              d={`M ${-look.sleeveW1 / 2 + 2} ${look.sleeveLen - 5} L ${look.sleeveW1 / 2 - 2} ${look.sleeveLen - 7}`}
              stroke={look.sleeveTrim}
              strokeWidth={8}
            />
          ) : null}
          <path
            d={`M ${-look.sleeveW1 / 2 + 1} ${look.sleeveLen + 1} L ${look.sleeveW1 / 2 - 1} ${look.sleeveLen - 1}`}
            stroke={C.ink}
            strokeWidth={4}
            strokeLinecap="round"
          />
        </g>
      ) : null}
    </g>
  );
};

export const Eye: React.FC<{
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  iris: number;
  irisColor: string;
  open: number;
  mode: EyeMode;
  look: [number, number];
  skin: string;
  lash?: -1 | 1 | 0;
  crinkle?: boolean;
}> = ({ id, x, y, w, h, iris, irisColor, open, mode, look, skin, lash = 0, crinkle }) => {
  const hw = w / 2;
  const scale = mode === "wide" ? 1.18 : 1;
  if (mode === "happy" || open <= 0.02) {
    const happy = mode === "happy";
    return (
      <g transform={`translate(${x} ${y})`}>
        <path
          d={happy ? `M ${-hw} ${h * 0.2} Q 0 ${-h * 0.85} ${hw} ${h * 0.2}` : `M ${-hw} 0 Q 0 ${h * 0.55} ${hw} 0`}
          fill="none"
          stroke={C.ink}
          strokeWidth={5.5}
          strokeLinecap="round"
        />
        {lash ? (
          <path d={`M ${lash * hw} ${happy ? h * 0.2 : 0} l ${lash * 8} ${-5}`} stroke={C.ink} strokeWidth={4} strokeLinecap="round" />
        ) : null}
        {crinkle ? (
          <path
            d={`M ${-hw - 6} 2 l -9 -4 M ${-hw - 6} 8 l -9 4 M ${hw + 6} 2 l 9 -4 M ${hw + 6} 8 l 9 4`}
            stroke={C.ink}
            strokeWidth={3}
            strokeLinecap="round"
            opacity={0.75}
          />
        ) : null}
      </g>
    );
  }
  const almond = `M ${-hw} 0 Q 0 ${-h} ${hw} 0 Q 0 ${h * 0.78} ${-hw} 0 Z`;
  const lidCtrl = lerp(h * 0.5, -h * 1.05, open);
  const ix = look[0] * hw * 0.32;
  const iy = look[1] * h * 0.22 + h * 0.02;
  return (
    <g transform={`translate(${x} ${y}) scale(${scale})`}>
      <defs>
        <clipPath id={id}>
          <path d={almond} />
        </clipPath>
      </defs>
      <path d={almond} fill={C.white} />
      <g clipPath={`url(#${id})`}>
        <circle cx={ix} cy={iy} r={mode === "wide" ? iris * 0.85 : iris} fill={irisColor} />
        <circle cx={ix} cy={iy} r={(mode === "wide" ? iris * 0.85 : iris) * 0.5} fill="#120b08" />
        <circle cx={ix - iris * 0.35} cy={iy - iris * 0.4} r={iris * 0.3} fill="#fff" />
        <path d={`M ${-hw - 4} ${-h} L ${hw + 4} ${-h} L ${hw + 4} 0 Q 0 ${lidCtrl} ${-hw - 4} 0 Z`} fill={skin} />
      </g>
      <path d={`M ${-hw - 2} 1 Q 0 ${lidCtrl} ${hw + 2} 1`} fill="none" stroke={C.ink} strokeWidth={6} strokeLinecap="round" />
      <path d={`M ${-hw * 0.7} ${h * 0.36} Q 0 ${h * 0.5} ${hw * 0.7} ${h * 0.36}`} fill="none" stroke={C.ink} strokeWidth={2.2} opacity={0.5} />
      {lash ? (
        <path d={`M ${lash * (hw + 1)} 0 l ${lash * 9} ${-7} M ${lash * (hw - 5)} ${-h * 0.32} l ${lash * 6} ${-8}`} stroke={C.ink} strokeWidth={3.5} strokeLinecap="round" />
      ) : null}
      {crinkle ? (
        <path
          d={`M ${-hw - 5} 3 l -8 -3 M ${-hw - 5} 8 l -8 4 M ${hw + 5} 3 l 8 -3 M ${hw + 5} 8 l 8 4`}
          stroke={C.ink}
          strokeWidth={2.6}
          strokeLinecap="round"
          opacity={0.7}
        />
      ) : null}
    </g>
  );
};

export const Mouth: React.FC<{
  shape: MouthShape;
  w: number;
  lip?: string;
  inner?: string;
}> = ({ shape, w, lip, inner = "#5a1e18" }) => {
  const hw = w / 2;
  const stroke = { stroke: C.ink, strokeWidth: 5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  const tongue = "#d0685a";
  switch (shape) {
    case "closed":
      return (
        <g>
          {lip ? <path d={`M ${-hw} 0 Q 0 -6 ${hw} 0 Q 0 10 ${-hw} 0 Z`} fill={lip} /> : null}
          <path d={`M ${-hw} 0 Q 0 6 ${hw} 0`} fill="none" {...stroke} />
        </g>
      );
    case "smile":
      return (
        <g>
          {lip ? <path d={`M ${-hw - 2} -2 Q 0 14 ${hw + 2} -2 Q 0 6 ${-hw - 2} -2 Z`} fill={lip} /> : null}
          <path d={`M ${-hw - 2} -3 Q 0 15 ${hw + 2} -3`} fill="none" {...stroke} />
          <path d={`M ${-hw - 6} -6 Q ${-hw - 2} -2 ${-hw} 2 M ${hw + 6} -6 Q ${hw + 2} -2 ${hw} 2`} fill="none" {...stroke} strokeWidth={3} />
        </g>
      );
    case "smirk":
      return (
        <g>
          {lip ? <path d={`M ${-hw} 2 Q 0 6 ${hw} -6 Q 4 10 ${-hw} 2 Z`} fill={lip} /> : null}
          <path d={`M ${-hw} 2 Q 2 8 ${hw} -6`} fill="none" {...stroke} />
          <path d={`M ${hw + 2} -10 Q ${hw + 4} -5 ${hw} -2`} fill="none" {...stroke} strokeWidth={3} />
        </g>
      );
    case "small":
      return (
        <g>
          <path d={`M ${-hw * 0.7} -2 Q 0 -8 ${hw * 0.7} -2 Q 0 16 ${-hw * 0.7} -2 Z`} fill={inner} {...stroke} strokeWidth={4.5} />
          <path d={`M ${-hw * 0.3} 6 Q 0 3 ${hw * 0.3} 6 Q 0 10 ${-hw * 0.3} 6 Z`} fill={tongue} />
          {lip ? <path d={`M ${-hw * 0.7} -2 Q 0 -8 ${hw * 0.7} -2`} fill="none" stroke={lip} strokeWidth={3} /> : null}
        </g>
      );
    case "O":
      return (
        <g>
          <ellipse cx={0} cy={4} rx={hw * 0.42} ry={hw * 0.55} fill={inner} {...stroke} strokeWidth={4.5} />
          <ellipse cx={0} cy={4 + hw * 0.3} rx={hw * 0.25} ry={hw * 0.18} fill={tongue} />
        </g>
      );
    case "laugh":
      return (
        <g>
          <path d={`M ${-hw - 4} -4 Q 0 0 ${hw + 4} -4 Q ${hw} ${hw * 1.25} 0 ${hw * 1.25} Q ${-hw} ${hw * 1.25} ${-hw - 4} -4 Z`} fill={inner} {...stroke} />
          <path d={`M ${-hw + 2} -2 Q 0 2 ${hw - 2} -2 L ${hw - 6} 6 Q 0 9 ${-hw + 6} 6 Z`} fill="#fffaf0" />
          <path d={`M ${-hw * 0.5} ${hw * 1.05} Q 0 ${hw * 0.6} ${hw * 0.5} ${hw * 1.05} Q 0 ${hw * 1.2} ${-hw * 0.5} ${hw * 1.05} Z`} fill={tongue} />
        </g>
      );
    case "wide":
    default:
      return (
        <g>
          <path d={`M ${-hw} -3 Q 0 -8 ${hw} -3 Q ${hw * 0.8} ${hw * 1.1} 0 ${hw * 1.1} Q ${-hw * 0.8} ${hw * 1.1} ${-hw} -3 Z`} fill={inner} {...stroke} />
          <path d={`M ${-hw + 5} -2 Q 0 -6 ${hw - 5} -2 L ${hw - 8} 5 Q 0 7 ${-hw + 8} 5 Z`} fill="#fffaf0" />
          <path d={`M ${-hw * 0.45} ${hw * 0.9} Q 0 ${hw * 0.55} ${hw * 0.45} ${hw * 0.9} Q 0 ${hw * 1.05} ${-hw * 0.45} ${hw * 0.9} Z`} fill={tongue} />
        </g>
      );
  }
};

export const Brow: React.FC<{
  side: -1 | 1;
  x: number;
  y: number;
  len: number;
  thick: number;
  tilt: number;
  arch: number;
  color: string;
}> = ({ side, x, y, len, thick, tilt, arch, color }) => {
  const h = len / 2;
  return (
    <g transform={`translate(${x} ${y}) rotate(${-side * tilt})`}>
      <path
        d={`M ${-h} ${side < 0 ? 4 : 0} Q 0 ${-arch} ${h} ${side < 0 ? 0 : 4}`}
        fill="none"
        stroke={C.ink}
        strokeWidth={thick + 5}
        strokeLinecap="round"
      />
      <path
        d={`M ${-h} ${side < 0 ? 4 : 0} Q 0 ${-arch} ${h} ${side < 0 ? 0 : 4}`}
        fill="none"
        stroke={color}
        strokeWidth={thick}
        strokeLinecap="round"
      />
    </g>
  );
};

export const HalftoneDefs: React.FC<{ id: string; color: string; size?: number; r?: number }> = ({ id, color, size = 12, r = 2.6 }) => (
  <pattern id={id} width={size} height={size} patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
    <circle cx={size / 2} cy={size / 2} r={r} fill={color} />
  </pattern>
);
