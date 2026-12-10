# Theme & Pack Schema (`THEME.md`)

Everything visual, typographic, linguistic, and character-specific in `reel-it-renderer` is driven by five files so a channel pack can reskin the renderer without editing core scene, timeline, or overlay code:

1. `theme/theme.json` — brand identity, palette, fonts, language metrics, caption style, character definitions, and end-card options.
2. `theme/cover.json` — reel cover defaults (typography, high-contrast card colours, 1:1 & 4:5 grid crop margins, character pose defaults).
3. `theme/inventory.json` — registered background IDs (`accent`, `dark`) and prop IDs (`w`, `h`, `ground`, `wideInsetScale`).
4. `theme/prop-lexicon.json` — spoken word stems mapped to background/prop IDs for `npm run check-props`.
5. `src/theme/registry.tsx` — maps each character, background, and prop ID to its React/SVG component.

---

## 1. `theme/theme.json`

### Top-level fields

| Field | Type | Description |
|---|---|---|
| `version` | `number` | Schema version (`1`). |
| `id` | `string` | Pack/theme slug (e.g. `"kitchen-science"`). |
| `brand` | `object` | Wordmark, watermark, tagline, default CTA, and badge templates. |
| `video` | `object` | Canvas dimensions, FPS, stroke width, and safe zone rectangle. |
| `fonts` | `object` | Font specs for `caption`, `display`, and `burst`. |
| `palette` | `Record<string, string>` | Named hex colours (`ink`, `paper`, `primary`, `secondary`, `accent`, etc.). |
| `language` | `object` | Speech rate estimate, character width multipliers, and dangling-word costs. |
| `caption` | `object` | Caption style (`"bubble"` default or `"chunks"`), sizes, band, and accent bar. |
| `characters` | `Record<string, CharacterDef>` | Character map keyed by role ID (e.g. `"mira"`, `"nana-rose"`). |
| `endCard` | `object` | End-card background ID, pose name, and emblem (`"atom" \| "sparkle" \| "none"`). |

### `brand`

```json
{
  "name": "Kitchen Science",
  "watermark": "Kitchen Science",
  "tagline": "Everyday science hiding in your kitchen",
  "ctaDefault": "Follow for more everyday kitchen science!",
  "seriesTag": "Mira & Nana Rose",
  "seriesPartTemplate": "Part {part}/{of}"
}
```

- `watermark`: Drawn at top-left of every frame; set to `""` to omit.
- `seriesTag`: Top pill shown on scene 1 of `comic` reels; set to `""` to omit.
- `seriesPartTemplate`: Format string for `serial-narrated` badges (`{part}` and `{of}` are replaced).

### `video`

```json
{
  "fps": 30,
  "width": 1080,
  "height": 1920,
  "stroke": 7,
  "safe": { "top": 250, "bottom": 1500, "left": 60, "right": 940 }
}
```

### `fonts`

Each slot (`caption`, `display`, `burst`) takes:

```json
{
  "family": "Nunito",
  "weights": ["700", "800"],
  "subsets": ["latin"]
}
```

- **Built-in `@remotion/google-fonts` packages** (`src/lib/fonts.ts`): `Fredoka`, `Nunito`, `Inter`, `Poppins`, `Plus Jakarta Sans`.
- **Custom or non-Latin fonts:** Specify any Google Font family name and optional CSS `url` (e.g. `"https://fonts.googleapis.com/css2?family=..."` for Arabic, Devanagari, CJK, South Asian scripts, etc.), or add an `@remotion/google-fonts/<Family>` entry to `BUNDLED_FONTS` in `src/lib/fonts.ts`.

### `language`

```json
{
  "code": "en",
  "charsPerSec": 15,
  "widthFactor": 0.95,
  "labelWidthFactor": 1.05,
  "danglingWords": { "a": 60, "the": 60, "to": 80, "of": 80 }
}
```

- `charsPerSec`: Used by `estimateSpeechSec` when no WAV or `timing.json` duration exists.
- `widthFactor` / `labelWidthFactor`: Multipliers applied to `visualLength(text) * fontSize` when wrapping captions and label cards; tune upward (e.g. `1.45`–`1.85`) for wide non-Latin scripts.
- `danglingWords`: Word-to-penalty map used by the `"chunks"` caption planner so chunks avoid ending on articles, prepositions, or postpositions.

### `caption`

