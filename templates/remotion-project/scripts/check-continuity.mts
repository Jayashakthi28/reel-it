// npm run check-continuity -- <reel-id> [--audio <wav|mp4>] [--timing <timing.json>] [--script <script.json>] [--placeholder]
// Continuity QA: verifies audio + shot + word boundaries at every scene cut.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sceneSpokenText } from "../src/lib/schema.ts";
import { CHARACTER_IDS, LANGUAGE } from "../src/lib/theme.ts";
import { estimateSpeechSec, pauseMsFor } from "../src/lib/timeline.ts";
import { endsSentence, publicReelDir, RENDERS_DIR, REPO_DIR, VIDEO_DIR } from "./lib.mts";

const SR = 48000;
const argv = process.argv.slice(2);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const placeholderMode = argv.includes("--placeholder");
const flagsWithValue = new Set(["--audio", "--timing", "--script"]);
const id = argv.find((a, i) => !a.startsWith("-") && !flagsWithValue.has(argv[i - 1])) ?? "";
if (!id) {
  console.error("usage: check-continuity <reel-id> [--audio <wav|mp4>] [--timing <timing.json>] [--script <script.json>] [--placeholder]");
  process.exit(2);
}
const scriptPath = opt("--script") ?? [
  join(VIDEO_DIR, "content", "reels", id, "script.json"),
  join(REPO_DIR, "content", "reels", id, "script.json"),
  join(VIDEO_DIR, "fixtures", id, "script.json"),
  join(publicReelDir(id), "script.json"),
].find((p) => existsSync(p));
const timingPath = opt("--timing") ?? join(publicReelDir(id), "timing.json");
const mixPath = join(publicReelDir(id), "narration-mix.wav");
const mp4Path = join(RENDERS_DIR, `${id}.mp4`);

if (!scriptPath) {
  console.error(`[continuity] ${id}: script.json not found`);
  process.exit(2);
}
const script = JSON.parse(readFileSync(scriptPath, "utf8"));

let timing: any;
if (existsSync(timingPath)) {
  timing = JSON.parse(readFileSync(timingPath, "utf8"));
} else if (placeholderMode) {
  let t = 0.4;
  const scenesMap: Record<string, { startSec: number; durationSec: number }> = {};
  for (const s of script.scenes ?? []) {
    const dur = Number(estimateSpeechSec(sceneSpokenText(s), s.delivery?.pace, LANGUAGE.charsPerSec).toFixed(3));
    scenesMap[s.id] = { startSec: Number(t.toFixed(3)), durationSec: dur };
    t += dur + pauseMsFor(s) / 1000;
  }
  timing = { version: 2, scenes: scenesMap };
} else {
  console.error(`[continuity] ${id}: need timing.json (run voice stage, \`npm run fixture -- --id=${id} --silent\`, or pass --placeholder)`);
  process.exit(2);
}

const decodeMp4 = (p: string): Float32Array => {
  const buf = execFileSync("ffmpeg", ["-v", "error", "-i", p, "-vn", "-ac", "1", "-ar", String(SR), "-f", "f32le", "-"], {
    maxBuffer: 1 << 30,
  });
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.length / 4));
};
const readWav = (p: string): Float32Array => {
  const b = readFileSync(p);
  let off = 12, fmt = 1, ch = 1, sr = SR, bits = 16, dataOff = -1, dataLen = 0;
  while (off + 8 <= b.length) {
    const tag = b.toString("ascii", off, off + 4);
    const len = b.readUInt32LE(off + 4);
    if (tag === "fmt ") {
      fmt = b.readUInt16LE(off + 8);
      ch = b.readUInt16LE(off + 10);
      sr = b.readUInt32LE(off + 12);
      bits = b.readUInt16LE(off + 22);
    } else if (tag === "data") {
      dataOff = off + 8;
      dataLen = len;
      break;
    }
    off += 8 + len + (len % 2);
  }
  if (dataOff < 0) throw new Error(`no data chunk in ${p}`);
  const n = Math.floor(dataLen / (bits / 8) / ch);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const o = dataOff + i * ch * (bits / 8);
    if (fmt === 3 && bits === 32) out[i] = b.readFloatLE(o);
    else if (bits === 16) out[i] = b.readInt16LE(o) / 32768;
    else if (bits === 32) out[i] = b.readInt32LE(o) / 2147483648;
    else throw new Error(`unsupported wav ${fmt}/${bits}`);
  }
  if (sr !== SR) throw new Error(`expected ${SR} Hz, got ${sr}`);
  return out;
};

