/**
 * Sound layer planning: loads cue manifests (public/<dir>/manifest.*.json) and combines resolved
 * scenes with sound-design.json into a serialisable list of clips (ambience, sfx, music).
 */
import { staticFile } from "remotion";
import designJson from "../../sound-design.json" with { type: "json" };
import type { ReelScript, ResolvedScene, SceneAudio, SoundClip, SoundLayerKind, SoundPlan } from "./schema";

type At = { cue: string; level_db: number };
export type SoundDesign = {
  library_reference_lufs: number;
  dialogue_db: number;
  ambience: {
    level_db: number;
    crossfade_sec: number;
    fade_in_sec: number;
    fade_out_sec: number;
    by_background: Record<string, string>;
    end_card: string;
  };
  sfx: {
    level_db: number;
    transition: At & { at_frame: number; into_end_card: boolean };
    camera_shake: At & { at_frame_from_speech: number };
    burst: { cues: string[]; level_db: number; at_frame_from_speech: number };
    label: At & { at_frame_from_speech: number };
    prop_entrance: { level_db: number; at_frame: number; skip_if_same_as_previous: boolean; default: string; by_prop: Record<string, string> };
    override_level_db: number;
    end_card: (At & { at_sec: number })[];
  };
  music: {
    bed_db: number;
    duck_db: number;
    duck_attack_sec: number;
    duck_release_sec: number;
    fade_in_sec: number;
    fade_out_sec: number;
    end_swell_db: number;
    end_swell_sec: number;
    default: string;
    by_emotion: Record<string, string>;
    hook_sting: At & { at_sec: number };
    scene_sting: At;
    legacy_bed_file: string;
  };
};
export const SOUND_DESIGN = designJson as unknown as SoundDesign;
export const DEFAULT_MANIFESTS = ["manifest.sfx.json", "manifest.music.json", "manifest.ambience.json"];

export type LibraryFile = { src: string; gainDb: number };
export type SoundLibrary = Record<string, { layer: SoundLayerKind; files: LibraryFile[] }>;

type Row = Record<string, unknown>;
const META_KEYS = new Set(["version", "$schema", "$comment", "comment", "updated", "date", "license", "licence", "notes", "generated", "generator", "source", "description"]);

const layerOf = (hint: unknown, cue: string, manifestName: string): SoundLayerKind => {
  const h = String(hint ?? "").toLowerCase();
  if (/amb/.test(h)) return "ambience";
  if (/music|sting|bed/.test(h)) return "music";
  if (/sfx|fx|effect|foley/.test(h)) return "sfx";
  if (/^(bed|sting)-/.test(cue)) return "music";
  if (/^amb-/.test(cue) || SOUND_DESIGN.ambience.by_background[cue] === cue || Object.values(SOUND_DESIGN.ambience.by_background).includes(cue)) {
    return "ambience";
  }
  return /music/.test(manifestName) ? "music" : /amb/.test(manifestName) ? "ambience" : "sfx";
};

const numberOf = (...v: unknown[]) => {
  for (const x of v) if (typeof x === "number" && Number.isFinite(x)) return x;
  return null;
};

