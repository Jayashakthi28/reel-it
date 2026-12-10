---
name: distiller
description: "Distill human feedback, gate review failures, comprehension reports, and engagement digests into small, scoped, evidence-backed lesson proposals without editing lessons directly. Use for stage S16."
license: MIT
metadata:
  stage: S16
  reads_from_pack:
    - lessons/
    - world-state.md
    - pack.yaml
---

# Feedback Distiller (S16)

## Purpose

Make the pipeline learn without silent drift: convert verbatim owner feedback, `review.json` defects, `comprehension.md` misses, and engagement digests into small, scoped lesson proposals (`core`, `pack`, or `character`) carrying dated, quotable evidence — ready for `S17 regression-eval` and human approval.

## Inputs

- Verbatim feedback files (`packs/<channel>/feedback/*.md` or `docs/feedback/*.md`)
- `content/<pack>/**/reviews/*.json`, `reel-review.json`, and `comprehension*.md`
- Engagement signal digests (when available)
- Current `skills/*/references/lessons.md`, `packs/<channel>/lessons/*.md`, and `packs/<channel>/characters/*.yaml`

## Outputs

- `content/<pack>/learning/<YYYY-MM-DD>-proposed-lessons.md`
- `content/<pack>/learning/reviews/distiller.json`

## References to read first

- `references/proposal-format.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/distiller.md` (if present)

## Procedure

1. Collect all signals and quote evidence verbatim — never strengthen or paraphrase a verdict.
2. Group signals by owning stage (`script-writer`, `review-listener`, `scene-director`, etc.) and draft the smallest single-line `add` or `remove` edit that would prevent the failure (one behaviour per proposal).
3. Tag each proposal's **scope**:
   - `core` (`skills/<stage>/references/lessons.md`): true for every channel.
   - `pack` (`packs/<channel>/lessons/<stage>.md`): this channel's taste, register, or domain.
   - `character` (`packs/<channel>/characters/<id>.yaml`): one character's traits.
   When unsure, **scope down** (`pack` or `character` rather than `core`).
4. Format every block (`## P1`, `## P2`, …) per `references/proposal-format.md` with exact `target file`, `change`, `line`, and dated `evidence`.
5. Flag any contradiction with an existing lesson explicitly (`change: remove` + explanation) instead of silently overwriting.
6. Write `<YYYY-MM-DD>-proposed-lessons.md` and `reviews/distiller.json`.

## Hard rules

- **Evidence or it didn't happen:** every proposal needs a dated (`YYYY-MM-DD`), quotable source line.
- **Propose, never promote:** never edit any `lessons.md`, `characters/*.yaml`, `world-state.md`, or `catalog.json` directly from this stage.
- **Small edits only:** single-line additions/removals, never full-file rewrites.