const audioPath = opt("--audio");
const audio = audioPath
  ? audioPath.endsWith(".mp4") ? decodeMp4(audioPath) : readWav(audioPath)
  : existsSync(mp4Path) ? decodeMp4(mp4Path) : existsSync(mixPath) ? readWav(mixPath) : null;
if (!audio) {
  console.error(`[continuity] ${id}: no out/${id}.mp4 and no narration-mix.wav`);
  process.exit(2);
}
const dur = audio.length / SR;

const PAUSE_CLASS_MS: Record<string, number> = { comma: 250, beat: 600, dramatic: 1200, scene: 1800 };
const pauseMsOf = (sc: any) =>
  typeof sc?.pause_after_ms === "number" ? Math.max(-350, sc.pause_after_ms) : PAUSE_CLASS_MS[sc?.pause_class] ?? 0;
const shotOf = (v: any) => {
  const poses = CHARACTER_IDS.map((cid) => `${cid}:${v?.poses?.[cid] ?? v?.[`${cid}_pose`] ?? ""}`).join(",");
  return [v?.background, v?.layout, poses, v?.prop, v?.camera].join("|");
};
const at = (t: number) => Math.max(0, Math.min(audio.length, Math.round(t * SR)));
const rmsDb = (a: number, b: number) => {
  a = Math.max(0, a);
  b = Math.min(audio.length, b);
  if (b <= a) return -140;
  let s = 0;
  for (let i = a; i < b; i++) s += audio[i] * audio[i];
  return 10 * Math.log10(s / (b - a) + 1e-24);
};
const median = (xs: number[]) => {
  const v = [...xs].sort((p, q) => p - q);
  return v.length ? v[Math.floor(v.length / 2)] : 0;
};

const HOP = Math.round(SR * 0.01);
const frames = Math.floor(audio.length / HOP);
const fdb = new Float64Array(frames);
for (let f = 0; f < frames; f++) fdb[f] = rmsDb(f * HOP, (f + 1) * HOP);

const fft = (re: Float64Array, im: Float64Array) => {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(ang * k), wi = Math.sin(ang * k);
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
        const vi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
        re[i + k] = ur + vr;
        im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr;
        im[i + k + len / 2] = ui - vi;
      }
    }
  }
};
const N = 1024, FHOP = 256;
const fluxAt = (center: number): number => {
  const framesFlux: number[] = [];
  let prev: Float64Array | null = null;
  for (let s = at(center - 0.15); s + N <= at(center + 0.15); s += FHOP) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = (audio[s + i] || 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1)));
    fft(re, im);
    const mag = new Float64Array(N / 2);
    for (let k = 0; k < N / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
    if (prev) {
      let f = 0;
      for (let k = 0; k < N / 2; k++) {
        const d = mag[k] - prev[k];
        if (d > 0) f += d * d;
      }
      framesFlux.push(Math.sqrt(f));
    }
    prev = mag;
  }
  return framesFlux.length ? Math.max(...framesFlux) : 0;
};

const baseline: number[] = [];
for (let i = 0; i < 60; i++) baseline.push(fluxAt(((i + 0.5) * dur) / 60));
const fluxMed = median(baseline);
const fluxMad = median(baseline.map((x) => Math.abs(x - fluxMed))) || fluxMed * 0.1;

const wordOnsets: { t: number; w: string; scene: string }[] = [];
for (const [sid, sc] of Object.entries<any>(timing.scenes ?? {})) {
  for (const w of sc.words ?? []) wordOnsets.push({ t: w.t, w: w.w, scene: sid });
}
wordOnsets.sort((a, b) => a.t - b.t);

const scenes = (script.scenes ?? []).filter((s: any) => timing.scenes?.[s.id]);
const failures: string[] = [];
const fail = (msg: string) => {
  failures.push(msg);
  console.log(`  FAIL ${msg}`);
};
const ok = (msg: string) => console.log(`  OK   ${msg}`);

