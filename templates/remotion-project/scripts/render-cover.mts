// npm run render:cover -- [<reel-id>] [--brief=<path>] [--cover-theme=<path>] [--frame-bg=<path>] [--out=<path>] [--debug]
// npm run render:cover:example -> out/cover.png
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { mergeCoverTheme, resolveCover, type CoverBrief, type CoverThemeConfig } from "../src/lib/cover.ts";
import { argValue, ensureDir, publicReelDir, RENDERS_DIR, REPO_DIR, VIDEO_DIR } from "./lib.mts";
import { prepare } from "./prepare.mts";

const positionalId = () => process.argv.slice(2).find((a) => !a.startsWith("-"));

const readJsonIfExists = <T,>(path: string | undefined): T | null => {
  if (!path || !existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8")) as T;
};

const findBriefPath = (id: string): string | undefined => {
  const explicit = argValue("brief");
  if (explicit) {
    const abs = resolve(explicit);
    if (!existsSync(abs)) throw new Error(`cover brief not found: ${abs}`);
    return abs;
  }
  return [
    join(VIDEO_DIR, "content", "reels", id, "cover-brief.json"),
    join(REPO_DIR, "content", "reels", id, "cover-brief.json"),
    join(VIDEO_DIR, "fixtures", id, "cover-brief.json"),
    join(publicReelDir(id), "cover-brief.json"),
  ].find((p) => existsSync(p));
};

const findCoverThemePath = (): string | undefined => {
  const explicit = argValue("cover-theme");
  if (explicit) {
    // npm --prefix changes cwd to the template dir; accept cwd-, template-,
    // and repo-relative paths alike.
    const abs = [resolve(explicit), resolve(VIDEO_DIR, explicit), resolve(REPO_DIR, explicit)].find((p) =>
      existsSync(p),
    );
    if (!abs) throw new Error(`cover theme not found: ${explicit}`);
    return abs;
  }
  return [
    join(VIDEO_DIR, "theme", "cover.json"),
    join(REPO_DIR, "packs", "example", "theme", "cover.json"),
  ].find((p) => existsSync(p));
};

export const renderCover = () => {
  const briefArg = argValue("brief");
  const preBrief = briefArg ? readJsonIfExists<CoverBrief>(resolve(briefArg)) : null;
  const id = positionalId() ?? preBrief?.reelId ?? "example";

  prepare(id);
  ensureDir(RENDERS_DIR);

  const briefPath = findBriefPath(id);
  const brief = briefPath ? readJsonIfExists<CoverBrief>(briefPath) ?? undefined : undefined;
  const themePath = findCoverThemePath();
  const coverTheme: CoverThemeConfig = mergeCoverTheme(readJsonIfExists<Partial<CoverThemeConfig>>(themePath));

  // Optional reel frame background: copy local file into public/reels/<id>/cover-bg.<ext>
  const frameBgArg = argValue("frame-bg");
  const rawFrameSrc = frameBgArg ?? brief?.background?.frameSrc ?? null;
  let effectiveBrief: CoverBrief | undefined = brief ? { ...brief } : undefined;
  if (rawFrameSrc) {
    const localCandidate = [resolve(rawFrameSrc), resolve(VIDEO_DIR, rawFrameSrc), resolve(REPO_DIR, rawFrameSrc)].find((p) =>
      existsSync(p),
    );
    if (localCandidate) {
      const ext = extname(localCandidate) || ".png";
      const destName = `cover-bg${ext}`;
      const dest = join(publicReelDir(id), destName);
      copyFileSync(localCandidate, dest);
      effectiveBrief = {
        hookText: brief?.hookText ?? "",
        ...(brief ?? {}),
        background: {
          ...(brief?.background ?? {}),
          mode: "reel-frame",
          frameSrc: `reels/${id}/${destName}`,
        },
      };
      if (!brief?.hookText) delete (effectiveBrief as Partial<CoverBrief>).hookText;
      console.log(`[render-cover] frame background: ${localCandidate} -> public/reels/${id}/${destName}`);
    }
  }

  const script = JSON.parse(readFileSync(join(publicReelDir(id), "script.json"), "utf8"));
  const resolved = resolveCover({ reelId: id, script, brief: effectiveBrief, coverTheme });
  for (const w of resolved.warnings) console.warn(`[render-cover] warn: ${w}`);

  const debugGrid = process.argv.includes("--debug");
  const outArg = argValue("out");
  const out = outArg ? resolve(VIDEO_DIR, outArg) : join(RENDERS_DIR, "cover.png");
  ensureDir(dirname(out));

  const propsJson = JSON.stringify({
    reelId: id,
    ...(effectiveBrief ? { brief: effectiveBrief } : {}),
    coverTheme,
    debugGrid,
  });

  const r = spawnSync(
    "npx",
    ["remotion", "still", "src/index.ts", "Cover", out, `--props=${propsJson}`, "--image-format=png", "--log=error"],
    { stdio: "inherit", cwd: VIDEO_DIR },
  );
  if (r.status !== 0) {
    throw new Error(`remotion still Cover failed (${r.status})`);
  }
  const bytes = statSync(out).size;
  console.log(
    `[render-cover] ${out} — ${(bytes / 1024).toFixed(1)} KB, layout=${resolved.layout}, bg=${resolved.backgroundMode}, hook="${resolved.hookText}"${debugGrid ? " [debugGrid]" : ""}`,
  );
};

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    renderCover();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
}
