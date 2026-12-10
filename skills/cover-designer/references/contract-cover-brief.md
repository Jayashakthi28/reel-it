# Contract: `cover-brief.json` and `theme/cover.json`

**Producer:** `skills/cover-designer` · **Consumers:** `templates/remotion-project/src/Cover.tsx`, `scripts/render-cover.mts`, `scripts/check-cover.mts`
**Paths:** `content/<pack>/reels/<reel-id>/cover-brief.json`, `packs/<channel>/theme/cover.json`

## 1. `cover-brief.json` schema

```json
{
  "version": 1,
  "reelId": "example",
  "hookText": "Why Do Onions Make You Cry?",
  "eyebrow": null,
  "layout": "top-hook",
  "characters": [
    { "id": "mira", "pose": "surprised" },
    { "id": "nana-rose", "pose": "point" }
  ],
  "prop": "onion",
  "burst": null,
  "background": {
    "mode": "theme",
    "id": "kitchen",
    "frameSrc": null,
    "frameTimeSec": null,
    "scrimOpacity": 0.28
  },
  "paletteOverride": {
    "backing": "#1f2421",
    "text": "#faf6ee",
    "accent": "#f4b942"
  },
  "selectedVariantId": "v1",
  "variants": [
    {
      "id": "v1",
      "hookText": "Why Do Onions Make You Cry?",
      "layout": "top-hook",
      "angle": "Curiosity question tied directly to the sulfur-gas mechanism",
      "scores": { "clarity_1s": 9, "curiosity": 9, "honesty": 10, "brand_fit": 9, "total": 37 }
    },
    {
      "id": "v2",
      "hookText": "Stop Onion Tears With Cold",
      "layout": "hero-right",
      "angle": "Actionable takeaway preview (chilling slows the reaction; the reel does not promise tears stop completely)",
      "scores": { "clarity_1s": 8, "curiosity": 7, "honesty": 8, "brand_fit": 9, "total": 32 }
    },
    {
      "id": "v3",
      "hookText": "Does Bread Stop Onion Tears?",
      "layout": "bottom-hook",
      "angle": "Myth-bust teaser with bread + onion props (the reel tests and rejects the bread idea)",
      "scores": { "clarity_1s": 8, "curiosity": 8, "honesty": 9, "brand_fit": 8, "total": 33 }
    }
  ],
  "learnNewAnchor": "Chilling an onion slows the enzyme reaction that releases tear-inducing sulfur gas."
}
```

### Field rules

| Field | Type | Rule |
|---|---|---|
| `version` | integer | `1` |
| `reelId` | string | Matches the reel folder id and `script.json#id` |
| `hookText` | string | **1–6 words**, plain words in the pack's language, tied to the reel's learn-new fact |
| `eyebrow` | string \| null | Optional short tag pill (`<= 3` words); `null` omits it |
| `layout` | enum | `"top-hook"` · `"bottom-hook"` · `"hero-left"` · `"hero-right"` |
| `characters` | array | `[{ id, pose?, scale? }]` from `theme/theme.json#characters` (empty `[]` allowed when `background.mode === "reel-frame"` shows the characters already) |
| `prop` | string \| null | Prop id from `theme/inventory.json#props`, or `null` to omit |
| `burst` | string \| null | Optional short comic burst placed in the `4:5` band outside the `1:1` face/text zone |
| `background.mode` | enum | `"theme"` (pack SVG background) or `"reel-frame"` (extracted frame from the rendered MP4) |
| `background.frameSrc` | string \| null | Local path or `public/`-relative path to extracted reel frame PNG/JPG when `mode === "reel-frame"` |
| `background.frameTimeSec` | number \| null | Timestamp in seconds where the frame was extracted (for traceability) |
| `background.scrimOpacity` | number | `0..0.85` darkening scrim over reel-frame backgrounds so foreground elements pop |
| `faceBoxes` | array | Optional `[{ x0, y0, x1, y1 }]` when `mode === "reel-frame"` and `characters: []`, so `check-cover` still verifies zero text/face overlap |
| `variants` | array | **3 scored variants** (`clarity_1s`, `curiosity`, `honesty`, `brand_fit`, `total`) |

## 2. `packs/<channel>/theme/cover.json` defaults

Every pack supplies `theme/cover.json` so covers inherit the pack's typography, colours, and safe-zone defaults without editing core code:

- `canvas`: `width` (`1080`), `height` (`1920`), `grid4x5` (`y: 285, height: 1350`), `grid1x1` (`y: 420, height: 1080`), `safeMarginX` (`64`), `safeMarginY` (`36`).
- `fonts.hook`: `family`, `weight`, `minPx` (`>= 72`), `maxPx`, `lineHeight`.
- `colors`: `background`, `backing`, `text`, `accent`, `eyebrowBg`, `eyebrowText`, `border`, `burst` — `text` on `backing` and `eyebrowText` on `eyebrowBg` must have WCAG contrast ratio `>= 4.5`.
- `layout`: `defaultMode`, `maxHookWords` (`6`), `minContrastRatio` (`4.5`), `minGlyphPx` (`72`), `maxFileBytes`, `showWatermark`, `showPropDisc`, `preferredPoses`.
- `defaults.characters`: per-character default cover `pose` and `scale`.
