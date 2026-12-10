# RENDER — Preparing, Gating, and Rendering Reels

Step-by-step commands to validate, gate, and render a reel from `script.json` (with or without TTS audio).

## 1. Prepare and Validate

Place your script at `content/reels/<id>/script.json` (or pass `--script=/path/to/script.json`), then run:

```bash
npm run prepare-reel -- <id>
```

For the bundled example reel:

```bash
npm run prepare-reel -- example
```

`prepare-reel` copies `script.json` into `public/reels/<id>/script.json` and validates:
- All speakers against `theme/theme.json` (`characters` + `"none"`).
- All backgrounds, layouts, poses, props (max 3 unique per scene), and cameras against `theme/inventory.json` and `theme/theme.json`.
- Inline non-verbal tags (`[laughs]`, `[chuckles]`, `[sighs]`, `[gasps]`, `[whispers]`, `[clears throat]`, `[hmm]`), forbidden in captions.
- In `serial-narrated` format: mid-sentence cuts must keep the exact same shot and have zero designed pause.

## 2. Placeholder Timing (Optional, No TTS Key Needed)

If you have not run a voice/TTS stage yet and want a `timing.json` v2 + silent WAVs (or synthetic tone WAVs) for offline timing and continuity checks:

```bash
# Silent placeholder WAVs + v2 timing.json estimated from theme language.charsPerSec
npm run fixture -- --id=example --silent

# Or synthetic speech-envelope tone WAVs to preview lip-sync and audio ducking
npm run fixture -- --id=example
```

## 3. Run Mechanical Gates

Run these checks before rendering:

```bash
npm run lint
npm run check-bounds -- example
npm run check-props -- example
npm run check-captions -- example
```

- **`check-bounds`**: Measures label cards and captions on the resolved timeline (`src/lib/overlays.ts`) and exits non-zero if anything leaves the safe zone (`x 60..940`, `y 250..1500`) or exceeds line/chunk limits.
- **`check-props`**: Scans spoken text against `theme/prop-lexicon.json` and exits non-zero (`MISSING-IN-SCENE`) if a named object has art in `theme/inventory.json` but is missing from that scene.
- **`check-captions`**: Gates optional 1–3-word `"chunks"` mode (`0.7 s` readability floor, word cap, line cap). Reels using the default `"bubble"` style report and pass immediately.

## 4. Render Video and Stills

```bash
# Render the bundled example without external audio manifests -> out/example.mp4
npm run render:example

# Or render any prepared reel -> out/<id>.mp4
npm run render -- <id>

# Render one keyframe PNG per scene -> out/stills/<id>-<scene>.png
npm run stills -- <id>

# Render character pose sheets and prop inventory sheet -> out/stills/
npm run qa-sheets

# Render a 1080x1920 reel cover still -> out/cover.png
npm run render:cover:example
npm run render:cover -- <id> [--brief=<path>] [--frame-bg=<path>] [--out=<path>] [--debug]

# Validate cover grid-safe crops (1:1 & 4:5), min glyph height, WCAG >= 4.5 contrast, face overlap, PNG size
npm run check-cover -- <id> [--brief=<path>] [--image=out/cover.png]
```

`render` runs `remotion render` followed by an `ffmpeg` export pass:
- Video: H.264 High Profile, `1080x1920`, `30 fps`, `yuv420p`, limited (`tv`) range, `bt709` colour tags, `+faststart`.
- Audio: AAC `48 kHz` stereo, two-pass `loudnorm` to `-14 LUFS` / `-1.0 dBTP` (or silent stereo track when no audio is present).
- Post-render verification: checks `ffprobe` stream tags, audio/video stream duration alignment (`<= 1/30 s`), and `ebur128` loudness.

Options:
- `--sound-dir=<dir>` (relative to `public/`, default `"audio"`, pass `__none__` for visuals/dialogue only)
- `--out=<path>` (relative to project root, default `out/<id>.mp4`)
- `--frames=<start-end>` (render a partial frame range for quick checks)

## 5. Post-Render Continuity Gate

Run `check-continuity` after generating `timing.json` (via TTS or `npm run fixture -- --id=<id> --silent`) and rendering the MP4:

```bash
npm run check-continuity -- example
```

Or run against a rendered MP4 that has no `timing.json` using estimated timings:

```bash
npm run check-continuity -- example --placeholder
```

## 6. Extract Frames for Visual Inspection

```bash
mkdir -p out/frames
ffmpeg -y -i out/example.mp4 -vf "select='eq(n,45)+eq(n,410)'" -fps_mode vfr out/frames/frame-%02d.png
```
