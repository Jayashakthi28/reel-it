// npm run check-explainer -- <reel-id>
//
// Layout + contract gate for data-driven explainer cut-ins (visual.explainer,
// see src/lib/explainer.ts). A reel with no explainer passes with a note, so
// older scripts keep passing S6g/S7p unchanged; a reel with one must satisfy
// every rule below or it goes back to S6 (placement/wording) or S7 (the
// subject prop is not drawn yet):
//
// - spec shape: lines == [host scene], 2-4 steps, subject_prop already visible
//   in the host scene and in the pack inventory, marks/graphics/sound enums;
// - every title/kicker/step string is copied from the host line (no new facts);
// - placement: 2-4 cut-ins per reel at most, never back-to-back, never over the
//   first 3 seconds (the hook), never on the final scene (the ask);
// - geometry: header/subject/caption boxes inside x 40..1040, top 10% (192),
//   bottom 22% exclusion (1498), and never overlapping each other or the
//   subject art; step tag pills never cover the subject prop (L40 placement rule);
// - text fit measured with the REAL display/caption font advances
//   (scripts/measure-text.mts), with a 6% safety margin for kerning/shaping;
// - timing: the host line lasts at least 4 s and every step stays up at least
//   0.7 s, timed from the caption's place in the spoken line.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  EXPLAINER_ART,
  EXPLAINER_CAPTION_LINE,
  EXPLAINER_CAPTION_TEXT_W,
  EXPLAINER_HEADER_TEXT_W,
  EXPLAINER_KICKER_FONT,
  EXPLAINER_LAYOUT,
  EXPLAINER_PROP_BOX,
  EXPLAINER_SAFE,
  EXPLAINER_TAG_FONT,
  EXPLAINER_TAG_H,
  EXPLAINER_TAG_SLOTS,
  EXPLAINER_TITLE_LINE,
  explainerCaptionFont,
  explainerNorm,
  explainerTiming,
  explainerTitleFont,
  normaliseExplainer,
  type ExplainerBox,
} from "../src/lib/explainer.ts";
import { PROPS } from "../src/lib/theme.ts";
import { sceneSpokenText } from "../src/lib/schema.ts";
import { loadFontMeasurer, type FontMeasurer } from "./measure-text.mts";
import { reelIdArg, reelTiming } from "./lib.mts";

const MARGIN = 1.06; // kerning/shaping headroom on top of real advances
const FPS = 30;

type ThemeJson = {
  fonts?: { display?: { family?: string; weights?: number[] }; caption?: { family?: string; weights?: number[] } };
};
const theme = JSON.parse(readFileSync(join(process.cwd(), "theme", "theme.json"), "utf8")) as ThemeJson;
const displayFamily = theme.fonts?.display?.family ?? "Fredoka";
const captionFamily = theme.fonts?.caption?.family ?? "Nunito";
const pickWeight = (weights: number[] | undefined, preferred: number) => (weights?.includes(preferred) ? preferred : (weights?.[0] ?? preferred));

const id = reelIdArg();
const time = reelTiming(id);
const script = time.script as any;
const scenes = (script.scenes ?? []) as any[];

const failures: string[] = [];
const check = (what: string, ok: boolean) => {
  console.log(`  ${ok ? "OK  " : "FAIL"} ${what}`);
  if (!ok) failures.push(what);
};

const insideSafe = (b: ExplainerBox) =>
  b.x >= EXPLAINER_SAFE.left && b.x + b.w <= EXPLAINER_SAFE.right && b.y >= EXPLAINER_SAFE.top && b.y + b.h <= EXPLAINER_SAFE.bottom;
const overlaps = (a: ExplainerBox, b: ExplainerBox) =>
  Math.max(a.x, b.x) < Math.min(a.x + a.w, b.x + b.w) && Math.max(a.y, b.y) < Math.min(a.y + a.h, b.y + b.h);

/** Greedy word wrap against a real measurer; a single word wider than the box is a hard fail. */
const wrapMeasured = (text: string, maxW: number, font: FontMeasurer, size: number): { lines: string[]; ok: boolean } => {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let ok = true;
  let cur = "";
  for (const word of words) {
    if (font.measure(word, size) * MARGIN > maxW) ok = false;
    const next = cur ? `${cur} ${word}` : word;
    if (cur && font.measure(next, size) * MARGIN > maxW) {
      lines.push(cur);
      cur = word;
    } else cur = next;
  }
  if (cur) lines.push(cur);
  return { lines: lines.length ? lines : [text], ok };
};

