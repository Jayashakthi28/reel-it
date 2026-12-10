// npm run prepare-reel -- <reel-id> [--script=<path>]
// Copies script.json into public/reels/<id>/script.json and validates it against the active theme.
import { copyFileSync, existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { argValue, ensureDir, publicReelDir, reelIdArg, REPO_DIR, validateScript, VIDEO_DIR } from "./lib.mts";

export const prepare = (id: string) => {
  const dest = publicReelDir(id);
  ensureDir(dest);
  const explicit = argValue("script");
  const candidates = [
    ...(explicit ? [resolve(explicit)] : []),
    join(VIDEO_DIR, "content", "reels", id, "script.json"),
    join(REPO_DIR, "content", "reels", id, "script.json"),
    join(VIDEO_DIR, "fixtures", id, "script.json"),
  ];
  const src = candidates.find((p) => existsSync(p));
  if (src) {
    copyFileSync(src, join(dest, "script.json"));
    console.log(`[prepare] ${src} -> ${join(dest, "script.json")}`);
  } else if (!existsSync(join(dest, "script.json"))) {
    throw new Error(`no script.json for "${id}" in content/reels/${id}/ or fixtures/${id}/`);
  }
  // Copy a cover brief alongside the script when present, so the studio
  // Cover still resolves the same brief the render-cover script passes.
  const briefSrc = [
    join(VIDEO_DIR, "content", "reels", id, "cover-brief.json"),
    join(VIDEO_DIR, "fixtures", id, "cover-brief.json"),
  ].find((p) => existsSync(p));
  if (briefSrc) {
    copyFileSync(briefSrc, join(dest, "cover-brief.json"));
    console.log(`[prepare] ${briefSrc} -> ${join(dest, "cover-brief.json")}`);
  }
  const errs = validateScript(join(dest, "script.json"));
  if (errs.length) {
    console.error(`[prepare] ${id}: script.json violates the contract:\n  - ${errs.join("\n  - ")}`);
    throw new Error("invalid script.json");
  }
  const files = readdirSync(dest);
  const wavs = files.filter((f) => f.endsWith(".wav"));
  console.log(`[prepare] ${id}: ok — ${wavs.length} wav(s), timing.json ${files.includes("timing.json") ? "present" : "absent (durations estimated or read from wavs)"}`);
};

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    prepare(reelIdArg());
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