| Key | Default | Meaning |
|---|---|---|
| `style` | `"bubble"` | Caption style for `serial-narrated` reels (`"bubble"` or `"chunks"`). |
| `comicStyle` | `"bubble"` | Caption style for `comic` reels (`"bubble"` or `"chunks"`). |
| `maxWords` | `3` | Target words per chunk when `style = "chunks"`. |
| `mergeSlack` | `1` | Extra word allowed when merging a short chunk to meet `minOnScreenSec`. |
| `minOnScreenSec` | `0.7` | Readability floor per chunk in `"chunks"` mode. |
| `fontMinPx` / `fontMaxPx` | `56` / `72` | Glyph size range in `"chunks"` mode. |
| `maxLines` | `2` | Maximum wrapped lines per chunk. |
| `band` | `{ "top": 0.62, "bottom": 0.8 }` | Vertical frame share for `"chunks"` captions. |
| `speakerBias` / `speakerBiasMaxPx` | `0.35` / `140` | Horizontal pull toward speaker mouth in `"chunks"` mode. |
| `strokeEm` | `0.12` | Text stroke width relative to font size in `"chunks"` mode. |
| `accent` | `{ "<roleId>": "#hex" \| null }` | Optional per-role override for the underline bar in `"chunks"` mode (falls back to `character.accentColor`). |

### `characters`

Keyed by arbitrary pack role IDs (e.g. `"mira"`, `"nana-rose"`):

```json
{
  "mira": {
    "name": "Mira",
    "sub": "(Curious Kid)",
    "slot": "left",
    "accentColor": "#4a90a4",
    "mouthOffsetY": 705,
    "scale": 1.0,
    "head": {
      "top": 890,
      "chin": 630,
      "halfW": 150,
      "shoulder": 620,
      "shoulderHalf": 125
    },
    "poses": ["idle", "talk", "point", "laugh", "think", "surprised", "proud"]
  }
}
```

- `slot`: `"left"` or `"right"` determines duo placement, camera look direction, and solo framing side.
- `mouthOffsetY`: Distance in SVG units from character feet (`y = 0`) to mouth centre at `scale = 1`; used to anchor speech bubble tails and camera focus.
- `head`: Bounding measurements above feet (`y = 0`) used to avoid placing name tags over faces or shoulders.
- `poses`: Valid pose names accepted by `prepare-reel` and rendered by the character component.

---

## 2. `theme/inventory.json`

Declares valid `background` and `prop` IDs plus layout sizing metadata:

```json
{
  "version": 1,
  "backgrounds": {
    "kitchen": { "accent": "#f4b942", "dark": false }
  },
  "props": {
    "onion": { "w": 240, "h": 210, "ground": false },
    "bread-loaf": { "w": 300, "h": 200, "ground": false },
    "salt-jar": { "w": 200, "h": 250, "ground": false }
  }
}
```

- `backgrounds.<id>.accent`: Highlight colour behind callout discs and label bullets.
- `props.<id>.w` / `h`: Natural SVG bounding box width/height; `PropView` scales proportionally into callout discs or ground slots.
- `props.<id>.ground`: When `true`, solo layouts place the prop on the ground instead of inside a floating callout disc.
- `props.<id>.wideInsetScale`: Optional `true` for extra-wide props that need slightly larger callout framing.

---

## 3. `theme/prop-lexicon.json`

Used by `npm run check-props -- <reel-id>` to verify that every concrete object mentioned in a scene's spoken text is shown visually:

```json
{
  "version": 1,
  "matchMode": "word",
  "objects": [
    {
      "id": "onion",
      "label": "Onion",
      "stems": ["onion", "onions"],
      "kind": "prop",
      "ids": ["onion"]
    }
  ]
}
```

- `matchMode`: `"word"` (whole-word regex for Latin/ASCII stems) or `"substring"` (case-insensitive substring match for agglutinative or non-spaced scripts).
- `ids`: Array of valid prop or background IDs from `theme/inventory.json` that satisfy the mention.
- `no_asset_yet`: Optional `true` to report missing art without failing the gate.

---

## 4. `src/theme/registry.tsx`

Exports the React component maps matching the IDs in `theme/theme.json` and `theme/inventory.json`:

- `CHARACTER_COMPONENTS: Record<string, React.ComponentType<CharacterRigProps>>`
- `BACKGROUND_COMPONENTS: Record<string, React.ComponentType<BgProps>>`
- `PropView: React.FC<{ id: string; frame: number; fitW: number; fitH: number }>`

To adapt this template to your own channel pack, replace `theme/*.json` and update `src/theme/` with your character rigs, backgrounds, and props.
