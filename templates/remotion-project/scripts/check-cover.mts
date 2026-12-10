// npm run check-cover -- [<reel-id>] [--brief=<path>] [--cover-theme=<path>] [--image=<path>] [--skip-image] [--json=<path>]
// Gate checks for reel cover: 1:1 & 4:5 grid-safe area, word limit, min glyph height,
// WCAG >= 4.5 contrast ratio, zero face/text overlap, and PNG format/dimension/size check.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  boxesOverlap,
  boxInside,
  contrastRatio,
  mergeCoverTheme,
  rectToBox,
  resolveCover,
  type Box,
  type CoverBrief,
  type CoverThemeConfig,
} from "../src/lib/cover.ts";
import { argValue, ensureDir, publicReelDir, RENDERS_DIR, REPO_DIR, VIDEO_DIR } from "./lib.mts";

const positionalId = () => process.argv.slice(2).find((a) => !a.startsWith("-"));
const skipImage = process.argv.includes("--skip-image");

const readJsonIfExists = <T,>(path: string | undefined): T | null => {
  if (!path || !existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
};

const readPngMeta = (path: string): { valid: boolean; width: number; height: number; bytes: number; reason?: string } => {
  if (!existsSync(path)) return { valid: false, width: 0, height: 0, bytes: 0, reason: "file not found" };
  const bytes = statSync(path).size;
  const buf = readFileSync(path);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 24 || !buf.subarray(0, 8).equals(sig) || buf.toString("ascii", 12, 16) !== "IHDR") {
    return { valid: false, width: 0, height: 0, bytes, reason: "not a valid PNG (missing PNG/IHDR header)" };
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return { valid: true, width, height, bytes };
};

const briefArg = argValue("brief");
const preBrief = briefArg ? readJsonIfExists<CoverBrief>(resolve(briefArg)) : null;
const id = positionalId() ?? preBrief?.reelId ?? "example";

const scriptPath = [
  join(VIDEO_DIR, "content", "reels", id, "script.json"),
  join(REPO_DIR, "content", "reels", id, "script.json"),
  join(VIDEO_DIR, "fixtures", id, "script.json"),
  join(publicReelDir(id), "script.json"),
].find((p) => existsSync(p));
if (!scriptPath) {
  console.error(`[check-cover] no script.json for "${id}"`);
  process.exit(2);
}

const briefPath = briefArg
  ? resolve(briefArg)
  : [
      join(VIDEO_DIR, "content", "reels", id, "cover-brief.json"),
      join(REPO_DIR, "content", "reels", id, "cover-brief.json"),
      join(VIDEO_DIR, "fixtures", id, "cover-brief.json"),
      join(publicReelDir(id), "cover-brief.json"),
    ].find((p) => existsSync(p));
if (briefArg && !existsSync(briefPath!)) {
  console.error(`[check-cover] brief not found: ${briefPath}`);
  process.exit(2);
}

const themeArg = argValue("cover-theme");
// Accept cwd-relative, template-relative, and repo-relative theme paths:
// npm --prefix runs this script with cwd inside the template dir, while
// repo-root invocations pass packs/<channel>/theme/cover.json.
const themePath = themeArg
  ? [resolve(themeArg), resolve(VIDEO_DIR, themeArg), resolve(REPO_DIR, themeArg)].find((p) => existsSync(p))
  : [join(VIDEO_DIR, "theme", "cover.json"), join(REPO_DIR, "packs", "example", "theme", "cover.json")].find((p) =>
      existsSync(p),
    );
if (themeArg && !themePath) {
  console.error(`[check-cover] cover theme not found: ${themeArg}`);
  process.exit(2);
}

const script = JSON.parse(readFileSync(scriptPath, "utf8"));
const brief = briefPath ? (readJsonIfExists<CoverBrief>(briefPath) ?? undefined) : undefined;
const coverTheme = mergeCoverTheme(readJsonIfExists<Partial<CoverThemeConfig>>(themePath));
const resolved = resolveCover({ reelId: id, script, brief, coverTheme });

type CheckRecord = { name: string; ok: boolean; detail: string };
const checks: CheckRecord[] = [];
const failures: string[] = [];
const check = (name: string, ok: boolean, detail: string) => {
  checks.push({ name, ok, detail });
  console.log(`  ${ok ? "OK  " : "FAIL"} ${name}: ${detail}`);
  if (!ok) failures.push(`${name}: ${detail}`);
};

console.log(
  `[cover] ${id} — layout=${resolved.layout}, bg=${resolved.backgroundMode}, hook="${resolved.hookText}" (${resolved.hookWords}w)`,
);

// 1. Hook text length
check(
  "hook_non_empty",
  resolved.hookText.length > 0,
  resolved.hookText.length > 0 ? `"${resolved.hookText}"` : "hookText is empty",
);
check(
  "hook_word_limit",
  resolved.hookWords <= coverTheme.layout.maxHookWords,
  `${resolved.hookWords} words <= ${coverTheme.layout.maxHookWords}`,
);

// 2. Grid-safe area (1:1 centre crop + 4:5 profile-grid crop)
const boxStr = (b: Box) => `[${b.x0}..${b.x1}, ${b.y0}..${b.y1}]`;
check(
  "hook_inside_1x1_safe",
  boxInside(resolved.hookGeom.cardBox, resolved.gridSafe1x1),
  `hook ${boxStr(resolved.hookGeom.cardBox)} inside 1:1 safe ${boxStr(resolved.gridSafe1x1)}`,
);
check(
  "hook_inside_4x5_safe",
  boxInside(resolved.hookGeom.cardBox, resolved.gridSafe4x5),
  `hook ${boxStr(resolved.hookGeom.cardBox)} inside 4:5 safe ${boxStr(resolved.gridSafe4x5)}`,
);
if (resolved.eyebrowGeom) {
  check(
    "eyebrow_inside_1x1_safe",
    boxInside(resolved.eyebrowGeom.box, resolved.gridSafe1x1),
    `eyebrow ${boxStr(resolved.eyebrowGeom.box)} inside 1:1 safe ${boxStr(resolved.gridSafe1x1)}`,
  );
}

const grid1x1Box = rectToBox(resolved.grid1x1);
const grid4x5Box = rectToBox(resolved.grid4x5);
const allFaces: { label: string; box: Box }[] = [
  ...resolved.characters.map((c) => ({ label: c.id, box: c.faceBox })),
  ...resolved.manualFaceBoxes.map((box, i) => ({ label: `face-${i + 1}`, box })),
];

for (const f of allFaces) {
  check(
    `face_inside_1x1(${f.label})`,
    boxInside(f.box, grid1x1Box),
    `face ${boxStr(f.box)} inside 1:1 ${boxStr(grid1x1Box)}`,
  );
  check(
    `face_inside_4x5(${f.label})`,
    boxInside(f.box, grid4x5Box),
    `face ${boxStr(f.box)} inside 4:5 ${boxStr(grid4x5Box)}`,
  );
}

if (resolved.propDisc) {
  check(
    "prop_inside_4x5",
    boxInside(resolved.propDisc.box, grid4x5Box),
    `prop "${resolved.propDisc.id}" ${boxStr(resolved.propDisc.box)} inside 4:5 ${boxStr(grid4x5Box)}`,
  );
}

// 3. Minimum glyph height
check(
  "min_glyph_height",
  resolved.hookGeom.fontSize >= coverTheme.layout.minGlyphPx,
  `hook font ${resolved.hookGeom.fontSize}px >= ${coverTheme.layout.minGlyphPx}px`,
);
if (resolved.eyebrowGeom) {
  check(
    "eyebrow_glyph_height",
    resolved.eyebrowGeom.fontSize >= 24,
    `eyebrow font ${resolved.eyebrowGeom.fontSize}px >= 24px`,
  );
}

// 4. WCAG 2.1 contrast ratio >= 4.5
const hookContrast = contrastRatio(resolved.colors.text, resolved.colors.backing);
check(
  "hook_contrast",
  hookContrast >= coverTheme.layout.minContrastRatio,
  `${resolved.colors.text} on ${resolved.colors.backing} = ${hookContrast.toFixed(2)}:1 >= ${coverTheme.layout.minContrastRatio}:1`,
);
if (resolved.eyebrowGeom) {
  const ebContrast = contrastRatio(resolved.colors.eyebrowText, resolved.colors.eyebrowBg);
  check(
    "eyebrow_contrast",
    ebContrast >= coverTheme.layout.minContrastRatio,
    `${resolved.colors.eyebrowText} on ${resolved.colors.eyebrowBg} = ${ebContrast.toFixed(2)}:1 >= ${coverTheme.layout.minContrastRatio}:1`,
  );
}

// 5. No overlap of text with faces (or prop/burst)
for (const f of allFaces) {
  const overlapHook = boxesOverlap(resolved.hookGeom.cardBox, f.box, 10);
  check(
    `no_face_overlap_hook(${f.label})`,
    !overlapHook,
    overlapHook
      ? `hook ${boxStr(resolved.hookGeom.cardBox)} overlaps face ${boxStr(f.box)}`
      : `hook ${boxStr(resolved.hookGeom.cardBox)} clear of face ${boxStr(f.box)}`,
  );
  if (resolved.eyebrowGeom) {
    const overlapEb = boxesOverlap(resolved.eyebrowGeom.box, f.box, 6);
    check(
      `no_face_overlap_eyebrow(${f.label})`,
      !overlapEb,
      overlapEb
        ? `eyebrow ${boxStr(resolved.eyebrowGeom.box)} overlaps face ${boxStr(f.box)}`
        : `eyebrow clear of face ${f.label}`,
    );
  }
  if (resolved.burst) {
    const overlapBurst = boxesOverlap(resolved.burst.box, f.box, 4);
    check(
      `no_face_overlap_burst(${f.label})`,
      !overlapBurst,
      overlapBurst ? `burst overlaps face ${f.label}` : `burst clear of face ${f.label}`,
    );
  }
}

if (resolved.propDisc) {
  const overlapProp = boxesOverlap(resolved.hookGeom.cardBox, resolved.propDisc.box, 6);
  check(
    "no_prop_overlap_hook",
    !overlapProp,
    overlapProp
      ? `hook ${boxStr(resolved.hookGeom.cardBox)} overlaps prop ${boxStr(resolved.propDisc.box)}`
      : `hook clear of prop "${resolved.propDisc.id}"`,
  );
}

// 6. Image format / dimensions / size
if (!skipImage) {
  const imageArg = argValue("image");
  // Resolve like the other path args: an existing cwd-relative path wins,
  // otherwise fall back to the template project dir (out/cover.png there).
  const resolveImage = (p: string): string => {
    const cwdPath = resolve(p);
    if (existsSync(cwdPath)) return cwdPath;
    const videoPath = resolve(VIDEO_DIR, p);
    return existsSync(videoPath) ? videoPath : cwdPath;
  };
  const imgPath = imageArg ? resolveImage(imageArg) : join(RENDERS_DIR, "cover.png");
  const meta = readPngMeta(imgPath);
  const expectedW = coverTheme.canvas.width;
  const expectedH = coverTheme.canvas.height;
  check(
    "image_format_png",
    meta.valid,
    meta.valid ? `valid PNG at ${imgPath}` : `${imgPath}: ${meta.reason}`,
  );
  if (meta.valid) {
    check(
      "image_dimensions",
      meta.width === expectedW && meta.height === expectedH,
      `${meta.width}x${meta.height} == ${expectedW}x${expectedH}`,
    );
    check(
      "image_file_size",
      meta.bytes >= 10_000 && meta.bytes <= coverTheme.layout.maxFileBytes,
      `${(meta.bytes / 1024).toFixed(1)} KB within 10 KB..${(coverTheme.layout.maxFileBytes / 1024 / 1024).toFixed(1)} MB`,
    );
  }
}

const jsonOut = argValue("json");
if (jsonOut) {
  const outPath = resolve(jsonOut);
  ensureDir(dirname(outPath));
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        ok: failures.length === 0,
        reelId: id,
        hookText: resolved.hookText,
        hookWords: resolved.hookWords,
        layout: resolved.layout,
        backgroundMode: resolved.backgroundMode,
        hookContrast: Number(hookContrast.toFixed(2)),
        checks,
        failures,
      },
      null,
      2,
    ),
  );
}

if (failures.length) {
  console.error(`[check-cover] FAIL (${failures.length} failure(s))`);
  process.exit(1);
}
console.log(`[check-cover] PASS (${checks.length} check(s) passed)`);
