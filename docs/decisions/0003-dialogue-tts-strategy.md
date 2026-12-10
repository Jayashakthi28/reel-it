# 0003 — Dialogue TTS strategy, mandatory turn-coverage gate, clip gate, line continuity, and natural pacing

- **Status:** Proposed
- **Date:** 2026-12-09
- **Deciders:** coordinator agent; project owner to accept

## Context

Multi-turn dialogue reels sent as a single long multi-speaker TTS request can drop turns silently in the second half of a request, and simple duration alignment cannot detect missing words on its own. Furthermore, cutting multi-turn audio tightly at ASR boundaries without quiet margins causes clipped word onsets/tails, splitting a single speaker's continuous line across artificial pauses creates audible mid-sentence seams, and speeding up slow takes via `atempo` makes speech sound rushed.

## Decision

1. **Mandatory turn-coverage gate for every dialogue take.** Before a take is accepted, its ASR words are fuzzy character-aligned to the original scene texts (`turn_coverage`). Any scene below `defaults.dialogue.coverage_min` (0.75) is a missing/garbled turn: the take is rejected and the scene ids and ratios are logged.
2. **Configurable dialogue strategy in YAML (never hard-coded):**
   - `dialogue.strategy: multi-speaker` — single multi-speaker request (or `dialogue_max_chars` chunks).
   - `dialogue.strategy: chunked` + `dialogue.max_turns` — consecutive voiced runs split every N scenes.
   - `dialogue.strategy: per-speaker` — one single-speaker request per speaker, cut back at quiet boundaries and interleaved into the scene timeline with designed pause classes.
   - `dialogue.merge_same_speaker: true` — merge consecutive same-speaker scenes in the request, then split at known boundaries.
3. **`--patch` repair path:** when the gate finds missing turns, one patch request covers only those turns plus neighbouring context and splices the returned segments in; without `--patch`, a gated take fails loudly.
4. **Cut safety and mandatory CLIP GATE:** cuts land in the middle of the longest quiet run (≥ 25 dB below speech level) within ±0.25 s (widened to ±0.6 s if needed), preserving pre-roll and tail margins, with an 8 ms edge fade. After assembly, every voiced segment's first and last 20 ms must be ≤ 0.04 RMS/peak (`clip_gate`). Failures exit non-zero and write no `timing.json`; padding is never applied to a cut edge.
5. **Line continuity:** consecutive scenes of the same speaker that are adjacent slices of one take keep the take's own gap (capped by `same_take_gap_cap_sec`) with no re-cut and no inserted pause class. Designed pauses apply only at speaker changes or explicit sentence-boundary beats.
6. **`reel-natural` default pace profile (no speed-up):** pacing profiles live in config (`defaults.pacing.<name>`). `reel-natural` uses a natural turn gap (350 ms, clamped 250–500 ms), balanced pause classes, a two-sided pacing gate (failing both overly slow and rushed takes), and **atempo disabled (`1.0`)**. Turn gaps are filled by the music/ambience bed rather than shortened.
7. **Same-speaker seam jitter check:** QA reports level (dB) and pitch (semitone) jumps across seams and flags same-speaker seams exceeding `jitter_gate_db`.

## Options considered

- **Option A — `per-speaker` as configurable default with `multi-speaker` and `chunked` available (chosen).** Isolates each speaker into single-speaker continuity while preserving multi-speaker and chunked strategies in YAML.
- **Option B — Warn-only on clip/coverage gates.** Rejected: warnings do not stop clipped or missing audio from reaching render.
- **Option C — Speed up slow takes with `atempo`.** Rejected: pitch-preserving speed-up degrades conversational naturalness; shorten the script instead.

## Consequences

- Dropped turns, clipped word edges, rushed pacing, and mid-sentence seams become loud, measurable QA failures rather than silent render defects.
- Multi-speaker vs. per-speaker request budgeting remains purely declarative in voice configuration.
