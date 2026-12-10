// npm run qa-sheets -> renders pose sheets for every pack character + Faces + Props into out/stills/
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { CHARACTER_IDS } from "../src/lib/theme.ts";
import { ensureDir, RENDERS_DIR, VIDEO_DIR } from "./lib.mts";

const outDir = join(RENDERS_DIR, "stills");
ensureDir(outDir);

const still = (comp: string, file: string) => {
  const r = spawnSync("npx", ["remotion", "still", comp, join(outDir, file), "--log=error"], {
    stdio: "inherit",
    cwd: VIDEO_DIR,
  });
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log(`[qa-sheets] ${file}`);
};

for (const cid of CHARACTER_IDS) {
  still(`Sheet-${cid}`, `sheet-${cid}.png`);
}
still("Faces", "sheet-faces.png");
still("Props", "sheet-props.png");
