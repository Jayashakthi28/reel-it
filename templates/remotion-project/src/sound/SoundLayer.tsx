/** Plays the sound plan from calculateMetadata: ambience beds, one-shot sfx, music bed + stings. */
import React from "react";
import { Audio } from "@remotion/media";
import { Sequence, staticFile } from "remotion";
import type { SoundPlan } from "../lib/schema";
import { clipVolume } from "../lib/sound";

export const SoundLayer: React.FC<{ plan: SoundPlan }> = ({ plan }) => (
  <>
    {plan.clips.map((c) => (
      <Sequence
        key={c.key}
        from={c.from}
        durationInFrames={c.durationInFrames ?? undefined}
        layout="none"
        name={`${c.layer}: ${c.cue}`}
      >
        <Audio
          src={staticFile(c.src)}
          loop={c.loop}
          loopVolumeCurveBehavior="extend"
          volume={(f) => clipVolume(plan, c, f)}
        />
      </Sequence>
    ))}
  </>
);
