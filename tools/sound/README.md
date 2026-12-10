# tools/sound — ambience + SFX library builder

Builds the licence-clean sound library the video stage mixes under the dialogue: ambience beds and
one-shot SFX. Every shipped file is either **original procedural synthesis** (numpy, in
`procedural.py`) or a **CC0 / public-domain recording** whose licence `fetch.py` re-checks at
download time. Nothing else can enter the library.

**No audio file is committed.** The library is generated (or fetched) locally into a gitignored
cache, and the build writes `.m4a` files plus `manifest.sfx.json` into a renderer's `public/audio`
directory.

## What it produces

Two variants per cue (so a reel does not repeat the same file twice in a row); the video stage
picks the variant by scene index, so a re-render of the same script sounds the same.

| layer | cues | files | format | level | length |
|---|---|---|---|---|---|
| ambience | 4 | 2 each = 8 | stereo AAC-LC 128 kb/s, 48 kHz | −23 LUFS integrated (±0.2 after AAC decode), peak limited to −1.5 dBTP | 24.000 s, seamless loop |
| sfx | 8 | 2 each = 16 | mono AAC-LC 160 kb/s (stereo 192 kb/s for `whoosh`, `chime`, `sparkle`) | sample peak −3 dBFS after AAC decode, trimmed to the event, 2–3 ms fade-in | 0.04–2.6 s |

Cues in the starter set:

- **ambience (procedural only):** `kitchen` `room` `outdoor` `night`
- **sfx (comic):** `pop` `boing` `whoosh` `thud` `tick` `chime` `sparkle` `ding`

That is the generic comic subset on purpose: a channel pack adds its own cues (birds, kitchen,
street noise) through the same machinery — see "Adding or changing a cue".

A manifest row carries `cue`, `kind`, `variant`, `file`, `durationSec`, `loop`, `lufs` (ambience)
or `peakDb` (sfx), `source`, `licence`, `clapScore`, `sha256` (of the `.m4a`), `created`,
`candidate` (which candidate was picked) and `components` (one entry per raw source: title, Commons
page or Kenney pack URL, licence, author).

## Layout

```
sources.yaml        allow-list of third-party raw material: 1 Wikimedia Commons title + 2 Kenney packs (20 files)
fetch.py            downloads it into .cache/raw/, re-checks licences, writes .cache/raw/sources.lock.json
cues.py             cue vocabulary, CLAP prompts, mastering targets (24 s, 2.5 s crossfade, -23 LUFS, -3 dBFS, keep 2)
procedural.py       numpy synthesis: 8 comic one-shots + ambience layers (wind, rustle, crickets, fire, room tone, distant bell, vessel clang)
make_candidates.py  builds candidates per cue into .cache/candidates/<cue>/ + candidates.json
clap.py             LAION CLAP wrapper (pinned model + revision), text-audio cosine and label probabilities
rank.py             scores every candidate, applies sanity gates, writes .cache/candidates/ranking.json
build.py            picks 2 per cue, masters, encodes, writes the manifest and .cache/candidates/build_report.json
viz.py              matplotlib spectrogram / contact-sheet helpers (not called by any script yet)
soundlib.py         paths and DSP helpers: ffmpeg decode, m4a encode, LUFS/peak, fades, trims, loop crossfade, seam metrics
test_sound.py       offline tests: generators, seamless loops, licence labels, a full mini build
pyproject.toml      uv project, Python 3.12 (no platform pin; CPU only)
```

`.cache/`, `.venv/` and `__pycache__/` are gitignored. `.cache` holds `raw/` (originals),
`decoded/` (48 kHz float WAVs), `candidates/` (candidate WAVs, `candidates.json`, `ranking.json`,
`build_report.json`).

## Pipeline

```
sources.yaml ──fetch.py──> .cache/raw + sources.lock.json
                              │
cues.py ──make_candidates.py──┴──> .cache/candidates/<cue>/*.wav + candidates.json
                                        │
                    clap.py ──rank.py───┴──> .cache/candidates/ranking.json
                                                  │
                                   build.py ──────┴──> <audio dir>/ + manifest.sfx.json
```

The stages hand over through the cache, so any of them can be re-run alone. To rebuild from
nothing: delete `.cache/candidates/` and run all four in order.

