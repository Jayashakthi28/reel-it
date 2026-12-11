# 0012 — Critical writing stages, optional stages, tool holds, and the deliverable invariant

- **Status:** Accepted
- **Date:** 2026-12-11
- **Deciders:** project owner; implementation agent

## Context

Four separate observations from real runs:

1. **The writing stages were the ones being explored on.** The model scorecard deliberately tries
   under-sampled models, which is right for copy, covers and captions. On the story, the script and the
   scene plan it meant 25 attempts across 9 reels, 2–4 rework rounds each. The exploration was being
   paid for on the artifacts the whole reel rests on.
2. **The graph had no way to add a stage without forking it.** A mechanism-research pass, for example,
   is valuable for teaching reels and wasted spend for light entertainment.
3. **"Not now" was indistinguishable from "failed".** A voice provider's daily window returns a
   temporary condition, but the tool could only exit non-zero, so the reel failed and the work had to be
   resumed by hand.
4. **A render could be reported finished without its review passing.** A run whose stages were green and
   whose `reel-review.json` said `REVISE` (a hand-repaired render) looked like a completed reel.

## Decision

1. **Critical stages** (`S4a`, `S4`, `S6`, with `S12` already critical): never explored. On a critical
   stage the policy first drops candidates whose smoothed first-pass rate is below
   `quality_floor.first_pass_rate` (default 0.5) and picks the best remaining. The floor never promotes
   a worse spend tier, and is ignored (with a note) when nothing clears it, so an evidence-free project
   still runs.
2. **Optional stages:** a `stages.yaml` entry marked `optional: true` is absent from the graph unless
   enabled by engine-config `optionalStages`, `REEL_IT_OPTIONAL_STAGES`, or `--enable-stage <id>`.
   `S2b deeper-fact` ships that way.
3. **Holds:** exit code `75` (`EX_TEMPFAIL`) from a tool or gate command sets the stage to `waiting` and
   the reel to `waiting`. Nothing is graded as a failure, no rework round is spent, and `run`/`retry`
   resumes it. This generalises the existing daily-quota hold.
4. **Deliverable means PASS:** `overall` only becomes `passed` when the final review file says `PASS`;
   otherwise the run is `failed` and the review stage carries the reason. `status` prints
   `deliverable=yes|no` with the verdict.

## Options considered

- **Disable exploration globally.** Simple, and it throws away the only mechanism that gets unrated
  models any evidence. Scope it to the stages where a bad pass is expensive instead.
- **A plugin system for stages.** Far more machinery than "run this stage only when the project asks".
- **Treat exit 75 as a soft failure with a retry counter.** Produces noisy failure records for a
  condition that has nothing to do with the model or the work.
- **Trust the stage colours for "done".** That is exactly the bug: the artifact's own verdict is the
  truth.

## Consequences

- The scorecard spends its exploration on cheap, low-risk work; writing stages run on evidence, and a
  first-pass rate becomes the visible metric to improve.
- The default graph is unchanged for new users; an optional stage costs one config line to enable.
- A held reel exits `4` and resumes with no rework; a deliverables check makes a stale review
  impossible to miss in `status`.
