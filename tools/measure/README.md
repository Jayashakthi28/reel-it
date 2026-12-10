# Render pacing measurer (`tools/measure/pacing.py`)

A small CLI that measures a rendered reel against four pacing thresholds and
reports `PASS` / `FLAG` per check. It is a **measurer, not a gate**: a
successfully measured video exits `0` even when checks `FLAG`. Non-zero exit
(`2`) is reserved for input errors (missing video/script, invalid script JSON,
invalid language config, unwritable `--json` path).

Python 3 + `ffmpeg`/`ffprobe` only. No third-party packages, no network, no
project install step.

## Usage

```sh
python3 tools/measure/pacing.py <video.mp4> \
    [--script content/<reel>/script.json] \
    [--pack packs/example] \
    [--language path/to/language.yaml] \
    [--json out.json]
```

Example (a rendered reel plus its script, against the example pack's language):

```sh
python3 tools/measure/pacing.py renders/my-reel.mp4 \
    --script content/my-reel/script.json \
    --pack packs/example \
    --json renders/my-reel.pacing.json
```

Human-readable summary always goes to stdout; `--json OUT` additionally writes the
full machine-readable report (parent directories are created).

### Flags

| Flag | Default | Meaning |
|---|---|---|
| `video` (positional) | — | Rendered video to measure. |
| `--script PATH` | none | `content/<reel>/script.json`. Enables planned-timing estimates, distinct-setup counts, pause listed/designed flags, and caption-chunk stats. Without it the setup/caption checks are `UNKNOWN` and every pause counts as unlisted. |
| `--pack DIR` | none | Read `<DIR>/language.yaml` as the language config. A missing file is an error. |
| `--language PATH` | none | Language config directly (`.yaml` or `.json`); wins over `--pack`. |
| `--json OUT.json` | none | Also write the full JSON report to `OUT.json`. |
| `--scene-threshold N` | `0.3` | ffmpeg `select='gt(scene,N)'` scene-cut threshold. |
| `--audio-threshold-db N` | `-30` | `silencedetect` noise floor in dBFS. |

## Language config

Two numbers depend on the language, so they are configuration, not code. With
neither `--language` nor `--pack`, the neutral defaults apply: `chars_per_sec:
15` and no dangling words — right for English, a sane start for anything else.

`language.example.yaml` in this directory is a complete example:

```yaml
language_code: en
language_name: English
chars_per_sec: 15          # characters per second of spoken text, for the speech estimate
dangling_words: [of, to, and, the]   # a caption chunk may not END on one of these
```

A pack normally carries its own `language.yaml`, so `--pack packs/<name>` is the
one flag you need. That file is shared with the script and review stages, so it
holds a lot more than pacing: this tool reads the four keys above by name
(`language`/`name` are accepted for `language_code`/`language_name`) and ignores
everything else, including nested blocks. An out-of-range or non-numeric value for
a key it does read exits `2`, so silently wrong numbers never ship. The reader is a
~60-line subset of YAML so the tool keeps zero dependencies.

## What is measured, and how

| Metric | Method |
|---|---|
| `speech_fill_pct` | ffmpeg `silencedetect=noise=-30dB:d=0.1` on the audio mix. Share of runtime **not** in a silence interval above −30 dBFS. A music bed above −30 dBFS therefore counts as filled (the question is "are there residual holes?"). This is audio activity on the mix, not ASR speech segments. |
| `pauses` | Silence intervals from the same pass with duration `> 0.6 s`: `{start, start_s, end, end_s, duration_s, listed_in_script, designed_in_script}`. With `--script`, a pause is `listed_in_script=true` when it overlaps (0.75 s tolerance for estimation drift) a planned pause at least almost as long (`planned >= measured − 0.35 s`); `false` otherwise, `null` without a script. |
| `shot_lengths`, `avg_shot_length_s` | ffmpeg scene-cut detection `select='gt(scene,0.3)',showinfo`; lengths are gaps between cuts including 0 and the file end. `max_visual_gap_s` is the largest such gap. The 5 s check uses `effective_max_visual_gap_s` = the smaller of that ffmpeg max gap and (with `--script`) the planned-scene max gap, because the luma-based scene score misses gradual pans/crossfades: one animated reference reel measured **0 cuts** at threshold 0.3 (threshold 0.1 found ~23) while each planned scene still brings a new pose/prop/camera. Both source gaps are reported in the check detail (`ffmpeg_max_gap_s`, `planned_max_gap_s`). |
| Planned shots / script speech fill | With `--script`, estimated from the scene plan: speech ≈ stripped characters ÷ `chars_per_sec` (pace `brisk` ×0.85, `slow` ×1.2, min 1.6 s), pauses from `pause_class` (comma 250 ms, beat 600 ms, dramatic 1200 ms, scene 1800 ms) or explicit `pause_after_ms`. Scenes carrying explicit `start_sec`/`end_sec`/`duration_s`/`speech_sec` use those instead. |
| `distinct_setups_count`, `setups_per_60s` | Distinct `visual.background` ids in `script.json` scenes; `setups_per_60s = distinct × 60 / duration_s`. |
| `caption_chunk_stats` | With `--script`, caption grouping from the renderer's rules: 1–3 words per chunk, clause-end preferred, never ending on a dangling word from the language config, one-word orphan merged into the previous chunk. Times are distributed proportionally to chunk character length inside the (estimated or explicit) scene speech, then short chunks are merged to respect the 0.7 s floor. Reported: `chunk_count`, `total_words`, `words_per_chunk_min/max/mean`, `min_chunk_duration_s`, `mean_chunk_duration_s`, `chunks_below_0_7s`, and the per-chunk list. This is an estimate — the renderer uses spoken word onsets when a `timing.json` exists, which this tool does not read. |

Scripts have **no absolute timings**, so all script-derived times are estimates
that can drift from the render over a long reel. The ffmpeg-measured
audio/picture numbers do not depend on the script.

Scene text is read from `text` / `caption`; the older `text_ta` / `caption_ta`
field spellings are still accepted, so an older script file measures fine.

## Thresholds

See `docs/gates.md` for the full gate set. The four checks here:

| Check key | Rule | `PASS` when |
|---|---|---|
| `speech_fill_pct` | speech/audio activity ≥ 85 % of runtime | `speech_fill_pct >= 85` |
| `unlisted_pause_gt_1_2s` | no unlisted pause > 1.2 s | no pause `> 1.2 s` with `listed_in_script != true` (pauses 0.6–1.2 s are reported but never flag) |
| `visual_change_gap` | new visible element at least every 5 s | `effective_max_visual_gap_s <= 5` (ffmpeg-cut gap, or the smaller planned-scene gap when `--script` is given) |
| `distinct_setups_per_60s` | ≥ 4 distinct setups per 60 s | `setups_per_60s >= 4` |

Each check is `PASS`, `FLAG`, or `UNKNOWN` (cannot be measured: no audio stream,
no `--script`, no duration). Overall: `FLAG` if any check flags, else `UNKNOWN` if
any check is unknown, else `PASS`.

```json
"checks": {
  "speech_fill_pct":           {"status": "FLAG", "value": 73.1, "threshold": ">= 85%", "detail": "..."},
  "unlisted_pause_gt_1_2s":    {"status": "PASS", "value": 0.0,  "threshold": "no unlisted pause > 1.2 s", "detail": "..."},
  "visual_change_gap":         {"status": "FLAG", "value": 9.4,  "threshold": "new visible element at least every 5 s", "detail": "..."},
  "distinct_setups_per_60s":   {"status": "FLAG", "value": 1.21, "threshold": ">= 4 distinct setups per 60 s", "detail": "..."}
},
"overall": "FLAG"
```

## JSON output schema (top level)

```jsonc
{
  "video": "renders/my-reel.mp4",
  "duration_s": 99.3, "width": 1080, "height": 1920, "fps": 30.0,
  "has_video": true, "has_audio": true,
  "video_codec": "h264", "audio_codec": "aac",

  "speech_fill_pct": 73.1,                      // null when no audio stream
  "pauses": [                                    // [] when no audio measured (pauses_measured=false)
    {"start": 12.3, "start_s": 12.3, "end": 13.9, "end_s": 13.9, "duration_s": 1.6,
     "listed_in_script": false, "designed_in_script": false}
  ],
  "pauses_measured": true,
  "shot_lengths": [4.8, 5.1, /* ... */],         // ffmpeg scene cuts, seconds
  "avg_shot_length_s": 5.8,
  "max_visual_gap_s": 12.0,                        // ffmpeg-cut max gap
  "effective_max_visual_gap_s": 8.4,               // min(ffmpeg, script-planned) - used by the 5 s check
  "distinct_setups_count": 2,                    // null without --script
  "setups_per_60s": 1.21,                        // null without --script/duration
  "caption_chunk_stats": { /* see table above, or null without --script */ },

  "audio":     {"method": "...", "threshold_dbfs": -30, "has_audio": true,
                "silence_intervals_s": [...], "silence_total_s": 26.7, "speech_fill_pct": 73.1},
  "scene_cuts": {"method": "ffmpeg select='gt(scene,0.3)',showinfo",
                 "scene_threshold": 0.3, "cuts_s": [...], "cut_count": 16, "shot_count": 17},
  "script": {                                    // null without --script
    "path": "...", "scene_count": 20,
    "scenes": [{"id": "s1", "speaker": "speaker_a", "background": "kitchen-counter",
                "start_s": 0.0, "speech_end_s": 5.1, "speech_duration_s": 5.1,
                "pause_after_s": 0.6, "pause_class": "beat"}],
    "planned_pauses": [{"scene_id": "s1", "start_s": 5.1, "end_s": 5.7, "duration_s": 0.6, "pause_class": "beat"}],
    "distinct_setups": ["kitchen-counter", "window-ledge"],
    "background_counts": {"kitchen-counter": 2, "window-ledge": 18},
    "distinct_setups_count": 2, "setups_per_60s": 1.21,
    "estimated_speech_fill_pct": 91.2, "estimated_total_s": 98.4,
    "planned_shot_lengths": [...], "planned_avg_shot_length_s": 4.9, "planned_max_visual_gap_s": 8.2,
    "caption_chunk_stats": { "...": "..." }
  },
  "checks": { /* see table */ },
  "overall": "PASS | FLAG | UNKNOWN",
  "thresholds": {"speech_fill_pct_min": 85, "pause_report_min_s": 0.6,
                 "unlisted_pause_max_s": 1.2, "max_visual_gap_s": 5,
                 "distinct_setups_per_60s_min": 4, "audio_threshold_dbfs": -30, "scene_threshold": 0.3},
  "language": {"path": "packs/example/language.yaml", "language_code": "en", "language_name": "English",
               "chars_per_sec": 15.0, "dangling_words": ["and", "of", "the", "to"]},
  "notes": ["... edge-case explanations ..."]
}
```

## Edge cases

- **Video without an audio stream** — `speech_fill_pct` is `null`, `pauses` is
  `[]` with `pauses_measured=false`, speech/pause checks are `UNKNOWN`; cut and
  script metrics still run.
- **Very short video** — one shot of length = duration; per-60 s setup rate is
  scaled from the tiny runtime (a note says so).
- **No `--script`** — setup and caption sections are `null`/`UNKNOWN`; pauses
  carry `listed_in_script=null` but count as unlisted for the 1.2 s check.
- **`--script` pointing at a missing/invalid file** — clean error, exit `2`,
  nothing written.
- **Bad language config** — unknown keys, a non-list `dangling_words`, or a
  `chars_per_sec` outside 1–60 exit `2`; defaults are never silently applied.
- **FLAG verdicts never change the exit code** (still `0`).
- **Music bed above −30 dBFS masks speech pauses.** Pause detection runs on the
  mix, so a bed that fills a turn gap means no measured pause there (by design:
  the check is about holes in the mix). With a continuous bed the longest
  measured silence can be well under 0.6 s even though the script plans
  beat/dramatic pauses; those are still in `script.planned_pauses`.
- **Scene threshold 0.3 is conservative for animation.** Lower it with
  `--scene-threshold 0.1` for a more sensitive cut list on pans/crossfades
  (more, noisier cuts; clusters around one transition).

## Tests

`test_pacing.py` generates tiny synthetic videos with ffmpeg in a temp directory
(solid-colour segments + sine/silence audio) and covers audio/scene measurement,
`--script` integration (setups, listed vs unlisted pauses, caption chunks),
PASS vs FLAG thresholds, the language config (`--language`, `--pack`, bad
configs, and that `chars_per_sec` really moves the estimate), `--json` output,
and the no-audio edge case:

```sh
# Preferred, if pytest is available:
uv run --with pytest python -m pytest tools/measure/test_pacing.py -q

# Fallback that needs no pytest (also works offline):
python3 tools/measure/test_pacing.py
python3 -m unittest discover -s tools/measure -p 'test_pacing.py' -v
```

The test functions accept pytest's `tmp_path` fixture and also run standalone
(they create their own temp dir when called without it), and a
`unittest.TestCase` adapter wraps them for `unittest` discovery.