console.log(`[continuity] ${id}: ${scenes.length} timed scenes, audio ${audioPath ?? (existsSync(mp4Path) ? `out/${id}.mp4` : "narration-mix.wav")} ${dur.toFixed(2)}s`);
for (let i = 0; i + 1 < scenes.length; i++) {
  const a = scenes[i], b = scenes[i + 1];
  const sa = timing.scenes[a.id], sb = timing.scenes[b.id];
  const aEnd = sa.startSec + sa.durationSec;
  const t = sb.startSec;
  const gap = t - aEnd;
  const inside = !endsSentence(sceneSpokenText(a));
  const designed = pauseMsOf(a) / 1000;
  const continuous = inside && designed === 0;
  const label = `${a.id}->${b.id} @ ${t.toFixed(2)}s${inside ? " (mid-sentence)" : ""}`;

  if (inside && shotOf(a.visual) !== shotOf(b.visual)) {
    fail(`${label}: shot changes inside a sentence`);
  } else if (inside) ok(`${label}: same shot across the sentence split`);

  if (inside && designed > 0) fail(`${label}: designed pause ${designed * 1000}ms inside a sentence`);
  const expected = inside ? 0.02 : designed;
  const tol = inside ? 0.12 : 0.15;
  if (gap > expected + tol) fail(`${label}: speech gap ${(gap * 1000).toFixed(0)}ms > ${(expected * 1000).toFixed(0)}ms + ${tol * 1000}ms`);

  const s0 = Math.floor((aEnd - 0.15) * 100), s1 = Math.ceil((t + 0.15) * 100);
  let run = 0, worst = 0;
  for (let f = Math.max(0, s0); f < Math.min(frames, s1); f++) {
    if (fdb[f] < -70) {
      run++;
      worst = Math.max(worst, run);
    } else run = 0;
  }
  if (inside && worst >= 5) fail(`${label}: ${worst * 10}ms of near-digital silence (< -70 dB) inside a sentence`);

  const pre = rmsDb(at(t - 0.24), at(t - 0.04));
  const post = rmsDb(at(t + 0.04), at(t + 0.24));
  if (continuous && a.speaker === b.speaker) {
    if (pre > -60 && post > -60 && Math.abs(pre - post) > 6) fail(`${label}: level jump ${(post - pre).toFixed(1)} dB (${pre.toFixed(1)} -> ${post.toFixed(1)})`);
    else ok(`${label}: level ${pre.toFixed(1)} -> ${post.toFixed(1)} dB`);
  } else if (continuous) {
    ok(`${label}: level ${pre.toFixed(1)} -> ${post.toFixed(1)} dB (speaker change, informational)`);
  }

  const c0 = at(t - 0.03), c1 = at(t + 0.03);
  let maxStep = 0;
  for (let k = c0 + 1; k < c1; k++) maxStep = Math.max(maxStep, Math.abs(audio[k] - audio[k - 1]));
  const steps: number[] = [];
  for (let k = Math.max(1, at(t - 1)); k < Math.min(audio.length, at(t + 1)); k += 7) steps.push(Math.abs(audio[k] - audio[k - 1]));
  const p999 = [...steps].sort((p, q) => p - q)[Math.floor(steps.length * 0.999)] ?? 0;
  if (continuous && maxStep > Math.max(0.2, 3 * p999)) fail(`${label}: click (max sample step ${maxStep.toFixed(3)} vs local p99.9 ${p999.toFixed(3)})`);

  if (continuous) {
    const fl = fluxAt(t);
    if (fl > fluxMed + 8 * fluxMad) fail(`${label}: spectral-flux spike ${fl.toFixed(0)} (track median ${fluxMed.toFixed(0)}, MAD ${fluxMad.toFixed(0)})`);
  }

  const wi = wordOnsets.findIndex((w) => w.t >= t);
  const before = wi > 0 ? wordOnsets[wi - 1] : undefined;
  const after = wi >= 0 ? wordOnsets[wi] : undefined;
  const nearBefore = before ? t - before.t : Infinity;
  const nearAfter = after ? after.t - t : Infinity;
  if (nearBefore < 0.1 && nearAfter < 0.1) fail(`${label}: two word onsets straddle the boundary ('${before!.w}' ${nearBefore.toFixed(2)}s before, '${after!.w}' ${nearAfter.toFixed(2)}s after)`);
  const nearest = Math.min(nearBefore, nearAfter);
  if (continuous && nearest > 0.2 && rmsDb(at(t - 0.03), at(t + 0.03)) > -45) fail(`${label}: boundary is ${nearest.toFixed(2)}s from nearest word onset while speech is present`);
  else if (continuous) ok(`${label}: nearest word onset ${nearest.toFixed(2)}s`);
}

if (failures.length) {
  console.error(`[continuity] ${failures.length} failure(s)`);
  process.exit(1);
}
console.log("[continuity] all scene boundaries continuous (audio + shot + words)");
