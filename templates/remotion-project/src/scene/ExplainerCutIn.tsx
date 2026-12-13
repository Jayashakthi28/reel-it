/**
 * Explainer cut-in overlay for one scene (see lib/explainer.ts for the data
 * contract). Structure, portrait-native at 1080x1920: the host scene is visible
 * first with the speaker pointing at the real object, an iris opens from that
 * object into the explainer card (the scene's own prop art plus one graphic
 * treatment per step), then the iris closes back onto the scene. The voice
 * track is untouched; the cut-in's effects play underneath it at low gain.
 *
 * Everything visual reads from the active pack theme (palette, fonts, prop
 * registry), so a pack restyles the card here without touching the contract.
 */
import React from "react";
import { Audio } from "@remotion/media";
import {
  AbsoluteFill,
  Easing,
  interpolate,
  Sequence,
  spring,
  staticFile,
} from "remotion";
import {
  EXPLAINER_ART,
  EXPLAINER_LAYOUT,
  EXPLAINER_PROP_BOX,
  EXPLAINER_TAG_FONT,
  EXPLAINER_TAG_SLOTS,
  explainerCaptionFont,
  explainerStepAt,
  explainerTitleFont,
  type ResolvedExplainer,
} from "../lib/explainer";
import { dbToGain } from "../lib/sound";
import { C, captionFont, displayFont } from "../lib/theme";
import { PropView } from "../theme/registry";

/** Springy pop-in starting at `at` seconds (scene-local clock). */
const pop = (frame: number, fps: number, at: number, cfg?: { damping?: number; stiffness?: number }) =>
  spring({ frame: frame - at * fps, fps, config: { damping: cfg?.damping ?? 15, stiffness: cfg?.stiffness ?? 170 } });

const span = (frame: number, fps: number, from: number, to: number) =>
  interpolate(frame / fps, [from, to], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.inOut(Easing.quad),
  });

const coverRadius = (x: number, y: number) =>
  Math.max(Math.hypot(x, y), Math.hypot(1080 - x, y), Math.hypot(x, 1920 - y), Math.hypot(1080 - x, 1920 - y)) + 50;

const GREEN = "#39723b";
const RED = "#bd4235";

const Badge: React.FC<{ x: number; y: number; good: boolean; p: number }> = ({ x, y, good, p }) => {
  if (p <= 0.001) return null;
  const colour = good ? GREEN : RED;
  return (
    <g transform={`translate(${x} ${y}) scale(${0.4 + p * 0.6})`}>
      <circle r={31} fill={colour} stroke={C.ink} strokeWidth={4} />
      <path
        d={good ? "M -15 0 L -5 12 L 17 -13" : "M -13 -13 L 13 13 M 13 -13 L -13 13"}
        fill="none"
        stroke={C.white}
        strokeWidth={8}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </g>
  );
};

const ArrowPath: React.FC<{ d: string; p: number; colour: string }> = ({ d, p, colour }) => {
  if (p <= 0.001) return null;
  return (
    <g opacity={Math.min(1, p * 1.5)}>
      <path d={d} fill="none" stroke={colour} strokeWidth={8} strokeLinecap="round" strokeDasharray="16 12" opacity={p} />
      <path d={d} fill="none" stroke={colour} strokeWidth={3} strokeLinecap="round" opacity={0.6 * p} />
    </g>
  );
};

