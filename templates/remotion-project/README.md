# reel-it-renderer

Pack-driven [Remotion](https://www.remotion.dev/) vertical video renderer (`1080x1920`, `30 fps`) for `reel-it`. Renders code-drawn animated characters, comic speech-bubble captions (or optional 1–3-word chunk captions), props, backgrounds, camera motion, transitions, and multi-layer audio into Instagram-ready MP4s.

Ships with the **Kitchen Science** example theme (`Mira` and `Nana Rose`, a kitchen background, and three SVG props: `onion`, `bread-loaf`, `salt-jar`) and an offline English sample script so you can render a complete MP4 with zero API keys.

## Licence Notice (Remotion)

- **Template code** in this directory is licensed under **MIT**.
- **Remotion dependencies** (`remotion`, `@remotion/*`) are governed by the **Remotion Company License**, **not** MIT: Remotion is free for individuals and companies with **3 or fewer people**, and requires a paid company licence for larger organisations. Review the full terms before commercial use at <https://www.remotion.dev/license>.

## Prerequisites

- **Node.js** `>= 22.13.0` (Node 24+ / 26+ recommended; CLI scripts use native TypeScript type stripping)
- **ffmpeg** and **ffprobe** on `PATH`
- Network access on first run to download Remotion's Chrome Headless Shell and Google Fonts (`Fredoka`, `Nunito`)

## Quick Start (Example Reel, No TTS Key Needed)

```bash
npm install
npm run render:example
```

This validates `fixtures/example/script.json`, runs Remotion + the `bt709` H.264/AAC export pass with a silent audio track, and writes `out/example.mp4`.

## Commands

| Command | Purpose |
|---|---|
| `npm run render:example` | Prepare and render the bundled Kitchen Science sample to `out/example.mp4` |
| `npm run lint` | Run `eslint src` and `tsc` typechecking |
| `npm run studio` | Open Remotion Studio for live preview |
| `npm run prepare-reel -- <id>` | Copy and validate `script.json` into `public/reels/<id>/` |
| `npm run check-bounds -- <id>` | Gate label cards, captions, and props against the `1080x1920` safe zone |
| `npm run check-overlap -- <id>` | Gate the note card, badge, burst and captions against every prop inset (`--legacy` measures the raw placement) |
| `npm run check-props -- <id>` | Verify every concrete object named in dialogue is visible in that scene |
| `npm run check-explainer -- <id>` | Gate explainer cut-ins (`visual.explainer`): copied wording, placement, card geometry, and real-font text fit |
| `npm run check-captions -- <id>` | Gate optional `"chunks"` captions (0.7 s floor, word count, line count) |
| `npm run check-continuity -- <id>` | Verify audio, shot, and word continuity across scene boundaries |
| `npm run fixture -- --id=<id> --silent` | Generate placeholder silent WAVs and `timing.json` v2 for offline QA |
| `npm run render -- <id>` | Render `out/<id>.mp4` with `bt709` tags and `-14 LUFS` loudness master |
| `npm run stills -- <id>` | Render one keyframe PNG per scene into `out/stills/` |
| `npm run qa-sheets` | Render character pose sheets (`Sheet-<roleId>`), `Faces`, and `Props` stills |

## Explainer cut-ins

A scene may carry a data-driven explainer (`visual.explainer` in `script.json`; shape and rules in `src/lib/explainer.ts`). It plays inside its own spoken line, portrait-native at 1080x1920: the scene shows the speaker pointing at the real object, an iris opens into a text card built around that object's own prop art (one graphic treatment per step: `split`, `counter`, `arrows`, `zoom`, `crosssection`), then the iris closes back onto the scene while the voice keeps playing and short effects sit underneath it. Every word on the card is copied from the host line, so `check-explainer` and `prepare-reel` can fail a bad block before any render spends time on it. Place cut-ins wherever a line explains a why or a procedure: target 2-4 per reel, never back-to-back, never over the first 3 seconds or the final ask.

## Directory Layout

```text
├── theme/
│   ├── theme.json          # Brand, palette, fonts, language metrics, caption style, characters
│   ├── inventory.json      # Valid background & prop IDs + sizing metadata
│   └── prop-lexicon.json   # Spoken object stems -> visual asset IDs
├── fixtures/
│   └── example/script.json # 4-scene Kitchen Science English sample script
├── scripts/                # prepare, check-bounds, check-overlap, check-props, check-captions, check-continuity, fixture, render, qa-sheets
├── sound-design.json       # Ducking, ambience, SFX, and loudness configuration
└── src/
    ├── Root.tsx            # Reel composition + QA stills
    ├── Reel.tsx            # TransitionSeries, persistent runs, watermark, audio mix
    ├── characters/rig.tsx  # Shared 2D IK/FK rig engine, blinking, lip-sync, breathing
    ├── lib/                # theme, fonts, schema, resolve, layout (pure scene placement), overlays, timeline, sound, util
    ├── scene/              # Scene, comic overlays, transitions, EndCard
    ├── sound/              # DialogueProvider + SoundLayer
    └── theme/              # Active pack's SVG characters, backgrounds, props, and registry.tsx
```

See [THEME.md](./THEME.md) to skin the renderer for a new pack, and [RENDER.md](./RENDER.md) for the full production render and QA workflow.
