// npm run render -- <reel-id>     -> out/<reel-id>.mp4 (Instagram-ready H.264/AAC)
// npm run stills -- <reel-id>     -> out/stills/<reel-id>-<scene>.png
// Options: --sound-dir=<dir under public/> (default "audio", or "__none__" for no manifests)
//          --out=<path> (relative to project dir; default out/<id>.mp4)
//          --frames=<a-b> (partial frame range)
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { sceneSpokenText } from "../src/lib/schema.ts";
import { LANGUAGE } from "../src/lib/theme.ts";
import { estimateSpeechSec, layoutTimeline, pauseMsFor } from "../src/lib/timeline.ts";
import { argValue, ensureDir, publicReelDir, reelIdArg, RENDERS_DIR, VIDEO_DIR } from "./lib.mts";
import { prepare } from "./prepare.mts";

const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { stdio: "inherit", cwd: VIDEO_DIR });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} … failed (${r.status})`);
};

const probe = (file: string) =>
  execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,codec_name,width,height,pix_fmt,color_range,color_space,color_transfer,color_primaries,sample_rate,r_frame_rate", "-of", "compact", file], {
    encoding: "utf8",
  });

const videoSeconds = (file: string) => {
  const j = JSON.parse(
    execFileSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames,r_frame_rate,duration", "-of", "json", file], { encoding: "utf8" }),
  );
  const s = j.streams?.[0];
  const [num, den] = String(s?.r_frame_rate ?? "").split("/").map(Number);
  const frames = Number(s?.nb_frames);
  if (Number.isFinite(frames) && frames > 0 && num > 0) return (frames * den) / num;
  return Number(s?.duration);
};

const streamSeconds = (file: string) => {
  const j = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", file], { encoding: "utf8" }));
  const dur = (t: string) => Number(j.streams?.find((s: any) => s.codec_type === t)?.duration);
  return { video: dur("video"), audio: dur("audio") };
};

const sceneKeyFrames = (id: string) => {
  const dir = publicReelDir(id);
  const script = JSON.parse(readFileSync(join(dir, "script.json"), "utf8"));
  const timing = existsSync(join(dir, "timing.json")) ? JSON.parse(readFileSync(join(dir, "timing.json"), "utf8")) : { scenes: {} };
  const v2 = timing.version === 2 && timing.audio && existsSync(join(dir, timing.audio));
  let prevEnd = 0;
  const input = script.scenes.map((s: any) => {
    const t = timing.scenes?.[s.id];
    const speechSec = t?.durationSec > 0 ? t.durationSec : estimateSpeechSec(sceneSpokenText(s), s.delivery?.pace, LANGUAGE.charsPerSec);
    const pauseMs = pauseMsFor(s);
    const startSec = v2 ? (typeof t?.startSec === "number" ? t.startSec : prevEnd) : undefined;
    if (v2) prevEnd = startSec + speechSec + pauseMs / 1000;
    return { id: s.id, speechSec, pauseMs, startSec };
  });
  const tl = layoutTimeline(input, v2 ? "v2" : "v1", { fps: 30, transitionFrames: 10, endCardFrames: 84, firstLeadFrames: 4, totalSec: timing.totalSec });
  return tl.scenes.map((L, i) => ({ id: input[i].id, frame: L.startFrame + L.leadFrames + Math.round(L.captionFrames * 0.6) }));
};

const props = (id: string) => {
  const soundDir = (argValue("sound-dir") ?? process.env.SOUND_MANIFEST_DIR ?? "audio").replace(/^\/+|\/+$/g, "");
  const abs = join(VIDEO_DIR, "public", soundDir);
  const manifests = existsSync(abs) ? readdirSync(abs).filter((f) => /^manifest\..+\.json$/.test(f)).sort() : [];
  console.log(`[render] sound library: public/${soundDir}/ (${manifests.length ? manifests.join(", ") : "no manifests: visuals/dialogue only"})`);
  return JSON.stringify({ reelId: id, soundManifestDir: soundDir, ...(manifests.length ? { soundManifests: manifests } : {}) });
};

const LOUDNESS = { I: -14, TP: -1 };

const measureLoudness = (file: string) => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", `loudnorm=I=${LOUDNESS.I}:TP=${LOUDNESS.TP}:LRA=11:print_format=json`, "-f", "null", "-"], {
    encoding: "utf8",
  });
  const m = r.stderr.match(/\{[^{}]*"input_i"[^{}]*\}/);
  if (!m) throw new Error("loudnorm pass 1 printed no measurement");
  return JSON.parse(m[0]) as Record<string, string>;
};

const readLoudness = (file: string) => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-nostats", "-i", file, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"], { encoding: "utf8" });
  const summary = r.stderr.slice(r.stderr.lastIndexOf("Summary:"));
  const I = Number(summary.match(/I:\s+(-?[\d.]+) LUFS/)?.[1]);
  const TP = Number(summary.match(/Peak:\s+(-?[\d.]+|-inf) dBFS/)?.[1]);
  return { I, TP };
};

export const renderReel = (id: string) => {
  prepare(id);
  ensureDir(RENDERS_DIR);
  const outArg = argValue("out");
  const out = outArg ? resolve(VIDEO_DIR, outArg) : join(RENDERS_DIR, `${id}.mp4`);
  ensureDir(dirname(out));
  const raw = out.replace(/\.mp4$/, "") + ".raw.mp4";
  const t0 = Date.now();
  const frames = argValue("frames");
  run("npx", ["remotion", "render", "src/index.ts", "Reel", raw, `--props=${props(id)}`, "--codec=h264", "--crf=14", "--jpeg-quality=95", "--log=info", ...(frames ? [`--frames=${frames}`] : [])]);
  const t1 = Date.now();
  const hasAudio = probe(raw).includes("codec_type=audio");
  const videoDur = videoSeconds(raw);
  let af: string | null = null;
  if (hasAudio) {
    const m = measureLoudness(raw);
    if (Number.isFinite(Number(m.input_i)) && Number(m.input_i) > -70) {
      const lra = Math.min(20, Math.max(11, Math.ceil(Number(m.input_lra)) + 1));
      af =
        `loudnorm=I=${LOUDNESS.I}:TP=${LOUDNESS.TP}:LRA=${lra}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}` +
        `:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true:print_format=summary,aresample=48000`;
      console.log(`[render] loudness pass 1: ${m.input_i} LUFS, ${m.input_tp} dBTP, LRA ${m.input_lra} -> target ${LOUDNESS.I} LUFS / ${LOUDNESS.TP} dBTP`);
    } else console.warn(`[render] audio is (near) silent (${m.input_i} LUFS): no loudness normalisation`);
  }
  const vf = "fps=30,scale=1080:1920:flags=lanczos,setsar=1,scale=out_color_matrix=bt709:out_range=tv,colorspace=all=bt709:iall=bt709,format=yuv420p";
  const achain = hasAudio ? [af, "apad"].filter(Boolean).join(",") : null;
  const args = ["-y", "-loglevel", "error", "-i", raw];
  if (!hasAudio) args.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo");
  args.push("-map", "0:v", "-map", hasAudio ? "0:a" : "1:a", "-vf", vf);
  if (achain) args.push("-af", achain);
  args.push("-c:v", "libx264", "-profile:v", "high", "-crf", "18", "-preset", "slow", "-pix_fmt", "yuv420p");
  args.push("-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709");
  args.push("-t", videoDur.toFixed(6), "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-ac", "2", "-shortest", "-movflags", "+faststart", out);
  run("ffmpeg", args);
  rmSync(raw);
  const p = probe(out);
  const ok =
    /codec_name=h264\|codec_type=video\|width=1080\|height=1920\|pix_fmt=yuv420p\|color_range=tv\|color_space=bt709/.test(p) &&
    /color_primaries=bt709/.test(p) &&
    /color_transfer=bt709/.test(p) &&
    /codec_name=aac\|codec_type=audio/.test(p);
  const dur = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", out], { encoding: "utf8" }));
  console.log(p.trim());
  const S = streamSeconds(out);
  const aOff = S.audio - S.video;
  const alignOk = Number.isFinite(aOff) && Math.abs(aOff) <= 1 / 30;
  console.log(`[render] stream lengths: video ${S.video.toFixed(3)} s, audio ${S.audio.toFixed(3)} s (audio−video ${aOff.toFixed(3)} s): ${alignOk ? "PASS" : "FAIL"}`);
  let loudOk = true;
  if (af) {
    const L = readLoudness(out);
    loudOk = Math.abs(L.I - LOUDNESS.I) <= 1 && L.TP <= LOUDNESS.TP + 0.5;
    console.log(`[render] loudness: ${L.I.toFixed(1)} LUFS integrated, ${L.TP.toFixed(1)} dBTP true peak: ${loudOk ? "PASS" : "FAIL"}`);
    if (frames && !loudOk) {
      console.warn("[render] partial render (--frames): loudness result is informational only");
      loudOk = true;
    }
  }
  console.log(
    `[render] ${out} — ${dur.toFixed(1)} s video, ${(statSync(out).size / 1e6).toFixed(1)} MB, remotion ${((t1 - t0) / 1000).toFixed(0)} s, ffprobe check: ${ok ? "PASS" : "FAIL"}`,
  );
  if (!ok || !alignOk || !loudOk) process.exit(1);
};

export const renderStills = (id: string) => {
  prepare(id);
  const dir = join(RENDERS_DIR, "stills");
  ensureDir(dir);
  for (const k of sceneKeyFrames(id)) {
    run("npx", ["remotion", "still", "src/index.ts", "Reel", join(dir, `${id}-${k.id}.png`), `--frame=${k.frame}`, `--props=${props(id)}`, "--log=error"]);
    console.log(`[stills] ${id}-${k.id}.png @ frame ${k.frame}`);
  }
};

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const id = reelIdArg();
    if (process.argv.includes("--stills")) renderStills(id);
    else renderReel(id);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
