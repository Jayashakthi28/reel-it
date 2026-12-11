# 0013 — Prompt input integrity and panel defect routing

- **Status:** Accepted
- **Date:** 2026-12-11
- **Deciders:** project owner; implementation agent

## Context

Two engine behaviours contradicted what the pipeline promised, and both failed silently.

- ADR 0011 says `always_include` files are inlined **verbatim**, but the engine cut every file at 8000
  characters with a "read the file for the rest" marker. Models do not read the rest: a 16 KB rulebook
  lost its final third, so the binding rules past the cut never reached the writer stages.
- The `S5` panel routed every `REVISE` back to the default fix owner (`S4`), ignoring the `owning_stage`
  on its `defects[]`. A fact or story defect owned by `S4a` was therefore "fixed" by rewriting the
  script on top of the same defective story, and the panel could spend all three rounds without ever
  touching the stage that had to change. `S12` already routed by `owning_stage`; the panel did not.

## Decision

1. **Binding files are never clipped.** Every `always_include` file and every pack lesson file is
   inlined in full. A character cap (`inline_cap`, pack-level or engine `inlineCap`) applies only to
   non-binding includes (golden references, an `acceptance` file). If the composed prompt exceeds a
   safety limit (`maxPromptChars`, default 120000), composition fails loudly with an error naming the
   file that pushed it over. The engine never truncates a binding file silently.
2. **A panel REVISE routes by `owning_stage`.** When any blocking defect names a stage earlier in this
   reel's graph, the review returns to the **earliest** such stage: reset that stage and everything
   after it (`retry --from` semantics), bump their rounds, and pass the defects as that stage's fix
   note. With no earlier `owning_stage`, behaviour is unchanged (`line_fixes` to `S4`). The review
   round limit still applies before and after routing.

## Options considered

- **Raise the clip to 32 KB.** Moves the cliff; does not remove it, and still hides the failure.
- **Ask stages to read the file from disk.** A path in a prompt is a suggestion; that is the failure
  ADR 0011 already rejected.
- **Fail loudly at a high limit (chosen).** The pack stays authoritative and an oversized rulebook is
  a visible, fixable configuration error rather than a quiet quality loss.
- **Panel retries the same default owner more often.** Costs rounds without reaching the defective
  artifact; rejected in favour of routing, matching the `S12` rule already in force.

## Consequences

- A very large rulebook can now stop a run; the error names the file, and `maxPromptChars` /
  `inline_cap` are configurable when a project genuinely needs larger prompts.
- Panel and `S12` routing share one principle: the stage that owns the defect fixes it. Rework remains
  bounded by the same three review rounds, and a routed round is visible in the prompt files and the
  scorecard's routed-rejection note.
