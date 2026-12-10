/** The "Reel" composition: renders any script.json following the pack theme. */
import React from "react";
import { Audio } from "@remotion/media";
import { linearTiming, TransitionSeries } from "@remotion/transitions";
import { AbsoluteFill, interpolate, staticFile, useCurrentFrame } from "remotion";
import type { ReelProps, ResolvedScene } from "./lib/schema";
import { C } from "./lib/theme";
import { EndCard } from "./scene/EndCard";
import { dbToGain, SOUND_DESIGN } from "./lib/sound";
import { PaperTexture, SeriesTag, Watermark } from "./scene/comic";
import { PersistentRun, Scene } from "./scene/Scene";
import { inkSplat, inkWipe, panelSlide } from "./scene/transitions";
import { DialogueProvider } from "./sound/dialogue";
import { SoundLayer } from "./sound/SoundLayer";

const transitionFor = (next: ResolvedScene | null, i: number) => {
  if (!next) return inkWipe();
  if (next.camera === "shake" || next.burst) return inkSplat(true, i);
  if (next.background === "title") return inkSplat(false, i);
  return i % 2 === 0 ? panelSlide("left") : panelSlide("up");
};

const PinnedSeriesBadge: React.FC<{ badge: { text: string; sub: string; fromFrame: number } }> = ({ badge }) => {
  const frame = useCurrentFrame();
  return (
    <SeriesTag
      text={badge.text}
      sub={badge.sub}
      opacity={interpolate(frame, [badge.fromFrame, badge.fromFrame + 6], [0, 1], { extrapolateLeft: "clamp", extrapolateRight: "clamp" })}
    />
  );
};

export const Reel: React.FC<ReelProps> = ({ reelId, resolved }) => {
  if (!resolved) {
    return <AbsoluteFill style={{ background: C.paper }} />;
  }
  const { scenes, transitionFrames: T, endCardFrames, cta, dialogue, narrationMix, sound } = resolved;
  const segments: ResolvedScene[][] = [];
  scenes.forEach((s) => {
    if (s.continuousFromPrev && segments.length) segments[segments.length - 1].push(s);
    else segments.push([s]);
  });
  const children: React.ReactNode[] = [];
  segments.forEach((seg, i) => {
    const head = seg[0];
    const segStart = head.startFrame;
    const segEnd = seg[seg.length - 1].startFrame + seg[seg.length - 1].durationInFrames;
    children.push(
      <TransitionSeries.Sequence
        key={head.id}
        durationInFrames={Math.max(1, segEnd - segStart)}
        name={seg.length > 1 ? `${head.id}…${seg[seg.length - 1].id} persistent ${head.layout}/${head.background}` : `${head.id} ${head.layout}/${head.background}`}
      >
        {seg.length > 1 ? (
          <PersistentRun scenes={seg} seed={reelId} serial={resolved.format === "serial-narrated"} />
        ) : (
          <Scene scene={head} isFirst={head.index === 0} seed={reelId} serial={resolved.format === "serial-narrated"} />
        )}
      </TransitionSeries.Sequence>,
    );
    children.push(
      <TransitionSeries.Transition
        key={`${head.id}-t`}
        presentation={transitionFor(segments[i + 1]?.[0] ?? null, i) as never}
        timing={linearTiming({ durationInFrames: T })}
      />,
    );
  });
  children.push(
    <TransitionSeries.Sequence key="end" durationInFrames={endCardFrames} name="end card">
      <EndCard cta={cta} seed={reelId} />
    </TransitionSeries.Sequence>,
  );
  const picture = (
    <AbsoluteFill style={{ background: C.paper }}>
      <TransitionSeries>{children}</TransitionSeries>
      {resolved.seriesBadge ? <PinnedSeriesBadge badge={resolved.seriesBadge} /> : null}
      <PaperTexture />
      <Watermark />
      {narrationMix ? (
        <Audio src={staticFile(narrationMix.src)} name="narration-mix" volume={1} />
      ) : dialogue ? (
        <Audio src={staticFile(dialogue.src)} name="dialogue" volume={dbToGain(SOUND_DESIGN.dialogue_db)} />
      ) : null}
      {narrationMix ? null : <SoundLayer plan={sound} />}
    </AbsoluteFill>
  );
  return dialogue ? (
    <DialogueProvider src={dialogue.src} spans={dialogue.spans}>
      {picture}
    </DialogueProvider>
  ) : (
    picture
  );
};