/** The subject drawing inside the 920x700 art box: the scene's own prop art, treated per step. */
const SubjectArt: React.FC<{
  explainer: ResolvedExplainer;
  stepIdx: number;
  frame: number;
  fps: number;
}> = ({ explainer: expl, stepIdx, frame, fps }) => {
  const step = expl.steps[stepIdx];
  const box = EXPLAINER_PROP_BOX[step.graphic];
  const at = expl.beatsSec[stepIdx] ?? 0;
  const enter = pop(frame, fps, at);
  const prop = (cx: number, baseY: number, fitW: number, fitH: number, scale = 1) => (
    <g key={`${cx}-${fitW}`} transform={`translate(${cx} ${baseY}) scale(${scale})`}>
      <PropView id={expl.subjectProp} frame={frame} fitW={fitW} fitH={fitH} />
    </g>
  );

  if (step.graphic === "split") {
    const secondAt = expl.beatsSec[1] ?? at;
    const second = pop(frame, fps, Math.max(secondAt, at));
    const firstMark = expl.steps[0].mark;
    return (
      <g opacity={Math.min(1, enter * 1.5)}>
        {prop(240, box.baseY, box.fitW, box.fitH)}
        {second > 0.001 ? prop(680, box.baseY, box.fitW, box.fitH, 0.7 + second * 0.3) : null}
        {firstMark !== "none" ? <Badge x={96} y={300} good={firstMark === "good"} p={enter} /> : null}
        {step.mark !== "none" && stepIdx >= 1 ? <Badge x={824} y={300} good={step.mark === "good"} p={second} /> : null}
      </g>
    );
  }

  if (step.graphic === "counter") {
    return (
      <g opacity={Math.min(1, enter * 1.5)}>
        {prop(box.cx, box.baseY, box.fitW, box.fitH)}
        {expl.steps.map((_, i) => (
          <rect
            key={i}
            x={460 - expl.steps.length * 34 + i * 68}
            y={606}
            width={54}
            height={22}
            rx={11}
            fill={i <= stepIdx ? expl.accent : "none"}
            stroke={C.ink}
            strokeWidth={4}
            opacity={i <= stepIdx ? 1 : 0.45}
          />
        ))}
        <text x={790} y={150} textAnchor="middle" fontFamily={displayFont} fontWeight={700} fontSize={96} fill={C.ink}>
          {stepIdx + 1}
        </text>
      </g>
    );
  }

  if (step.graphic === "arrows") {
    return (
      <g opacity={Math.min(1, enter * 1.5)}>
        {prop(box.cx, box.baseY, box.fitW, box.fitH)}
        {[0, 1, 2].map((i) => (
          <ArrowPath
            key={i}
            d={`M ${560 + i * 26} ${430 - i * 70} q 120 ${-30 - i * 18} 170 ${-90 - i * 22}`}
            p={span(frame, fps, at + i * 0.18, at + i * 0.18 + 0.5)}
            colour={C.primaryDark}
          />
        ))}
        {step.mark !== "none" ? <Badge x={790} y={170} good={step.mark === "good"} p={enter} /> : null}
      </g>
    );
  }

  if (step.graphic === "zoom") {
    const zoomP = expl.beatsSec.length > 1 ? span(frame, fps, expl.beatsSec[0], expl.beatsSec[1]) : enter;
    const scale = 1 + zoomP * 0.28;
    return (
      <g opacity={Math.min(1, enter * 1.5)}>
        <g transform={`translate(${box.cx} 360) scale(${scale}) translate(${-box.cx} -360)`}>
          {prop(box.cx, box.baseY, box.fitW, box.fitH)}
        </g>
        <ellipse cx={460} cy={330} rx={250} ry={185} fill="none" stroke={C.ink} strokeWidth={6} strokeDasharray="18 14" opacity={0.55 * zoomP} />
        {step.mark !== "none" ? <Badge x={790} y={170} good={step.mark === "good"} p={enter} /> : null}
      </g>
    );
  }

  // crosssection: the prop with a cut line and a lens ring over its middle.
  const cutP = span(frame, fps, at, at + 0.55);
  return (
    <g opacity={Math.min(1, enter * 1.5)}>
      {prop(box.cx, box.baseY, box.fitW, box.fitH)}
      <line x1={460} y1={150} x2={460} y2={545} stroke={C.ink} strokeWidth={5} strokeDasharray="10 10" opacity={0.7 * cutP} />
      <ellipse cx={460} cy={340} rx={230} ry={175} fill="none" stroke={C.ink} strokeWidth={6} opacity={0.5 * cutP} />
      {[0, 1, 2, 3, 4].map((i) => (
        <circle key={i} cx={380 + (i % 3) * 80} cy={280 + Math.floor(i / 3) * 110 + (i % 2) * 26} r={6} fill={C.ink} opacity={0.28 * cutP} />
      ))}
      {step.mark !== "none" ? <Badge x={790} y={170} good={step.mark === "good"} p={enter} /> : null}
    </g>
  );
};

