/**
 * Mira — curious kid character for the Kitchen Science example theme.
 * Origin at feet centre (0, 0), negative y goes up. Never mirrored.
 */
import React from "react";
import {
  Arm,
  type ArmLook,
  type BodyPose,
  Brow,
  type CharacterRigProps,
  computeRig,
  Eye,
  type FacePose,
  Mouth,
  Part,
  type RigDims,
} from "../../characters/rig";
import { C, STROKE } from "../../lib/theme";
import { useSvgId } from "../../lib/util";

export const MIRA_DIMS: RigDims = {
  shoulderX: 88,
  shoulderY: -620,
  upper: 140,
  fore: 120,
  hand: 28,
  neckY: -660,
  headY: -765,
  waistY: -405,
};

const SKIN = "#d79b73";
const SKIN_SHADE = "#b97b55";
const HAIR = "#2f2224";
const HAIR_HI = "#4c383b";
const TEE = "#f4b942";
const TEE_SHADE = "#cf9420";
const OVERALLS = "#4a90a4";
const OVERALLS_SHADE = "#2f6779";
const SHOE = "#e05a47";

const ARM_LOOK: ArmLook = {
  sleeveLen: 74,
  sleeveW0: 58,
  sleeveW1: 52,
  armW0: 38,
  armW1: 34,
  foreW0: 34,
  foreW1: 28,
  sleeve: TEE,
  sleeveShade: TEE_SHADE,
  skin: SKIN,
  skinShade: SKIN_SHADE,
  handScale: 0.98,
};

const idleFace: FacePose = { brow: 0, browTilt: 0, eyes: "open", look: [0, 0], mouth: "smile" };

export const MIRA_POSES: Record<string, BodyPose> = {
  idle: {
    L: { sh: 8, el: 10, hand: "rest" },
    R: { sh: 8, el: 10, hand: "rest" },
    lean: 0,
    headTilt: 1,
    headLift: 0,
    chest: 0,
    face: { ...idleFace },
  },
  talk: {
    L: { sh: 16, el: 72, hand: "open", handRot: -12 },
    R: { sh: 10, el: 16, hand: "rest" },
    lean: 1,
    headTilt: 3,
    headLift: -2,
    chest: 0.15,
    gesture: 1,
    face: { brow: -4, browTilt: 3, eyes: "open", look: [0, 0], mouth: "closed" },
  },
  point: {
    L: { sh: 10, el: 18, hand: "rest" },
    R: { sh: 72, el: 6, hand: "point", handRot: -12 },
    lean: 2,
    headTilt: 4,
    headLift: -3,
    chest: 0.2,
    gesture: 0.35,
    face: { brow: -6, browTilt: 4, eyes: "wide", look: [0.5, -0.1], mouth: "closed" },
  },
  laugh: {
    L: { sh: 32, el: 62, hand: "open", handRot: 12 },
    R: { sh: 32, el: 62, hand: "open", handRot: -12 },
    lean: -2,
    headTilt: -6,
    headLift: -6,
    chest: 0.3,
    shake: 1.5,
    gesture: 0.4,
    face: { brow: -6, browTilt: 0, eyes: "happy", look: [0, 0], mouth: "laugh", talkHappy: true },
  },
  think: {
    L: { sh: 12, el: 30, hand: "rest" },
    R: { ik: [36, -655], bend: "down", hand: "fist", handRot: 18, upperScale: 0.85 },
    lean: -1,
    headTilt: 7,
    headLift: -2,
    chest: 0,
    face: { brow: -5, browTilt: 5, browAsym: -5, eyes: "open", look: [-0.3, -0.5], mouth: "small" },
  },
  surprised: {
    L: { sh: 42, el: 96, hand: "open", handRot: 18 },
    R: { sh: 42, el: 96, hand: "open", handRot: 18 },
    lean: -2,
    headTilt: -3,
    headLift: -6,
    chest: 0.2,
    face: { brow: -10, browTilt: 8, eyes: "wide", look: [0, 0], mouth: "O" },
  },
  proud: {
    L: { ik: [-105, -420], bend: "out", hand: "fist", handRot: -20 },
    R: { ik: [105, -420], bend: "out", hand: "fist", handRot: -20 },
    lean: -1,
    headTilt: -4,
    headLift: -6,
    chest: 0.4,
    face: { brow: -4, browTilt: -3, eyes: "happy", look: [0, 0], mouth: "smile", talkHappy: true },
  },
};

