/** Timing v2: one dialogue track from t=0 driving active-speaker lip-sync per role id. */
import React, { createContext, useContext, useMemo } from "react";
import { useAudioData } from "@remotion/media-utils";
import { staticFile, useVideoConfig } from "remotion";
import type { SpeechSpan } from "../lib/schema";
import { clamp } from "../lib/util";

export type DialogueAmp = {
  speaking: (who: string, f: number) => boolean;
  amp: (who: string, f: number) => number;
};

const Ctx = createContext<DialogueAmp | null>(null);
export const useDialogueAmp = () => useContext(Ctx);

export const DialogueProvider: React.FC<{ src: string; spans: SpeechSpan[]; children: React.ReactNode }> = ({ src, spans, children }) => {
  const { fps } = useVideoConfig();
  const audio = useAudioData(staticFile(src));
  const env = useMemo(() => {
    if (!audio) return null;
    const chs = audio.channelWaveforms;
    const sr = audio.sampleRate;
    const n = Math.ceil(audio.durationInSeconds * fps);
    const win = Math.floor(sr * 0.045);
    const out = new Float32Array(n);
    for (let f = 0; f < n; f++) {
      const c = Math.floor((f / fps) * sr);
      let sum = 0;
      let cnt = 0;
      for (const ch of chs) {
        for (let i = Math.max(0, c - win); i < Math.min(ch.length, c + win); i += 4) {
          sum += ch[i] * ch[i];
          cnt++;
        }
      }
      out[f] = Math.sqrt(sum / Math.max(1, cnt));
    }
    const inSpeech: number[] = [];
    for (const s of spans) for (let f = s.from; f < Math.min(s.to, n); f++) inSpeech.push(out[f]);
    const sorted = (inSpeech.length ? inSpeech : Array.from(out)).sort((a, b) => a - b);
    const ref = sorted[Math.floor(sorted.length * 0.95)] || 1;
    for (let f = 0; f < n; f++) out[f] = clamp(out[f] / ref);
    return out;
  }, [audio, fps, spans]);

  const value = useMemo<DialogueAmp>(() => {
    const speaking = (who: string, f: number) => spans.some((s) => s.speaker === who && f >= s.from && f < s.to);
    return {
      speaking,
      amp: (who, f) => (env && speaking(who, f) ? (env[f] ?? 0) : 0),
    };
  }, [env, spans]);

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
};