const hosts: { index: number; id: string }[] = [];
let displayFontM: FontMeasurer | null = null;
let captionFontM: FontMeasurer | null = null;

console.log(`[explainer] ${id}`);
for (let i = 0; i < scenes.length; i++) {
  const raw = scenes[i];
  const rawExplainer = raw?.visual?.explainer ?? raw?.explainer;
  if (rawExplainer === undefined || rawExplainer === null) continue;
  const sceneProps = [raw.visual?.prop, ...(Array.isArray(raw.visual?.props) ? raw.visual.props : [])].filter(Boolean).map(String);
  const spoken = sceneSpokenText(raw);
  const { spec, errors } = normaliseExplainer(rawExplainer, {
    sceneId: String(raw.id),
    spoken,
    sceneProps: [...new Set(sceneProps)],
    knownProps: PROPS,
  });
  console.log(`[scene] ${raw.id}`);
  for (const e of errors) check(`${raw.id}: ${e}`, false);
  if (!spec) continue;
  hosts.push({ index: i, id: String(raw.id) });

  if (!displayFontM) {
    displayFontM = await loadFontMeasurer(displayFamily, pickWeight(theme.fonts?.display?.weights, 700));
    captionFontM = await loadFontMeasurer(captionFamily, pickWeight(theme.fonts?.caption?.weights, 800));
    console.log(`  fonts: display=${displayFontM.family} ${displayFontM.weight} (${displayFontM.source})`);
    console.log(`  fonts: caption=${captionFontM.family} ${captionFontM.weight} (${captionFontM.source})`);
  }
  const display = displayFontM;
  const captionF = captionFontM!;

  // Placement rules.
  const t = time.scenes[i];
  const startSec = t.startFrame / FPS;
  check(`${raw.id}: cut-in starts at ${startSec.toFixed(2)}s, after the first 3s hook zone`, startSec >= 3);
  check(`${raw.id}: not on the final scene (the ask stays clear)`, i < scenes.length - 1);
  const durationSec = t.durationInFrames / FPS;
  check(`${raw.id}: host line lasts ${durationSec.toFixed(2)}s (>= 4s to read)`, durationSec >= 4);

  // Card geometry.
  for (const [name, box] of Object.entries(EXPLAINER_LAYOUT)) {
    check(`${raw.id}: ${name} box x ${box.x}..${box.x + box.w}, y ${box.y}..${box.y + box.h} inside x ${EXPLAINER_SAFE.left}..${EXPLAINER_SAFE.right}, y ${EXPLAINER_SAFE.top}..${EXPLAINER_SAFE.bottom}`, insideSafe(box));
  }
  const bands = Object.entries(EXPLAINER_LAYOUT);
  for (let a = 0; a < bands.length; a++)
    for (let b = a + 1; b < bands.length; b++)
      check(`${raw.id}: ${bands[a][0]} and ${bands[b][0]} boxes do not overlap`, !overlaps(bands[a][1], bands[b][1]));

  // Header text fit (real advances).
  const titleFont = explainerTitleFont(spec.title);
  const titleWrap = wrapMeasured(spec.title, EXPLAINER_HEADER_TEXT_W, display, titleFont);
  check(`${raw.id}: title "${explainerNorm(spec.title)}" fits the header at ${titleFont}px (${titleWrap.lines.length} line(s))`, titleWrap.ok);
  let headerNeed = titleWrap.lines.length * titleFont * EXPLAINER_TITLE_LINE;
  if (spec.kicker) {
    check(`${raw.id}: kicker fits one line at ${EXPLAINER_KICKER_FONT}px`, captionF.measure(spec.kicker, EXPLAINER_KICKER_FONT) * MARGIN <= EXPLAINER_HEADER_TEXT_W);
    headerNeed += 62 + 14;
  }
  check(`${raw.id}: header content ${Math.round(headerNeed)}px fits the ${EXPLAINER_LAYOUT.header.h}px band`, headerNeed <= EXPLAINER_LAYOUT.header.h);

  // Step captions + timing + tag pills.
  const timing = explainerTiming(spec, {
    durationSec,
    leadSec: t.leadFrames / FPS,
    speechSec: t.speechFrames / FPS,
    spoken,
  });
  spec.steps.forEach((step, si) => {
    const capFont = explainerCaptionFont(step.caption);
    const wrap = wrapMeasured(step.caption, EXPLAINER_CAPTION_TEXT_W, display, capFont);
    const capNeed = wrap.lines.length * capFont * EXPLAINER_CAPTION_LINE;
    check(`${raw.id} step ${si + 1}: caption fits at ${capFont}px (${wrap.lines.length} line(s), ${Math.round(capNeed)}px of ${EXPLAINER_LAYOUT.caption.h - 70}px)`, wrap.ok && capNeed <= EXPLAINER_LAYOUT.caption.h - 70);
    const gap = si + 1 < timing.beatsSec.length ? timing.beatsSec[si + 1] - timing.beatsSec[si] : timing.closeAtSec - timing.beatsSec[si];
    check(`${raw.id} step ${si + 1}: readable for ${gap.toFixed(2)}s (>= 0.7s)`, gap >= 0.7);

    // Tag pill: centred on its slot, real measured width + padding.
    const slot = EXPLAINER_TAG_SLOTS[si] ?? EXPLAINER_TAG_SLOTS[0];
    const pillW = display.measure(step.label, EXPLAINER_TAG_FONT) * MARGIN + 52;
    const pill: ExplainerBox = {
      x: EXPLAINER_LAYOUT.subject.x + slot.x - pillW / 2,
      y: EXPLAINER_LAYOUT.subject.y + slot.y - EXPLAINER_TAG_H / 2,
      w: pillW,
      h: EXPLAINER_TAG_H,
    };
    check(`${raw.id} step ${si + 1}: tag pill "${explainerNorm(step.label)}" x ${Math.round(pill.x)}..${Math.round(pill.x + pill.w)} inside x ${EXPLAINER_SAFE.left}..${EXPLAINER_SAFE.right}`, pill.x >= EXPLAINER_SAFE.left && pill.x + pill.w <= EXPLAINER_SAFE.right);
    // Never over the subject prop art (the card's own subject, per-step graphic).
    const pbox = EXPLAINER_PROP_BOX[step.graphic];
    const propBoxes: ExplainerBox[] =
      step.graphic === "split"
        ? [
            { x: EXPLAINER_LAYOUT.subject.x + 240 - pbox.fitW / 2, y: EXPLAINER_LAYOUT.subject.y + pbox.baseY - pbox.fitH, w: pbox.fitW, h: pbox.fitH },
            { x: EXPLAINER_LAYOUT.subject.x + 680 - pbox.fitW / 2, y: EXPLAINER_LAYOUT.subject.y + pbox.baseY - pbox.fitH, w: pbox.fitW, h: pbox.fitH },
          ]
        : [{ x: EXPLAINER_LAYOUT.subject.x + pbox.cx - pbox.fitW / 2, y: EXPLAINER_LAYOUT.subject.y + pbox.baseY - pbox.fitH, w: pbox.fitW, h: pbox.fitH }];
    for (const pb of propBoxes) check(`${raw.id} step ${si + 1}: tag pill does not cover the subject prop`, !overlaps(pill, pb));
    check(`${raw.id} step ${si + 1}: subject art stays in the ${EXPLAINER_ART.width}x${EXPLAINER_ART.height} art box`, pbox.cx - pbox.fitW / 2 >= 0 && pbox.cx + pbox.fitW / 2 <= EXPLAINER_ART.width && pbox.baseY - pbox.fitH >= 0 && pbox.baseY <= EXPLAINER_ART.height);
  });
}

// Per-reel placement.
if (hosts.length > 4) failures.push(`reel: ${hosts.length} explainer cut-ins (max 4 per reel)`);
for (let i = 1; i < hosts.length; i++) {
  if (hosts[i].index === hosts[i - 1].index + 1) failures.push(`reel: cut-ins on back-to-back lines ${hosts[i - 1].id} and ${hosts[i].id} (leave a normal scene between cut-ins)`);
}
if (hosts.length) {
  check(`reel: ${hosts.length} explainer cut-in(s) on ${hosts.map((h) => h.id).join(", ")} (target 2-4, never back-to-back)`, hosts.length <= 4 && !hosts.some((h, i) => i > 0 && h.index === hosts[i - 1].index + 1));
}

if (!hosts.length && !failures.length) console.log(`[explainer] ${id}: no explainer cut-ins (older script shape, nothing to gate)`);
if (failures.length) {
  console.error(`\n[explainer] ${failures.length} failure(s)`);
  process.exit(1);
}
console.log(`[explainer] ${id}: ${hosts.length} cut-in(s) pass contract, placement, geometry and real-font text fit`);
