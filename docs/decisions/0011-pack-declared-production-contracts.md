# 0011 — Pack-declared production contracts: script defaults, acceptance, always-include rules, golden reels

- **Status:** Accepted
- **Date:** 2026-12-11
- **Deciders:** project owner; implementation agent

## Context

Three failures shared one shape: a channel's intent lived in prose a stage might not read, while the
engine hard-coded the opposite.

- The scene plan's `meta.format` defaulted to a value no prompt ever set, and the wrong value silently
  disabled designed pauses, room tone and the pacing gate downstream.
- The final review judged against numbers that came from *reference* reels, not from the channel's own
  accepted reels — the accepted baseline would have failed its own gate.
- The prop stage's trigger was a literal string sniff (`script.json` contains `"NEEDS-ASSET"`), so a
  proper `needs_asset[]` array was silently ignored and named assets were never drawn.

More generally, a standing rule given in conversation reached the stages only if someone remembered to
paste it into a prompt.

## Decision

Declare the channel's production contract in the pack, and make the engine read it:

1. **`script_defaults`** (`{format, pace_profile}`): the scene director must write both values into
   `script.json` `meta`. The `S6g` gate checks them mechanically (`contract: script-defaults`) and
   fails the plan with the exact field when either is missing or different.
2. **`acceptance`** (a path or an inline map): quoted into the `S12` reviewer's prompt. The reviewer
   judges those numbers; fixed numbers in its skill are demoted to marked fallbacks.
3. **`always_include`** (list of pack/project-relative files): inlined **verbatim** into every stage
   prompt, so a standing rule becomes a file the stages actually read.
4. **`golden_reels`** (list of `{id, story, script, voice_plan, qa}`): inlined as shape examples in the
   `S4a`/`S4`/`S6`/`S12` prompts, with the instruction to match the shape and never the content.
5. **`needs_asset[]` is parsed, not sniffed.** The prop stage runs when the array is non-empty **or**
   when the scene director routes a defect owned by the prop artist. A malformed plan fails its own
   gate; it is never silently read as "no assets".

## Options considered

- **Hard-code the defaults in the skills.** Keeps packs thin, but every channel would need a forked
  skill, and a changed default would need a code release.
- **Ask each stage to read the files.** That is what already failed: a path in a prompt is a suggestion.
- **Declare and mechanically check (chosen).** The values stay data, the engine can prove they were
  applied, and a violation is a named fix round rather than a late render review.

## Consequences

- A pack is now slightly more than content: it carries a small production contract. The example pack
  demonstrates all four keys, and `docs/packs.md` documents them.
- The engine gained `contracts.ts` and two stage-definition fields (`contract`, `include_golden`,
  `acceptance_from_pack`). A project stage graph can use the contract check on any gate.
- `S12` is no longer calibrated to any particular reference: a new pack must state its own accepted
  numbers, and a review that falls back to the rubric says so.
