# 0016 — Data-driven explainer cut-ins in the renderer template

- **Status:** Accepted
- **Date:** 2026-12-13
- **Deciders:** project owner (first pack's review of portrait explainer samples), agent

## Context

A first pack's portrait explainer samples (point at the real object, zoom into a
text card with graphics, return) were approved for production use. The samples
were hand-written per subject; production reels have new subjects every time, so
the pipeline needs the same look driven by data a scene plan can carry and a
gate can check, with no per-subject renderer code.

The template must stay channel-neutral: no pack names, characters, language or
topic words in core code. The approved look (specific characters, backgrounds,
drawing kit) belongs to the pack copy of the renderer, not the template.

## Decision

Add an optional `visual.explainer` block to the script contract and a generic
renderer for it in the template:

1. **The contract is data.** `subject_prop` (already visible in the host scene),
   `title`/`kicker`, and 2-4 steps of `{label, caption, mark, graphic}`. Every
   string must be copied from the host line's spoken text; the gate proves the
   substring, so a cut-in can never introduce a new fact.
2. **The renderer is generic.** `src/lib/explainer.ts` owns the spec shape,
   normaliser, step timing (each step starts where its caption starts in the
   spoken line) and card geometry; `src/scene/ExplainerCutIn.tsx` draws the
   iris envelope and the card from pack theme/prop registries. Graphics are a
   closed set (`split`, `counter`, `arrows`, `zoom`, `crosssection`) applied to
   the scene's own prop art.
3. **Placement is gated, not suggested.** Target 2-4 cut-ins per reel wherever a
   line explains a why or a procedure; never back-to-back, never in the first
   3 seconds, never on the final scene. `check-explainer` runs at `S6g` and a
   failing cut-in routes back to the scene plan (wording/placement) or the prop
   stage (undrawn subject).
4. **Text fit is measured, not estimated.** The layout gate measures every card
   string with real glyph advances parsed from the font files the renderer
   loads (`scripts/measure-text.mts`), inside x 40..1040 / top 10% / bottom 22%
   exclusion, with tag pills never covering the subject art.
5. **Sound sits under the voice.** Cut-in effects resolve against the pack sound
   library and play at low gain from the cut-in itself, so they keep working
   when a narration mix replaces the sound layer.

A pack keeps its own look by restyling its copy of the cut-in component; the
spec, timing and gate rules are identical everywhere.

## Options considered

- **Per-subject scenes written per reel** — best-looking samples, but every new
  subject needs renderer code a gate cannot check. Rejected for production.
- **Free-form diagram primitives with invented labels** — flexible, but labels
  drift from the spoken line and no mechanical check can trace them. Rejected.
- **Data-driven card over the scene's own prop art (chosen)** — slightly smaller
  expressive range, but consistent, gate-able (copied wording, measured text,
  placement), and the same spec works for any pack.

## Consequences

Easier: a why/procedure line becomes watchable with a JSON block; `S6g` rejects
a bad cut-in before voice/render spend; packs share one contract.

Harder: the five graphics are a ceiling — a mechanism none of them fit falls
back to the plain prop inset. The text gate needs the theme fonts' TTFs
(downloaded once and cached); a pack that swaps fonts re-measures automatically
because the gate reads the same theme the renderer loads.

Revisit when: a pack needs a multi-line cut-in (v1 is one host line), a new
graphic treatment proves itself in production, or step timing from word onsets
(models already carry them) replaces the proportional placement.
