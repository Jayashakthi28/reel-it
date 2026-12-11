---
name: deeper-fact
description: "Optional mechanism hunt before the story: for one selected concept, find the non-obvious mechanism behind the topic with at least two independent sources, state its plain-language why, and name what it does not prove. Feeds stage S4a. Use for the optional stage S2b."
license: MIT
metadata:
  stage: S2b
  reads_from_pack:
    - pack.yaml
    - domain.yaml
    - catalog.json
    - lessons/deeper-fact.md
---

# Deeper Fact (S2b, optional)

## Purpose

A topic is not a mechanism. Most facts a reel could state are "do this, it works"; the fact a viewer
repeats to a friend is the **why that surprises them** — the one non-obvious mechanism that explains
why the obvious belief is wrong. This stage digs exactly that far, for one selected concept, and
records the evidence honestly.

It is optional: it costs a research pass and an evidence check. Enable it for teaching reels; skip it
for light entertainment. Its output is a menu, not a script: `S4a story-writer` chooses whether the
mechanism can carry the story.

## Inputs

- The selected concept (path given by the runner)
- `packs/<channel>/domain.yaml` (source whitelist, claims policy)
- `packs/<channel>/catalog.json` (what has already been taught and how)

## Outputs

- `content/<pack>/reels/<reel-id>/mechanism.md`
- `content/<pack>/reels/<reel-id>/reviews/deeper-fact.json`

## References to read first

- `references/contract-mechanism.md` — the fields every candidate must carry
- `packs/<channel>/lessons/deeper-fact.md` (if present)

## Procedure

1. Restate the concept's claim in one sentence the viewer would recognise. Write down the belief it
   corrects. If there is no belief to correct, say so — that concept may be a routine, not a story.
2. Ask "why does this actually happen?" three ways: at the level of the material, the level of the
   process, and the level of the observable result. Write the candidate answers down before searching.
3. Search **within the pack's source whitelist** and open every source. For each candidate mechanism,
   record **two independent sources** (different authors or institutions, not one article quoting the
   other) that state the same mechanism.
4. Rank the candidates: `surprise` (how far it is from the obvious belief), `evidence` (two sources,
   one strong), `plainness` (sayable in ≤ 20 everyday words), `visual` (can it be shown, not just
   said?), and `safety` (does the pack's claims policy allow it on air?).
5. For the best candidate, write the **plain-language why** in the pack's spoken register, one or two
   sentences, with no Latin names, no dosing and no product recommendation. Then write the one-sentence
   line a viewer would repeat (≤ 15 words).
6. Complete `## Claims this does not prove` and `## Numbers deliberately not aired`, then write
   `reviews/deeper-fact.json` with a verdict: `PASS` (a mechanism with two sources exists), `REVISE`
   (sources conflict or are not independent) or `DROP` (no mechanism found; the concept is a routine).

## Hard rules

- **Two independent sources or it is not a mechanism.** One article, one video and one forum post that
  repeat each other are one source.
- **Never widen the claim to make it more surprising.** Record the source's own qualifier ("may",
  "up to", "in this study") in the mechanism line or in `## Claims this does not prove`.
- **No new topic.** This stage digs the selected concept; a better topic is a note for the next batch.
- **No script.** No dialogue, no beats, no hooks. `S4a` owns the story.

## Execution rule

Do the work yourself in this session (no nested delegation). Write `mechanism.md` and
`reviews/deeper-fact.json` before ending your turn.
