# Rubric: Cover Designer Scoring & Independent Review

Score each of the 3 candidate cover variants on **1–10** across all 4 axes (`3` = weak, `6` = acceptable, `9` = strong). The independent cover reviewer (`reviewer_model !== generator_model`) verifies the rendered winner against the same rubric plus thumbnail and crop inspection.

## 1. Variant scoring axes (1–10)

| Axis | 3 (Weak) | 6 (Acceptable) | 9 (Strong) |
|---|---|---|---|
| **Clarity in 1 s (`clarity_1s`)** | > 6 words, tiny glyphs, busy background, or illegible when scaled to ~110 px grid thumbnail. | Readable in ~1.5 s; 5–6 words with adequate backing contrast. | Instant 1 s read at thumbnail size; 2–5 punchy words, crisp silhouette, high-contrast backing. |
| **Curiosity (`curiosity`)** | Flat topic label ("Onion Facts") or spoils the whole answer on the cover. | Raises a mild question, though wording feels slightly generic. | Sharp open loop tied directly to the reel's learn-new mechanism ("Why Do Onions Make You Cry?"). |
| **Honesty (`honesty`)** | Clickbait, exaggerated number, or promise the reel never pays off. | Slightly dramatic framing, still backed by the script. | 100% truthful to the reel's cleared `S2` facts and visible payoff. |
| **Brand fit (`brand_fit`)** | Off-palette colours, jarring font, out-of-character pose, or generic stock look. | Uses pack colours/characters, minor pose or prop mismatch. | Unmistakably the pack's comic world: expressive character reaction, hero prop, consistent lettering. |

### Selection thresholds

- Reject any variant with `honesty < 8`, `clarity_1s < 7`, or `> 6` words.
- Pick the highest total score (`clarity_1s + curiosity + honesty + brand_fit`, max 40; minimum recommended **30/40**).
- If two variants tie, prefer fewer words and higher `clarity_1s`.

## 2. Independent review gate (`reviews/cover-review.json`)

The reviewer runs on a **different vision-capable model** from the generator (`config/agents.yaml`) and inspects:

1. **Full `1080×1920` cover PNG** plus **1:1 (`1080×1080`)** and **4:5 (`1080×1350`)** centre crops (viewed at ~150 px thumbnail scale and full resolution).
2. **`check-cover` gate output** (`reviews/cover-gate.json`):
   - Hook text inside `1:1` and `4:5` safe zones
   - Minimum glyph height met (`>= minGlyphPx`, default `72 px`)
   - Text vs backing WCAG contrast ratio `>= 4.5`
   - Zero overlap of hook text or eyebrow with character faces
   - Valid `1080×1920` PNG within size limits
3. **Editorial payoff check** against `script.json` / `script.md`: the reel actually answers the curiosity gap posed on the cover.

### Verdict rules

- **`PASS`:** all mechanical checks pass, 1:1 & 4:5 crops frame both hook text and character face(s) cleanly, thumbnail read is clear in 1 second, and the hook is honest.
- **`REVISE`:** any mechanical failure, awkward crop, low-contrast text, weak/clickbait hook, or flat pose — include concrete `defects[]` and exact `line_fixes[]` for `cover-brief.json`.
