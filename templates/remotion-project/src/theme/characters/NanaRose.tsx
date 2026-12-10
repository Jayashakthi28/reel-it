/**
 * Nana Rose — grandmother scientist character for the Kitchen Science example theme.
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

export const NANA_DIMS: RigDims = {
  shoulderX: 112,
  shoulderY: -755,
  upper: 175,
  fore: 150,
  hand: 30,
  neckY: -810,
  headY: -935,
  waistY: -480,
};

const SKIN = "#d9a27c";
const SKIN_SHADE = "#b9805a";
const HAIR = "#e4e2e6";
const HAIR_SHADE = "#bfbcca";
const CARDIGAN = "#d96b43";
const CARDIGAN_SHADE = "#a94b2a";
const APRON = "#fffdf8";
const APRON_SHADE = "#e8dfce";
const SKIRT = "#3f5b6b";
const SHOE = "#5a4238";

const ARM_LOOK: ArmLook = {
  sleeveLen: 116,
  sleeveW0: 70,
  sleeveW1: 60,
  armW0: 44,
  armW1: 38,
  foreW0: 38,
  foreW1: 32,
  sleeve: CARDIGAN,
  sleeveShade: CARDIGAN_SHADE,
  skin: SKIN,
  skinShade: SKIN_SHADE,
  handScale: 1.05,
};

const idleFace: FacePose = { brow: 0, browTilt: 0, eyes: "open", look: [0, 0], mouth: "smile" };

export const NANA_POSES: Record<string, BodyPose> = {
  idle: {
    L: { sh: 6, el: 10, hand: "rest" },
    R: { sh: 6, el: 10, hand: "rest" },
    lean: 0,
    headTilt: -1,
    headLift: 0,
    chest: 0,
    face: { ...idleFace },
  },
  talk: {
    L: { sh: 10, el: 14, hand: "rest" },
    R: { sh: 18, el: 78, hand: "open", handRot: -12 },
    lean: -0.5,
    headTilt: -2,
    headLift: 0,
    chest: 0.2,
    gesture: 1,
    face: { brow: -3, browTilt: 2, eyes: "open", look: [0, 0], mouth: "closed" },
  },
  point: {
    L: { sh: 68, el: 8, hand: "point", handRot: -12 },
    R: { sh: 10, el: 18, hand: "rest" },
    lean: -1.5,
    headTilt: -3,
    headLift: -2,
    chest: 0.3,
    gesture: 0.3,
    face: { brow: -5, browTilt: -3, eyes: "open", look: [-0.5, 0], mouth: "closed" },
  },
  laugh: {
    L: { sh: 30, el: 58, hand: "open", handRot: -20 },
    R: { ik: [40, -540], bend: "down", hand: "palm", handRot: 45 },
    lean: 1.5,
    headTilt: 6,
    headLift: -5,
    chest: 0.4,
    shake: 1.3,
    gesture: 0.35,
    face: { brow: -5, browTilt: 0, eyes: "happy", look: [0, 0], mouth: "laugh", talkHappy: true },
  },
  think: {
    L: { ik: [-32, -800], bend: "down", hand: "fist", handRot: 20, upperScale: 0.85 },
    R: { sh: 10, el: 22, hand: "rest" },
    lean: 1,
    headTilt: -6,
    headLift: -2,
    chest: 0,
    face: { brow: -4, browTilt: 4, browAsym: -5, eyes: "open", look: [0.3, -0.4], mouth: "smirk" },
  },
  surprised: {
    L: { sh: 38, el: 94, hand: "open", handRot: 18 },
    R: { sh: 38, el: 94, hand: "open", handRot: 18 },
    lean: 2,
    headTilt: 3,
    headLift: -5,
    chest: 0.2,
    face: { brow: -9, browTilt: 7, eyes: "wide", look: [0, 0], mouth: "O" },
  },
  proud: {
    L: { ik: [-122, -490], bend: "out", hand: "fist", handRot: -20 },
    R: { ik: [122, -490], bend: "out", hand: "fist", handRot: -20 },
    lean: 1,
    headTilt: 4,
    headLift: -5,
    chest: 0.5,
    face: { brow: -3, browTilt: -3, eyes: "happy", look: [0, 0], mouth: "smile", talkHappy: true },
  },
};

export const NanaRose: React.FC<CharacterRigProps> = ({ scale = 1, ...inp }) => {
  const id = useSvgId("nana");
  const r = computeRig(NANA_DIMS, NANA_POSES, inp.pose, inp);

  const skirt = "M -92 -482 L -116 -125 Q 0 -106 116 -125 L 92 -482 Z";
  const legL = "M -58 -135 L -62 -52 L -26 -52 L -24 -135 Z";
  const legR = "M 24 -135 L 26 -52 L 62 -52 L 58 -135 Z";
  const shoeL = "M -76 -56 L -22 -56 C -16 -38 -18 -8 -26 -4 L -84 -4 C -92 -10 -88 -36 -76 -56 Z";
  const shoeR = "M 22 -56 L 76 -56 C 88 -36 92 -10 84 -4 L 26 -4 C 18 -8 16 -38 22 -56 Z";
  const torso = `M ${-104 - r.chest * 8} -785 C ${-112 - r.chest * 8} -660 -102 -550 -92 -478 L 92 -478 C 102 -550 ${112 + r.chest * 8} -660 ${104 + r.chest * 8} -785 C 52 -812 -52 -812 ${-104 - r.chest * 8} -785 Z`;
  const apron = "M -70 -710 L 70 -710 L 96 -210 Q 0 -195 -96 -210 Z";

  const drawBody = (mode: "ink" | "fill") => (
    <>
      <Part d={legL} fill={SKIN_SHADE} mode={mode} />
      <Part d={legR} fill={SKIN_SHADE} mode={mode} />
      <Part d={shoeL} fill={SHOE} mode={mode} />
      <Part d={shoeR} fill={SHOE} mode={mode} />
      <Part d={skirt} fill={SKIRT} mode={mode} />
      <Arm side={-1} ang={r.L} dims={NANA_DIMS} look={ARM_LOOK} mode={mode} />
      <Part d={torso} fill={CARDIGAN} mode={mode} />
      <Part d={apron} fill={APRON} mode={mode} />
      {mode === "fill" ? (
        <g>
          <path d="M -56 -788 L -52 -706 M 56 -788 L 52 -706" stroke={APRON} strokeWidth={16} strokeLinecap="round" />
          <path d="M -56 -788 L -52 -706 M 56 -788 L 52 -706" stroke={C.ink} strokeWidth={4.5} strokeLinecap="round" />
          <path d="M -84 -482 Q 0 -470 84 -482" fill="none" stroke={APRON_SHADE} strokeWidth={12} strokeLinecap="round" />
          <path d="M -46 -435 L 46 -435 L 42 -375 Q 0 -366 -42 -375 Z" fill={APRON_SHADE} stroke={C.ink} strokeWidth={4} strokeLinejoin="round" />
          <path d="M -18 -795 L 0 -745 L 18 -795" fill="none" stroke={C.ink} strokeWidth={5} strokeLinecap="round" strokeLinejoin="round" />
        </g>
      ) : null}
      <Arm side={1} ang={r.R} dims={NANA_DIMS} look={ARM_LOOK} mode={mode} />
    </>
  );

  const bun = "M -48 -1052 C -54 -1112 54 -1112 48 -1052 C 42 -1026 -42 -1026 -48 -1052 Z";
  const hairBack = "M -110 -945 C -122 -1032 -66 -1072 0 -1072 C 66 -1072 122 -1032 110 -945 C 102 -902 64 -874 0 -874 C -64 -874 -102 -902 -110 -945 Z";
  const headShape = "M -96 -940 C -98 -1022 -56 -1058 0 -1058 C 56 -1058 98 -1022 96 -940 C 92 -862 50 -822 0 -822 C -50 -822 -92 -862 -96 -940 Z";
  const neck = "M -28 -838 L -28 -790 Q 0 -780 28 -790 L 28 -838 Z";

  return (
    <svg width={700 * scale} height={1320 * scale} viewBox="-350 -1260 700 1320" style={{ overflow: "visible" }}>
      <ellipse cx={0} cy={4} rx={130} ry={20} fill={C.ink} opacity={0.18} />
      <g transform={`rotate(${r.lean} 0 0)`}>
        {drawBody("ink")}
        {drawBody("fill")}
        <g transform={`translate(0 ${r.headDy}) rotate(${r.headRot} 0 ${NANA_DIMS.neckY})`}>
          <Part d={bun} fill={HAIR} mode="ink" />
          <Part d={hairBack} fill={HAIR} mode="ink" />
          <Part d={neck} fill={SKIN_SHADE} mode="ink" />
          <Part d={neck} fill={SKIN_SHADE} mode="fill" />
          <Part d={bun} fill={HAIR} mode="fill" />
          <path d="M -30 -1072 Q 0 -1086 30 -1072" fill="none" stroke={HAIR_SHADE} strokeWidth={7} strokeLinecap="round" />
          <Part d={hairBack} fill={HAIR} mode="fill" />
          <Part d={headShape} fill={SKIN} mode="ink" />
          <ellipse cx={-98} cy={-930} rx={18} ry={25} fill={SKIN} stroke={C.ink} strokeWidth={STROKE} />
          <ellipse cx={98} cy={-930} rx={18} ry={25} fill={SKIN} stroke={C.ink} strokeWidth={STROKE} />
          <circle cx={-100} cy={-902} r={8} fill={C.white} stroke={C.ink} strokeWidth={3.5} />
          <circle cx={100} cy={-902} r={8} fill={C.white} stroke={C.ink} strokeWidth={3.5} />
          <Part d={headShape} fill={SKIN} mode="fill" />
          <path d="M -94 -966 C -94 -1032 -52 -1062 0 -1062 C 52 -1062 94 -1032 94 -966 C 64 -1004 20 -1012 0 -1000 C -20 -1012 -64 -1004 -94 -966 Z" fill={HAIR} stroke={C.ink} strokeWidth={STROKE} strokeLinejoin="round" />
          <ellipse cx={-56} cy={-900} rx={20} ry={11} fill="#e88777" opacity={0.35} />
          <ellipse cx={56} cy={-900} rx={20} ry={11} fill="#e88777" opacity={0.35} />
          <Eye id={`${id}-eL`} x={-38} y={-938} w={35} h={25} iris={11} irisColor="#453226" open={r.eyeOpen} mode={r.eyes} look={r.look} skin={SKIN} crinkle />
          <Eye id={`${id}-eR`} x={38} y={-938} w={35} h={25} iris={11} irisColor="#453226" open={r.eyeOpen} mode={r.eyes} look={r.look} skin={SKIN} crinkle />
          {/* round reading glasses */}
          <g fill="none" stroke={C.brassDark} strokeWidth={5.5}>
            <circle cx={-38} cy={-936} r={28} />
            <circle cx={38} cy={-936} r={28} />
            <path d="M -10 -936 Q 0 -942 10 -936" />
            <path d="M -92 -938 L -66 -938 M 66 -938 L 92 -938" />
          </g>
          <Brow side={-1} x={-38} y={-970 + r.brow} len={36} thick={6} tilt={r.browTilt} arch={4} color={HAIR_SHADE} />
          <Brow side={1} x={38} y={-970 + r.brow + r.browAsym} len={36} thick={6} tilt={r.browTilt} arch={4} color={HAIR_SHADE} />
          <path d="M -4 -920 Q 7 -902 -2 -894" fill="none" stroke={C.ink} strokeWidth={4.5} strokeLinecap="round" />
          <g transform="translate(0 -865)">
            <Mouth shape={r.mouth} w={52} />
          </g>
        </g>
      </g>
    </svg>
  );
};