Candidate sources, in the order `make_candidates.py` tries them:

1. Stable Audio Open output, if `.cache/sao/<cue>/*.wav` exists. No generator ships here, so this
   branch only consumes files produced outside the repo (under that model's own licence).
2. Procedural synthesis (`procedural.py`): seeds 1–5 per cue.
3. CC0 / public-domain recordings: Kenney interface/impact files for `pop`, `tick`, `thud`,
   `chime`, `ding`; a public-domain bell for `ding`.

Ambience is a composite of procedural layers (fire, a wind bed, leaf grains, chirping insects, room
tone, sparse vessel clangs), then a 2.5 s equal-power crossfade that turns 26.5 s of material into a 24 s loop whose wrap
is continuous. A pack can add a bed built from its own recordings with `bed()` in
`make_candidates.py` (random 6–14 s splices, 0.6 s crossfades).

## Commands

Needs `uv` and `ffmpeg` on `PATH`.

```bash
cd tools/sound
uv sync                      # numpy scipy soundfile pyloudnorm pyyaml matplotlib
uv sync --group clap         # torch + transformers + librosa for rank.py (~1 GB download, ~2 GB RAM)

uv run fetch.py              # network: Commons API (1 file) + 2 Kenney zips
uv run make_candidates.py    # all cues; or name cues: make_candidates.py pop tick
HF_HUB_OFFLINE=1 uv run --group clap rank.py   # or: rank.py pop tick
uv run build.py              # masters and encodes every cue
uv run build.py --out ../my-project/public/audio   # write into another renderer
uv run python test_sound.py  # offline tests (no network, no CLAP model)
```

- The audio dir defaults to `templates/remotion-project/public/audio`. `--out DIR` or
  `REEL_IT_AUDIO_DIR` points the build at a project's own renderer instead.
- `fetch.py` is idempotent: an existing raw file is kept and only its lock row is refreshed.
  Downloads are paced (1.5 s between Commons files) and 429s are retried with backoff.
- The CLAP group is optional (`default-groups = []`) and only `rank.py` needs it.
- `rank.py` needs the CLAP model. The first run downloads it; after that `HF_HUB_OFFLINE=1` keeps it
  off the network.
- `build.py` only ships candidates that have a passing row in `ranking.json`. A candidate that was
  never ranked is ignored, so `rank.py` is not optional.
- `build.py` deletes stale `.m4a` files in `<audio dir>/{ambience,sfx}/` and rewrites the manifest
  from scratch. It touches nothing else in those directories.

## Adding or changing a cue

1. Add prompts and a max length to `cues.py` (`AMBIENCE`, or `SFX` as `cue: (prompts, max_sec)`).
   Keep the name identical to the name scripts use.
2. Give it a source:
   - procedural: add a generator to `procedural.py` and register it in `ONE_SHOTS`;
   - recording: add a key under `commons:` in `sources.yaml` (see the licence rules below);
   - ambience: add a branch to `amb()` in `make_candidates.py`. Without one the cue raises `KeyError`.
3. `uv run make_candidates.py <cue>`, then `rank.py <cue>`, then `build.py`.
4. Map the cue in the pack's sound design (which background or prop triggers it), and list it in the
   pack's cue vocabulary. Only then may a script use it: the video stage warns and skips a cue that
   is not in a manifest.

Changing a seed or editing `procedural.py` changes the output hash, so the manifest should be
rebuilt and re-reviewed.

## Licence policy

The library ships only **CC0 / public-domain library recordings** and **original procedural
synthesis**. Nothing else may enter `sources.yaml`; nothing else reaches the output directory. In
particular: no CC BY-NC, no CC BY-SA, no paid stock, no BBC Sound Effects, no generative-audio
vendor output, no film or song audio.

Enforced in code, not by convention:

- `fetch.py` asks the Commons API for `extmetadata.LicenseShortName` and **aborts the whole run**
  unless it matches `^(CC0|Public domain|PD)`. Every Kenney zip's `License.txt` must contain "CC0".
- `make_candidates.py` records, per candidate, one component per raw source: title, page URL,
  licence, author. `build.py` copies those into the manifest row, so a shipped file is traceable to
  its source page.
- `build.py` maps each component licence to a manifest label (`CC0-1.0`, `Public domain`,
  `MIT (reel-it procedural synthesis)`), and `test_sound.py` fails if a candidate licence has no
  label.
- The manifest row's `sha256` is the hash of the shipped `.m4a`. Raw-file hashes and the Kenney zip
  hash stay in the gitignored `.cache/raw/sources.lock.json`; the git record is the page URL,
  author, licence and output hash.

### Vetting a new recording

1. Find the file on Wikimedia Commons and read the licence on the **file page**, not in a category
   or a mirror. A file whose licence is not CC0 or public domain is out, however good it sounds.
2. Add a key and the exact `File:` title under `commons:` in `sources.yaml`. Add a comment if it was
   refused, so the next agent does not try again.
3. Run `fetch.py`. It re-checks the licence at download time and prints `ok <licence> <key> <title>`.
4. Listen for contamination before trusting the gates: `rank.py` catches speech, music, traffic and
   dogs with CLAP, but a passing file can still have a usable 8 s inside a cluttered 3 min. Use a
   `skip` window or `windows()` in `make_candidates.py`.
5. `make_candidates.py <cue>`, `rank.py <cue>`, `build.py`, then check the new manifest row.

Known-bad material is recorded in the header of `sources.yaml`: Freesound non-CC0, BBC SFX,
free-tier generative-SFX output, AudioGen/MusicGen output, xeno-canto mirrors on Commons
(CC BY-SA), and Commons files that are word pronunciations rather than sounds.

## Review material

- `.cache/candidates/ranking.json` — per candidate: CLAP score, contamination probabilities,
  pass/fail and the reasons. `rank.py` also prints one line per candidate.
- `.cache/candidates/build_report.json` — per shipped variant: duration, LUFS or peak, and for
  ambience the loop seam and step. `build.py` prints the same line while building.
- `renders/sound-review/` — `viz.py` can write spectrogram PNGs and contact sheets there, but no
  script does yet. `renders/` is gitignored, so review material never enters the repo.

Nobody has auditioned the starter library by ear. It is accepted on automated gates (CLAP,
loudness, contamination); the ambience loop seam and step are measured, not a hard gate. When a cue
sounds wrong, name it (`whoosh`, `room`) and change the prompts and source in `cues.py` /
`sources.yaml` / `procedural.py`, then rebuild.

## Telemetry and offline behaviour

- Only `fetch.py` uses the network (Commons API, Commons files, kenney.nl).
- `clap.py` sets `HF_HUB_DISABLE_TELEMETRY=1` and `TRANSFORMERS_NO_ADVISORY_WARNINGS=1` before
  importing `transformers`, and pins `laion/larger_clap_general` to one revision (Apache-2.0).
- `rank.py` is documented to run with `HF_HUB_OFFLINE=1` once the weights are cached under
  `~/.cache/huggingface`.
- Audio never leaves the machine and no vendor sees the library.

## How the video stage uses it

The renderer merges `public/audio/manifest.sfx.json` (and `manifest.music.json`) at render time and
checks every file. A missing manifest, cue or file is skipped with a warning; if no manifest is
found at all the reel renders with dialogue only. Nothing in the video stage needs a code change to
pick up a new cue — add the row, then map it in the pack's sound design.

Two level details worth knowing:

- Rows that carry `lufs` are trimmed to `library_reference_lufs` (−16) before the level from the
  sound design is applied. Ambience rows are mastered at −23 LUFS, so the trim adds about +7.1 dB
  before the −30 dB ambience level. "−30 dB" in a sound design is a gain, not a LUFS target.
- SFX rows carry `peakDb`, not `lufs`, so they are not trimmed; their level is the per-cue gain only.

## Current limits

- No by-ear audition yet; the automated gates stand in for it.
- The Stable Audio Open branch in `make_candidates.py` has no generator script and is unused.
- Loop seam and loop step are measured and printed, not gated: `build.py` has no threshold on them
  (`test_sound.py` only fails a clearly clicky wrap).
- The sfx peak loop in `build.py` stops after 4 iterations; a file can settle slightly outside the
  ±0.5 dB window around −3 dBFS (a low thud is the usual case).
- `components` in the manifest carry no `sha256`; `build.py` strips it. Upstream hashes live in the
  gitignored `sources.lock.json`.
- `viz.py` is unused, so no spectrograms are produced by the pipeline.