export const ExplainerCutIn: React.FC<{
  explainer: ResolvedExplainer;
  /** Seconds from the host scene start (the cut-in clock). */
  tSec: number;
  /** Absolute composition frame, for prop animation. */
  absFrame: number;
  fps: number;
  /** Frames from the mount sequence start to the host scene start. */
  offsetFrames?: number;
  /** Where the iris opens: the subject prop's on-screen centre. */
  focus?: { x: number; y: number };
}> = ({ explainer: expl, tSec, absFrame, fps, offsetFrames = 0, focus = { x: 540, y: 980 } }) => {
  if (tSec < 0 || tSec > expl.endAtSec + 0.05) return null;
  const t = tSec;
  const open = interpolate(t, [expl.openAtSec, expl.cardAtSec], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.inOut(Easing.cubic),
  });
  const close = interpolate(t, [expl.closeAtSec, expl.endAtSec], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
    easing: Easing.inOut(Easing.cubic),
  });
  const aperture = Math.max(0, open * (1 - close));
  const radius = aperture < 0.001 ? 0 : 18 + (coverRadius(focus.x, focus.y) - 18) * aperture;
  const stepIdx = explainerStepAt(expl, t);
  const step = expl.steps[stepIdx];
  const frame = Math.round(t * fps);
  const headerP = pop(frame, fps, expl.cardAtSec - 0.08);
  const subject = EXPLAINER_LAYOUT.subject;
  const caption = EXPLAINER_LAYOUT.caption;
  const headerBox = EXPLAINER_LAYOUT.header;

  return (
    <>
      {aperture > 0.002 ? (
        <AbsoluteFill style={{ pointerEvents: "none" }}>
          <div
            style={{
              position: "absolute",
              inset: 0,
              clipPath: `circle(${radius}px at ${focus.x}px ${focus.y}px)`,
              overflow: "hidden",
              background: C.paper,
            }}
          >
            <AbsoluteFill
              style={{
                background: `linear-gradient(165deg, ${C.paper} 0%, ${C.paperDark} 130%)`,
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  position: "absolute",
                  left: headerBox.x,
                  top: headerBox.y,
                  width: headerBox.w,
                  opacity: Math.min(1, headerP * 1.4),
                  translate: `0 ${(1 - headerP) * -22}px`,
                }}
              >
                {expl.kicker ? (
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 13,
                      padding: "9px 22px",
                      border: `4px solid ${C.ink}`,
                      borderRadius: 999,
                      background: C.white,
                      fontFamily: captionFont,
                      fontSize: 30,
                      fontWeight: 800,
                      color: C.ink,
                    }}
                  >
                    <span style={{ width: 17, height: 17, borderRadius: 9, background: expl.accent, border: `3px solid ${C.ink}` }} />
                    {expl.kicker}
                  </div>
                ) : null}
                <div
                  style={{
                    marginTop: 14,
                    fontFamily: displayFont,
                    fontWeight: 700,
                    fontSize: explainerTitleFont(expl.title),
                    lineHeight: 1.12,
                    color: C.ink,
                    textWrap: "balance",
                  }}
                >
                  {expl.title}
                </div>
              </div>
              <svg
                width={subject.w}
                height={subject.h}
                viewBox={`0 0 ${EXPLAINER_ART.width} ${EXPLAINER_ART.height}`}
                style={{ position: "absolute", left: subject.x, top: subject.y, overflow: "hidden" }}
              >
                <SubjectArt explainer={expl} stepIdx={stepIdx} frame={absFrame} fps={fps} />
              </svg>
              {expl.steps.slice(0, stepIdx + 1).map((s, i) => {
                const slot = EXPLAINER_TAG_SLOTS[i] ?? EXPLAINER_TAG_SLOTS[0];
                const p = pop(frame, fps, expl.beatsSec[i] ?? 0);
                if (p <= 0.001) return null;
                return (
                  <div
                    key={`${s.label}-${i}`}
                    style={{
                      position: "absolute",
                      left: subject.x + slot.x,
                      top: subject.y + slot.y,
                      transform: `translate(-50%, -50%) scale(${0.88 + p * 0.12})`,
                      padding: "10px 22px",
                      border: `4px solid ${C.ink}`,
                      borderRadius: 999,
                      background: C.white,
                      boxShadow: "0 6px 14px rgba(0,0,0,0.18)",
                      fontFamily: displayFont,
                      fontWeight: 700,
                      fontSize: EXPLAINER_TAG_FONT,
                      color: C.ink,
                      whiteSpace: "nowrap",
                      opacity: Math.min(1, p * 1.5),
                    }}
                  >
                    {s.label}
                  </div>
                );
              })}
              <div
                key={`${step.caption}-${stepIdx}`}
                style={{
                  position: "absolute",
                  left: caption.x,
                  top: caption.y,
                  width: caption.w,
                  height: caption.h,
                  boxSizing: "border-box",
                  padding: "25px 32px 18px",
                  border: `6px solid ${C.ink}`,
                  borderRadius: 28,
                  background: C.white,
                  boxShadow: "0 14px 30px rgba(0,0,0,0.2)",
                }}
              >
                <div style={{ display: "flex", gap: 18, alignItems: "flex-start" }}>
                  <span style={{ width: 18, height: 18, borderRadius: 9, background: expl.accent, border: `4px solid ${C.ink}`, marginTop: 13, flexShrink: 0 }} />
                  <div style={{ fontFamily: displayFont, fontWeight: 700, fontSize: explainerCaptionFont(step.caption), lineHeight: 1.24, color: C.ink }}>
                    {step.caption}
                  </div>
                </div>
                <div style={{ position: "absolute", right: 28, bottom: 17, display: "flex", gap: 9 }}>
                  {expl.steps.map((_, i) => (
                    <span
                      key={i}
                      style={{
                        width: i === stepIdx ? 30 : 13,
                        height: 13,
                        borderRadius: 8,
                        background: i <= stepIdx ? expl.accent : C.paperDark,
                        border: `2px solid ${C.ink}`,
                      }}
                    />
                  ))}
                </div>
              </div>
            </AbsoluteFill>
          </div>
        </AbsoluteFill>
      ) : null}
      {expl.soundClips.map((clip, i) => (
        <Sequence
          key={`${clip.cue}-${clip.atSec}-${i}`}
          from={offsetFrames + Math.round(clip.atSec * fps)}
          durationInFrames={Math.max(1, Math.round((expl.durationSec - clip.atSec) * fps))}
          layout="none"
          name={`explainer sfx ${clip.cue}`}
        >
          <Audio src={staticFile(clip.src)} volume={dbToGain(clip.gainDb)} />
        </Sequence>
      ))}
    </>
  );
};