export const Mira: React.FC<CharacterRigProps> = ({ scale = 1, ...inp }) => {
  const id = useSvgId("mira");
  const r = computeRig(MIRA_DIMS, MIRA_POSES, inp.pose, inp);

  const legL = "M -62 -395 L -72 -65 L -22 -65 L -16 -395 Z";
  const legR = "M 16 -395 L 22 -65 L 72 -65 L 62 -395 Z";
  const shoeL = "M -84 -68 L -18 -68 C -10 -46 -12 -10 -22 -4 L -94 -4 C -102 -12 -96 -44 -84 -68 Z";
  const shoeR = "M 18 -68 L 84 -68 C 96 -44 102 -12 94 -4 L 22 -4 C 12 -10 10 -46 18 -68 Z";
  const torso = `M ${-82 - r.chest * 6} -642 C ${-88 - r.chest * 8} -555 -84 -465 -76 -392 L 76 -392 C 84 -465 ${88 + r.chest * 8} -555 ${82 + r.chest * 6} -642 C 42 -664 -42 -664 ${-82 - r.chest * 6} -642 Z`;
  const bib = "M -58 -578 L 58 -578 L 66 -392 L -66 -392 Z";

  const drawBody = (mode: "ink" | "fill") => (
    <>
      <Part d={legL} fill={OVERALLS} mode={mode} />
      <Part d={legR} fill={OVERALLS} mode={mode} />
      <Part d={shoeL} fill={SHOE} mode={mode} />
      <Part d={shoeR} fill={SHOE} mode={mode} />
      <Arm side={-1} ang={r.L} dims={MIRA_DIMS} look={ARM_LOOK} mode={mode} />
      <Part d={torso} fill={TEE} mode={mode} />
      <Part d={bib} fill={OVERALLS} mode={mode} />
      {mode === "fill" ? (
        <g>
          <path d="M -54 -644 L -40 -574 M 54 -644 L 40 -574" stroke={OVERALLS} strokeWidth={18} strokeLinecap="round" />
          <path d="M -54 -644 L -40 -574 M 54 -644 L 40 -574" stroke={C.ink} strokeWidth={5} strokeLinecap="round" />
          <circle cx={-40} cy={-564} r={8} fill={C.brass} stroke={C.ink} strokeWidth={3.5} />
          <circle cx={40} cy={-564} r={8} fill={C.brass} stroke={C.ink} strokeWidth={3.5} />
          <path d="M -36 -500 L 36 -500 L 32 -454 Q 0 -444 -32 -454 Z" fill={OVERALLS_SHADE} stroke={C.ink} strokeWidth={4} strokeLinejoin="round" />
          <path d="M -92 -14 L -20 -14 M 20 -14 L 92 -14" stroke={C.white} strokeWidth={8} strokeLinecap="round" />
        </g>
      ) : null}
      <Arm side={1} ang={r.R} dims={MIRA_DIMS} look={ARM_LOOK} mode={mode} />
    </>
  );

  const puffL = "M -118 -810 C -156 -840 -154 -900 -106 -908 C -72 -914 -56 -874 -70 -834 Z";
  const puffR = "M 118 -810 C 156 -840 154 -900 106 -908 C 72 -914 56 -874 70 -834 Z";
  const headShape = "M -92 -770 C -96 -852 -54 -890 0 -890 C 54 -890 96 -852 92 -770 C 90 -695 48 -656 0 -656 C -48 -656 -90 -695 -92 -770 Z";
  const neck = "M -24 -672 L -24 -630 Q 0 -622 24 -630 L 24 -672 Z";

  return (
    <svg width={700 * scale} height={1320 * scale} viewBox="-350 -1260 700 1320" style={{ overflow: "visible" }}>
      <ellipse cx={0} cy={4} rx={115} ry={18} fill={C.ink} opacity={0.18} />
      <g transform={`rotate(${r.lean} 0 0)`}>
        {drawBody("ink")}
        {drawBody("fill")}
        <g transform={`translate(0 ${r.headDy}) rotate(${r.headRot} 0 ${MIRA_DIMS.neckY})`}>
          <Part d={neck} fill={SKIN_SHADE} mode="ink" />
          <Part d={neck} fill={SKIN_SHADE} mode="fill" />
          <Part d={puffL} fill={HAIR} mode="ink" />
          <Part d={puffR} fill={HAIR} mode="ink" />
          <Part d={headShape} fill={SKIN} mode="ink" />
          <Part d={puffL} fill={HAIR} mode="fill" />
          <Part d={puffR} fill={HAIR} mode="fill" />
          <circle cx={-86} cy={-830} r={14} fill={C.secondary} stroke={C.ink} strokeWidth={4} />
          <circle cx={86} cy={-830} r={14} fill={C.secondary} stroke={C.ink} strokeWidth={4} />
          <ellipse cx={-94} cy={-762} rx={18} ry={24} fill={SKIN} stroke={C.ink} strokeWidth={STROKE} />
          <ellipse cx={94} cy={-762} rx={18} ry={24} fill={SKIN} stroke={C.ink} strokeWidth={STROKE} />
          <Part d={headShape} fill={SKIN} mode="fill" />
          <path d="M -90 -794 C -92 -862 -52 -894 0 -894 C 52 -894 92 -862 90 -794 C 66 -834 26 -844 0 -826 C -28 -844 -66 -834 -90 -794 Z" fill={HAIR} stroke={C.ink} strokeWidth={STROKE} strokeLinejoin="round" />
          <path d="M -42 -868 Q 0 -882 42 -868" fill="none" stroke={HAIR_HI} strokeWidth={8} strokeLinecap="round" />
          <ellipse cx={-56} cy={-735} rx={18} ry={10} fill="#e88777" opacity={0.4} />
          <ellipse cx={56} cy={-735} rx={18} ry={10} fill="#e88777" opacity={0.4} />
          <circle cx={-48} cy={-738} r={2.4} fill={SKIN_SHADE} />
          <circle cx={-38} cy={-734} r={2.4} fill={SKIN_SHADE} />
          <circle cx={48} cy={-738} r={2.4} fill={SKIN_SHADE} />
          <circle cx={38} cy={-734} r={2.4} fill={SKIN_SHADE} />
          <Eye id={`${id}-eL`} x={-38} y={-772} w={36} h={28} iris={12} irisColor="#3a241b" open={r.eyeOpen} mode={r.eyes} look={r.look} skin={SKIN} lash={-1} />
          <Eye id={`${id}-eR`} x={38} y={-772} w={36} h={28} iris={12} irisColor="#3a241b" open={r.eyeOpen} mode={r.eyes} look={r.look} skin={SKIN} lash={1} />
          <Brow side={-1} x={-38} y={-802 + r.brow} len={34} thick={7} tilt={r.browTilt} arch={5} color={HAIR} />
          <Brow side={1} x={38} y={-802 + r.brow + r.browAsym} len={34} thick={7} tilt={r.browTilt} arch={5} color={HAIR} />
          <path d="M -4 -754 Q 6 -742 -2 -734" fill="none" stroke={C.ink} strokeWidth={4.5} strokeLinecap="round" />
          <g transform="translate(0 -705)">
            <Mouth shape={r.mouth} w={50} />
          </g>
        </g>
      </g>
    </svg>
  );
};