export const parseManifest = (json: unknown, manifestName: string, dir: string, refLufs: number) => {
  const out: { cue: string; layer: SoundLayerKind; file: LibraryFile }[] = [];
  const resolvePath = (p: string) => {
    let f = p.replace(/\\/g, "/");
    const pub = f.lastIndexOf("public/");
    if (pub >= 0) return f.slice(pub + "public/".length);
    f = f.replace(/^\.?\//, "");
    return f.startsWith(`${dir}/`) ? f : `${dir}/${f}`;
  };
  const addRow = (row: Row | string, cueHint: string | null, layerHint: string | null) => {
    const r: Row = typeof row === "string" ? { file: row } : row;
    const path = [r.file, r.path, r.src, r.filename, r.url].find((x) => typeof x === "string" && !/^https?:/.test(x as string)) as string | undefined;
    if (!path) return;
    let cue = (r.cue ?? r.cue_id ?? cueHint ?? r.id ?? r.name ?? r.key) as string | undefined;
    if (typeof cue !== "string" || !cue) return;
    cue = cue.trim();
    if (!r.cue && !cueHint) cue = cue.replace(/[-_.]?(v|var)?\d+$/i, "");
    const lufs = numberOf(r.lufs, r.loudness_lufs, r.integrated_lufs, r.lufs_i, r.loudness);
    const gainDb = (numberOf(r.gain_db, r.gainDb, r.gain) ?? 0) + (lufs !== null ? refLufs - lufs : 0);
    out.push({ cue, layer: layerOf(r.kind ?? r.type ?? r.category ?? r.layer ?? r.group ?? layerHint, cue, manifestName), file: { src: resolvePath(path), gainDb } });
  };
  const walk = (node: unknown, cueHint: string | null, layerHint: string | null, depth: number): void => {
    if (depth > 4 || node === null || node === undefined) return;
    if (typeof node === "string") return addRow(node, cueHint, layerHint);
    if (Array.isArray(node)) return node.forEach((n) => walk(n, cueHint, layerHint, depth + 1));
    if (typeof node !== "object") return;
    const o = node as Row;
    if (["file", "path", "src", "filename"].some((k) => typeof o[k] === "string")) {
      if (Array.isArray(o.files) || Array.isArray(o.variants)) {
        const cue = (o.cue ?? cueHint ?? o.id ?? o.name) as string | null;
        return walk(o.files ?? o.variants, cue, (o.kind ?? o.type ?? o.layer ?? layerHint) as string | null, depth + 1);
      }
      return addRow(o, cueHint, layerHint);
    }
    if (Array.isArray(o.files) || Array.isArray(o.variants)) {
      const cue = (o.cue ?? cueHint ?? o.id ?? o.name) as string | null;
      const lay = (o.kind ?? o.type ?? o.layer ?? o.category ?? layerHint) as string | null;
      const list = (o.files ?? o.variants) as unknown[];
      if (o.gain_db !== undefined || o.lufs !== undefined) {
        return list.forEach((f) => addRow(typeof f === "string" ? { file: f, gain_db: o.gain_db, lufs: o.lufs } : (f as Row), cue, lay));
      }
      return walk(list, cue, lay, depth + 1);
    }
    for (const [k, v] of Object.entries(o)) {
      if (META_KEYS.has(k)) continue;
      if (["cues", "entries", "rows", "items", "sounds", "library"].includes(k)) walk(v, cueHint, layerHint, depth + 1);
      else if (["ambience", "ambiences", "sfx", "music"].includes(k)) walk(v, cueHint, k, depth + 1);
      else walk(v, k, layerHint, depth + 1);
    }
  };
  walk(json, null, null, 0);
  return out;
};

const headOk = async (path: string, signal?: AbortSignal) => {
  try {
    const res = await fetch(staticFile(path), { method: "HEAD", signal });
    return res.ok;
  } catch {
    return false;
  }
};

export const loadSoundLibrary = async (
  dir: string,
  names: string[],
  warn: (m: string) => void,
  signal?: AbortSignal,
): Promise<SoundLibrary> => {
  const lib: SoundLibrary = {};
  const cleanDir = dir.replace(/^\/+|\/+$/g, "");
  let found = 0;
  for (const name of names) {
    const path = `${cleanDir}/${name}`;
    let json: unknown = null;
    try {
      const res = await fetch(staticFile(path), { signal });
      if (res.ok) json = await res.json();
    } catch {
      json = null;
    }
    if (json === null) continue;
    found++;
    const rows = parseManifest(json, name, cleanDir, SOUND_DESIGN.library_reference_lufs);
    if (rows.length === 0) warn(`sound: ${path} has no usable rows`);
    const ok = await Promise.all(rows.map((r) => headOk(r.file.src, signal)));
    rows.forEach((r, i) => {
      if (!ok[i]) return warn(`sound: ${path}: file for cue "${r.cue}" missing (${r.file.src}), skipped`);
      const e = (lib[r.cue] ??= { layer: r.layer, files: [] });
      if (!e.files.some((f) => f.src === r.file.src)) e.files.push(r.file);
    });
  }
  if (found === 0) warn(`sound: no manifest found in public/${cleanDir}/ (tried ${names.join(", ")}); the reel has dialogue/visuals only`);
  return lib;
};

const hash = (s: string) => {
  let h = 0;
  for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0;
  return Math.abs(h);
};

export const bedCueFor = (script: ReelScript) =>
  script.meta?.music ?? SOUND_DESIGN.music.by_emotion[script.meta?.emotion ?? ""] ?? SOUND_DESIGN.music.default;

export const planSound = (a: {
  reelId: string;
  scenes: ResolvedScene[];
  script: ReelScript;
  endCardStart: number;
  endCardFrames: number;
  total: number;
  fps: number;
  transitionFrames: number;
  lib: SoundLibrary;
  legacyBed: string | null;
  warn: (m: string) => void;
}): SoundPlan => {
  const { scenes, fps, total, lib, endCardStart } = a;
  const T = a.transitionFrames;
  const cfg = SOUND_DESIGN;
  const sec = (s: number) => Math.round(s * fps);
  const clips: SoundClip[] = [];
  const missing = new Set<string>();
  const pick = (cue: string, variant: number): LibraryFile | null => {
    const e = lib[cue];
    if (!e || e.files.length === 0) {
      if (!missing.has(cue) && Object.keys(lib).length > 0) a.warn(`sound: cue "${cue}" not in the library, skipped`);
      missing.add(cue);
      return null;
    }
    return e.files[((variant % e.files.length) + e.files.length) % e.files.length];
  };
  const ov = (s: ResolvedScene): SceneAudio => s.soundOverride ?? {};

  const xf = Math.max(2, sec(cfg.ambience.crossfade_sec));
  type Seg = { cue: string | null; from: number; to: number; variant: number };
  const segs: Seg[] = [];
  const pushSeg = (cue: string | null, from: number, variant: number) => {
    const prev = segs[segs.length - 1];
    if (prev && prev.cue === cue) return;
    if (prev) prev.to = from;
    segs.push({ cue, from, to: total, variant });
  };
  scenes.forEach((s, i) => {
    const o = ov(s).ambience;
    const cue = o ? (o === "none" ? null : o) : (cfg.ambience.by_background[s.background] ?? null);
    pushSeg(cue === "none" ? null : cue, i === 0 ? 0 : s.startFrame + Math.round(T / 2), i);
  });
  const endAmb = cfg.ambience.end_card && cfg.ambience.end_card !== "none" ? cfg.ambience.end_card : null;
  pushSeg(endAmb, endCardStart + Math.round(T / 2), scenes.length);
  for (const g of segs) {
    if (!g.cue) continue;
    const f = pick(g.cue, g.variant);
    if (!f) continue;
    const first = g.from === 0;
    const last = g.to >= total;
    const from = first ? 0 : Math.max(0, g.from - Math.round(xf / 2));
    const to = last ? total : Math.min(total, g.to + Math.round(xf / 2));
    clips.push({
      key: `amb-${g.cue}-${from}`,
      layer: "ambience",
      cue: g.cue,
      src: f.src,
      from,
      durationInFrames: Math.max(1, to - from),
      loop: true,
      gainDb: cfg.ambience.level_db + f.gainDb,
      fadeInFrames: first ? sec(cfg.ambience.fade_in_sec) : xf,
      fadeOutFrames: last ? sec(cfg.ambience.fade_out_sec) : xf,
    });
  }

  const sfx: { cue: string; at: number; db: number; variant: number }[] = [];
  const add = (cue: string, at: number, db: number, variant: number) => sfx.push({ cue, at, db, variant });
  let bursts = 0;
  scenes.forEach((s, i) => {
    const A = s.startFrame;
    const speech = A + s.leadFrames;
    const o = ov(s);
    if (o.sfx) {
      for (const e of o.sfx) {
        if (!e?.cue) continue;
        const at =
          e.at === "end" ? speech + Math.min(s.speechFrames, s.durationInFrames - s.leadFrames - T) : typeof e.at === "number" ? speech + sec(e.at) : speech;
        add(e.cue, at, cfg.sfx.override_level_db, i);
      }
    } else {
      const c = cfg.sfx;
      if (i > 0 && c.transition.cue) add(c.transition.cue, A + c.transition.at_frame, c.transition.level_db, i);
      if (s.camera === "shake" && c.camera_shake.cue) add(c.camera_shake.cue, speech + c.camera_shake.at_frame_from_speech, c.camera_shake.level_db, i);
      if (s.burst && c.burst.cues.length) add(c.burst.cues[bursts++ % c.burst.cues.length], speech + c.burst.at_frame_from_speech, c.burst.level_db, i);
      if (s.label && c.label.cue) add(c.label.cue, speech + c.label.at_frame_from_speech, c.label.level_db, i);
      const prevProp = i > 0 ? scenes[i - 1].prop : null;
      if (s.prop && !(c.prop_entrance.skip_if_same_as_previous && prevProp === s.prop)) {
        add(c.prop_entrance.by_prop[s.prop] ?? c.prop_entrance.default, A + c.prop_entrance.at_frame, c.prop_entrance.level_db, i);
      }
    }
    const m = o.music;
    if (i === 0 && m !== "none" && m !== "bed" && cfg.music.hook_sting.cue) add(cfg.music.hook_sting.cue, sec(cfg.music.hook_sting.at_sec), cfg.music.hook_sting.level_db, i);
    else if (i > 0 && m === "sting" && cfg.music.scene_sting.cue) add(cfg.music.scene_sting.cue, A, cfg.music.scene_sting.level_db, i);
  });
  if (cfg.sfx.transition.into_end_card && cfg.sfx.transition.cue) add(cfg.sfx.transition.cue, endCardStart, cfg.sfx.transition.level_db, scenes.length);
  for (const e of cfg.sfx.end_card) add(e.cue, endCardStart + sec(e.at_sec), e.level_db, scenes.length);

  const placed: { cue: string; at: number }[] = [];
  for (const e of sfx) {
    const at = Math.max(0, Math.min(total - 1, e.at));
    if (placed.some((p) => p.cue === e.cue && Math.abs(p.at - at) <= 2)) continue;
    const f = pick(e.cue, e.variant);
    if (!f) continue;
    placed.push({ cue: e.cue, at });
    clips.push({
      key: `sfx-${e.cue}-${at}`,
      layer: lib[e.cue]?.layer === "music" ? "music" : "sfx",
      cue: e.cue,
      src: f.src,
      from: at,
      durationInFrames: null,
      loop: false,
      gainDb: e.db + f.gainDb,
      fadeInFrames: 0,
      fadeOutFrames: 0,
    });
  }

  const bedCue = bedCueFor(a.script);
  if (bedCue && bedCue !== "none") {
    const f = pick(bedCue, hash(a.reelId)) ?? (a.legacyBed ? { src: a.legacyBed, gainDb: 0 } : null);
    if (f) {
      clips.push({
        key: `bed-${bedCue}`,
        layer: "music",
        cue: lib[bedCue] ? bedCue : "legacy-bed",
        src: f.src,
        from: 0,
        durationInFrames: total,
        loop: true,
        gainDb: cfg.music.bed_db + f.gainDb,
        fadeInFrames: sec(cfg.music.fade_in_sec),
        fadeOutFrames: sec(cfg.music.fade_out_sec),
        bed: true,
      });
    }
  }
  const bedMutes: [number, number][] = [];
  scenes.forEach((s, i) => {
    if (ov(s).music !== "none") return;
    const from = i === 0 ? 0 : s.startFrame + Math.round(T / 2);
    const to = i < scenes.length - 1 ? scenes[i + 1].startFrame + Math.round(T / 2) : endCardStart + Math.round(T / 2);
    bedMutes.push([from, to]);
  });

  return {
    clips,
    duck: {
      spans: scenes.filter((s) => s.speaker !== "none").map((s) => [s.startFrame + s.leadFrames, s.startFrame + s.leadFrames + s.speechFrames]),
      attackFrames: Math.max(1, sec(cfg.music.duck_attack_sec)),
      releaseFrames: Math.max(1, sec(cfg.music.duck_release_sec)),
      depthDb: cfg.music.duck_db,
    },
    bedMutes,
    swell: { from: endCardStart, frames: Math.max(1, sec(cfg.music.end_swell_sec)), gainDb: cfg.music.end_swell_db },
  };
};

export const dbToGain = (db: number) => (db <= -90 ? 0 : Math.pow(10, db / 20));
const ease = (p: number) => 0.5 - 0.5 * Math.cos(Math.PI * Math.min(1, Math.max(0, p)));

export const duckAmount = (plan: SoundPlan, f: number) => {
  const { spans, attackFrames: at, releaseFrames: rel } = plan.duck;
  let d = 0;
  for (const [a, b] of spans) {
    if (f < a - at || f > b + rel) continue;
    const v = f < a ? ease((f - (a - at)) / at) : f <= b ? 1 : 1 - ease((f - b) / rel);
    if (v > d) d = v;
    if (d >= 1) break;
  }
  return d;
};

export const muteAmount = (plan: SoundPlan, f: number) => {
  const r = plan.duck.releaseFrames;
  let m = 0;
  for (const [a, b] of plan.bedMutes) {
    const v = f < a ? 1 - ease((a - f) / r) : f <= b ? 1 : 1 - ease((f - b) / r);
    if (v > m) m = v;
  }
  return m;
};

export const clipVolume = (plan: SoundPlan, c: SoundClip, local: number) => {
  const f = c.from + local;
  let db = c.gainDb;
  if (c.bed) {
    const sw = plan.swell ? ease((f - plan.swell.from) / plan.swell.frames) : 0;
    db = c.gainDb + (plan.swell ? (plan.swell.gainDb - c.gainDb) * sw : 0) + plan.duck.depthDb * duckAmount(plan, f) * (1 - sw);
  }
  let g = dbToGain(db);
  if (c.fadeInFrames > 0 && local < c.fadeInFrames) g *= Math.sin((Math.PI / 2) * Math.max(0, local / c.fadeInFrames));
  if (c.durationInFrames !== null && c.fadeOutFrames > 0) {
    const left = c.durationInFrames - local;
    if (left < c.fadeOutFrames) g *= Math.sin((Math.PI / 2) * Math.max(0, left / c.fadeOutFrames));
  }
  if (c.bed && plan.bedMutes.length) g *= 1 - muteAmount(plan, f);
  return Math.min(1, Math.max(0, g));
};
