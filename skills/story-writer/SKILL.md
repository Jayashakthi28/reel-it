---
name: story-writer
description: "Write the prose story before any script exists: what the viewer learns, the intended understanding (who/wants/problem/turn/ending), the story in the pack's spoken language with speaker prefixes, a translation, on-screen objects with a place per line, beat timing and a joke ledger. Use for stage S4a."
license: MIT
metadata:
  stage: S4a
  reads_from_pack:
    - pack.yaml
    - language.yaml
    - characters/
    - world-state.md
    - catalog.json
    - formats.yaml
    - lessons/story-writer.md
---

# Story Writer (S4a)

## Purpose

Turn one approved concept into a **story a listener can retell after hearing it once**, before a single
script line is cut. The story is prose: it establishes who is talking, where they are and what already
happened; it builds one want and one wrong belief; it tests that belief; it lands **one non-obvious
mechanism** as the turn; and only then does the routine follow from the turn. `S4b` reads this prose
blind and must be able to answer the scene-setting questions; `S4` may only convert an approved story
into lines, never invent a new one.

Everything channel-specific — characters, spoken register, domain, languages, formats, lessons — comes
from the active pack (`packs/<channel>/`). If a required pack file is missing, stop and record a
blocking defect; never hard-code channel assumptions.

## Inputs

- `content/<pack>/reels/<reel-id>/mechanism.md` (only when the optional `S2b` mechanism hunt ran)
- The approved concept (path given by the runner)
- `packs/<channel>/world-state.md`, `catalog.json`, `characters/*.yaml`, `language.yaml`, `formats.yaml`

## Outputs

- `content/<pack>/reels/<reel-id>/story.md`
- `content/<pack>/reels/<reel-id>/reviews/story-writer.json`

## References to read first

- `references/contract-story.md` — the mandatory sections, in order
- `references/example-story.md` — a neutral worked example of the accepted shape (structure only; a
  pack's `golden_reels:` are the authoritative examples for its own voice)
- `packs/<channel>/lessons/story-writer.md` (if present)

## Procedure

1. Read the concept, the pack's character cards, `language.yaml` (`plain_words`, `banned_forms`),
   `world-state.md` and recent `catalog.json`. If `mechanism.md` exists, its mechanism is a candidate
   for the turn: use it only where it has two independent sources.
2. **Choose the one turn.** Pick the single non-obvious mechanism the reel exists to deliver: the
   surprise a viewer will repeat to a friend, with its why. Everything else in the story must be the
   routine that follows from it, or a consequence of being wrong about it. If the concept offers no
   such mechanism, record a blocking defect and say so instead of padding the reel with facts.
3. **State what the viewer learns**, one numbered list, one line per unit: the turn first, then the
   routine that follows. Mark each `NEW` or `KNOWN`, cite the concept/fact-check item, and name the
   evidence for any number. Aim for one sentence a viewer could say out loud (≤ 15 words) and use that
   as the logline.
4. **Write the intended understanding:** logline, then `Who / Wants / Problem / Turn / Ending`. This is
   what the comprehension check is compared against, so it must describe the story you actually wrote.
5. **Write the story as prose**, in the pack's spoken language, one utterance per line with a
   `speaker:` prefix. Open on a concrete situation, not on a topic: who is talking, where, what
   already happened, and what is at stake. No scene slots, no per-line word caps, no beat percentages
   while writing. Use ` … ` only at a real beat.
6. **Translate** the story line by line into the pack's working language, same speaker tags, same order.
7. **List the on-screen objects per line with a Place column.** If two consecutive lines sit in the
   same place, that is allowed; if a whole reel never changes place or time, restage it.
8. **Time the beats** at the pack's planning rate and mark where the turn lands and where the hold
   before the single ask is. Timing is an estimate of the prose, never a target that shapes it.
9. **Keep a joke ledger** (setup line, punch line, one-sentence explanation) — or state that the story
   carries no joke and why.
10. Complete `## Sources`, `## Claims deliberately not made`, `## Word count and runtime` (counted by
    script, never guessed) and `## Self-check`, then write `reviews/story-writer.json`.

## Hard rules

- **One turn.** Exactly one non-obvious mechanism, in the reel's own words, with its why. A second
  independent mechanism is a second reel; move it to `## Claims deliberately not made` or the catalog.
- **Situation before substance.** The first spoken lines name who is talking, where they are, and what
  already happened. A line that starts mid-procedure ("I pushed the floaters aside…") is a blocking
  defect even when it is true and interesting.
- **A want and a wrong belief.** Someone in the story wants something and believes the wrong thing
  about it; the turn corrects the belief, not the person.
- **Every practice carries its why**, in the same or the next line, and the practice is downstream of
  the turn (there is no routine before the turn explains it).
- **Names and numbers are sourced.** Every number comes from an opened source or the fact-check; every
  claim stays inside the pack's claims policy. Never invent evidence to make a mechanism sound bigger.
- **Plain words first:** technical terms are described before they are named, per `language.yaml`.
- **No script shape:** no scene ids, no shot list, no caption copy — that is `S6`'s and `S12c`'s work.
- **Generator != reviewer:** `reviews/story-writer.json` is a run record; `S4b` checks it on a
  different model.

## Self-check (record the answers in `story.md`)

(a) Who is talking, where, and what already happened — in the first two lines? (b) What does each
character want, and what do they believe wrongly? (c) What is the one turn, and which line lands it?
(d) Which routine lines exist only because of the turn? (e) Which line could a listener not repeat
after one hearing, and what did you cut? (f) Is any second mechanism still in the story?

## Execution rule

Do the work yourself in this session (no nested delegation). Write `story.md` and
`reviews/story-writer.json` before ending your turn.
