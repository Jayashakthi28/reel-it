# 0009 — Story-first reels: a prose story stage (S4a) and a blind comprehension gate (S4b)

- **Status:** Accepted
- **Date:** 2026-12-11
- **Deciders:** project owner; implementation agent

## Context

The engine could go from an approved concept straight to a speaker-tagged script (`S4`). Prose-first
craft survived only as one sentence inside the script-writer skill ("establish who, where, when and
what is at stake early"), and nothing tested it. Real runs showed the failure it produces: a first line
that starts mid-procedure ("I pushed the floaters aside, took out the sunk ones"), four parallel
instruction units, and a listener review that still said "no confusion points" — because the review
compared the script to an "intended understanding" the same model had written.

The accepted hand-made reels had the opposite input: a prose story with a situation, a want, a wrong
belief and one turn, gated by a blind retelling **before** any script existed. That artifact was never
part of the pipeline.

## Decision

1. Add **S4a `story-writer`**: one artifact, `story.md`, written as prose in the pack's spoken language
   with a fixed section set — what the viewer learns (the turn first), intended understanding
   (who/wants/problem/turn/ending), the story with speaker prefixes, a translation, on-screen objects
   **with a Place column**, beat timing, a joke ledger, sources, claims deliberately not made, word
   count, self-check.
2. Add **S4b `comprehension-check`**: a different model reads **only** the story prose, writes a blind
   retelling, and answers who is talking, where they are, what already happened, what the viewer learns
   and why. It compares against the intended understanding only afterwards. A missing or wrong answer
   is `REVISE` with exact story-line fixes, routed back to `S4a`; no situation and no turn is `DROP`.
3. `S4 script-writer` **converts** the approved story into lines. Adding a situation, a mechanism or a
   fact is a story defect routed back to `S4a`, not a script edit.
4. Review stages that gate their generator (`generator_stage` in `stages.yaml`) now send `REVISE`/`FAIL`
   back to that stage with the review's fixes as feedback, up to the same 3-round cap. A
   `needsRework` flag stops the manual launcher from adopting the old artifact as done.

## Options considered

- **Keep one stage, add more rules to the script writer.** Cheapest, but the same model writes the
  intention and the artifact it is judged against; the failure mode is structural, not textual.
- **A format file only.** A format is not a stage: nothing produces the prose artifact and nothing
  gates it before the script.
- **Prose + a separate comprehension stage (chosen).** Costs one more stage per reel and one more model
  call, and buys a story that can be retold by someone who did not write it.

## Consequences

- One extra agent stage and one review per reel. In exchange, the earliest, cheapest gate now sits
  before the script, before the panel, and long before audio or render spend.
- The story is a reusable artifact: it can be reviewed by hand, compared across reels, and used as a
  golden reference.
- Packs must supply story-level taste (register, character relationship, places). A pack with no
  `story-writer` lessons still works; the generic skill carries the structure.
