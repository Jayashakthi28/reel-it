// npm run fixture -- [--id=<reel-id>] [--silent] [--v1]
// Generates synthetic tone wavs (default) or silent placeholder wavs (--silent) + timing.json
// for offline testing and previewing without any TTS API key.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sceneSpokenText } from "../src/lib/schema.ts";
import { CHARACTER_IDS, LANGUAGE } from "../src/lib/theme.ts";
import { estimateSpeechSec, pauseMsFor } from "../src/lib/timeline.ts";
import { argValue, publicReelDir } from "./lib.mts";
import { prepare } from "./prepare.mts";

const ID = argValue("id") ?? "example";
const V1 = process.argv.includes("--v1");
const SILENT = process.argv.includes("--silent");
const SR = 48000;

prepare(ID);
const dir = publicReelDir(ID);
const script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8"));
type S = {
  id: string;
  speaker: string;
  text?: string;
  text_en?: string;
  text_ta?: string;
  pause_after_ms?: number;
  pause_class?: string;
  delivery?: { pace?: string };
};
const scenes: S[] = script.scenes;

const ff = (args: string[]) => execFileSync("ffmpeg", ["-y", "-loglevel", "error", ...args]);

const toneWav = (s: S, i: number, out: string) => {
  const idx = CHARACTER_IDS.indexOf(s.speaker);
  const f0 = idx === 1 ? 215 : 145;
  const dur = Math.min(4.5, Math.max(1.8, estimateSpeechSec(sceneSpokenText(s), s.delivery?.pace, LANGUAGE.charsPerSec))).toFixed(2);
  const syl = (2.4 + (i % 3) * 0.5).toFixed(2);
  const expr =
    `(0.55*sin(2*PI*${f0}*t)+0.3*sin(2*PI*${f0 * 2}*t)+0.12*sin(2*PI*${f0 * 3}*t))` +
    `*pow(abs(sin(2*PI*${syl}*t)),0.7)*(0.6+0.4*sin(2*PI*0.8*t+${i}))` +
    `*gt(sin(2*PI*0.55*t+0.4),-0.8)*0.6`;
  ff(["-f", "lavfi", "-i", `aevalsrc='${expr}':s=${SR}:d=${dur}`, "-ac", "1", out]);
  return Number(dur);
};

for (const f of ["dialogue.wav", ...scenes.map((s) => `${s.id}.wav`)]) {
  if (existsSync(join(dir, f))) rmSync(join(dir, f), { force: true });
}

if (SILENT && !V1) {
  const timing: { version: 2; audio: string; totalSec: number; scenes: Record<string, { startSec: number; durationSec: number }> } = {
    version: 2,
    audio: "dialogue.wav",
    totalSec: 0,
    scenes: {},
  };
  let t = 0.4;
  scenes.forEach((s) => {
    const dur = Number(estimateSpeechSec(sceneSpokenText(s), s.delivery?.pace, LANGUAGE.charsPerSec).toFixed(3));
    ff(["-f", "lavfi", "-i", `anullsrc=r=${SR}:cl=mono`, "-t", String(dur), "-ac", "1", "-ar", String(SR), join(dir, `${s.id}.wav`)]);
    timing.scenes[s.id] = { startSec: Number(t.toFixed(3)), durationSec: dur };
    timing.totalSec = Math.max(timing.totalSec, Number((t + dur).toFixed(3)));
    t += dur + pauseMsFor(s) / 1000;
  });
  ff(["-f", "lavfi", "-i", `anullsrc=r=${SR}:cl=mono`, "-t", String(timing.totalSec), "-ac", "1", "-ar", String(SR), join(dir, "dialogue.wav")]);
  writeFileSync(join(dir, "timing.json"), JSON.stringify(timing, null, 2));
  console.log(`[fixture] silent v2: wrote ${scenes.length} silent scene wavs + dialogue.wav (${timing.totalSec}s) + timing.json to ${dir}`);
} else if (V1) {
  const timing: { scenes: Record<string, { durationSec: number }> } = { scenes: {} };
  scenes.forEach((s, i) => {
    if (s.speaker === "none") return;
    timing.scenes[s.id] = { durationSec: toneWav(s, i, join(dir, `${s.id}.wav`)) };
  });
  writeFileSync(join(dir, "timing.json"), JSON.stringify(timing, null, 2));
  console.log(`[fixture] v1: wrote ${Object.keys(timing.scenes).length} wavs + timing.json to ${dir}`);
} else {
  const timing: { version: 2; audio: string; totalSec: number; scenes: Record<string, { startSec: number; durationSec: number }> } = {
    version: 2,
    audio: "dialogue.wav",
    totalSec: 0,
    scenes: {},
  };
  let t = 0.4;
  const parts: { file: string; startSec: number }[] = [];
  scenes.forEach((s, i) => {
    let dur: number;
    if (s.speaker === "none") dur = Number(estimateSpeechSec(sceneSpokenText(s), s.delivery?.pace, LANGUAGE.charsPerSec).toFixed(2));
    else {
      const file = join(dir, `${s.id}.wav`);
      dur = toneWav(s, i, file);
      parts.push({ file, startSec: t });
    }
    timing.scenes[s.id] = { startSec: Number(t.toFixed(3)), durationSec: dur };
    timing.totalSec = Math.max(timing.totalSec, Number((t + dur).toFixed(3)));
    t += dur + Math.max(-350, pauseMsFor(s)) / 1000;
  });
  const inputs = parts.flatMap((p) => ["-i", p.file]);
  const delays = parts.map((p, k) => `[${k}]adelay=${Math.round(p.startSec * 1000)}:all=1[d${k}]`).join(";");
  const mix = `${delays};${parts.map((_, k) => `[d${k}]`).join("")}amix=inputs=${parts.length}:normalize=0:duration=longest,apad=whole_dur=${timing.totalSec}[out]`;
  ff([...inputs, "-filter_complex", mix, "-map", "[out]", "-ac", "1", "-ar", String(SR), "-t", String(timing.totalSec), join(dir, "dialogue.wav")]);
  writeFileSync(join(dir, "timing.json"), JSON.stringify(timing, null, 2));
  console.log(`[fixture] v2: wrote ${parts.length} scene wavs + dialogue.wav (${timing.totalSec}s) + timing.json to ${dir}`);
}
