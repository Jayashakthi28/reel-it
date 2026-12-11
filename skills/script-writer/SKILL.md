---
name: script-writer
description: "Convert an approved story into a speaker-tagged spoken script: keep the story's one turn, cut prose into lines within the pack's register and plain-word rules, land the hook/payoff and one post-payoff ask. Use for stage S4 after the story gate (S4b) passed."
license: MIT
metadata:
  stage: S4
  reads_from_pack:
    - pack.yaml
    - language.yaml
    - characters/
    - world-state.md
    - catalog.json
    - formats.yaml
    - lessons/script-writer.md
---

# Script Writer (S4)

## Purpose

Turn an **already approved story** into the spoken script: same situation, same one turn, same routine,
cut into speaker-tagged lines. The story (`S4a`) was written as prose and passed a blind comprehension
gate (`S4b`); this stage does not invent a new story, a new mechanism or a new fact. If the story cannot
become a good script, route the defect back to `S4a` instead of writing around it.

Everything channel-specific — characters, spoken register, domain, formats in use, plain-word lists,
lessons, and the binding production defaults — comes from the active pack (`packs/<channel>/`). If a
required pack file is missing, stop and record a blocking defect; never hard-code channel assumptions.

## Inputs

- `content/<pack>/reels/<reel-id>/story.md` (`S4b PASS`)
- The concept (path given by the runner)
- `packs/<channel>/world-state.md`, `catalog.json`, `characters/*.yaml`, `language.yaml`, `formats.yaml`
- A pack's `golden_reels:` examples, when the prompt includes them — match their **shape**, never their
  content

## Outputs

- `content/<pack>/reels/<reel-id>/script.md`
- `content/<pack>/reels/<reel-id>/reviews/script-writer.json`

## References to read first

- `references/contract-script.md`
- `references/format-overview.md` (and the concept's `references/format-*.md`)
- `references/lessons.md` and `packs/<channel>/lessons/script-writer.md` (if present)

## Procedure

1. Read the story, then the concept, the cited fact-check items, character cards, `language.yaml`
   (`plain_words`, `banned_forms`, `cta_lines`), `world-state.md` and recent `catalog.json`.
2. **Keep the story's spine.** The turn, the wrong belief and the routine that follows it stay exactly
   as approved. Cutting for time is allowed; adding a second mechanism, a new fact, a new scene-setting
   claim or a new practice is not — route it to `S4a` as a defect.
3. **Cut into spoken lines:** `<speaker>: <line>` per `references/contract-script.md`, one thought per
   line, binding roles from the format file via `packs/<channel>/formats.yaml` and character cards.
4. **One mechanism, no fact parade:** one non-obvious mechanism per reel — the turn from the story.
   Every other teaching line is the routine that follows from that turn (what to do, and why that
   mechanism makes it work). If a line teaches a second independent mechanism, cut it or send it to the
   catalog for another reel. Keep each fact line **≤ 25 words**; that is a line-length rule, not a count
   of facts to hit.
5. Weave each routine step in as an event in the pack's register: `claim -> why it works (the turn's
   mechanism) -> what to do`, in broadcast-safe wording only. Explain any technical term in plain words
   *before* naming it ("show, then name"). State each teaching point once.
6. Keep the story's `## Intended understanding` (Who / Wants / Problem / Turn / Ending) verbatim; the
   `S5` listener tests blind against it, and it must describe the script you actually wrote.
7. Complete `## Translation`, `## On-screen objects`, `## Beat timing`, `## Joke ledger`, `## Sources`,
   `## Word count and runtime` (counted by script, never guessed), run the humanize pass, run
   `## Self-check` and all **Pre-hand-off gates** below, then write `reviews/script-writer.json`.

## Hard rules & craft gates

- **Story first, script second:** the script's job is line craft, not story repair.
- **One turn, ≤ 25 words per fact line:** exactly one non-obvious mechanism per reel; other facts exist
  only as the routine it implies; cut reaction-only filler (`"oh"`, `"really?"`, echoes); state each
  teaching point once.
- **Knowledge first:** teach only what the story's fact-check items clear (`VERIFIED`/`FIX`
  broadcast-safe wording, or `TRADITIONAL` with honest framing). Never `REJECT`, never unsourced numbers.
- **Spoken register & plain-word gate:** follow `packs/<channel>/language.yaml`. Content words outside
  `plain_words.everyday` require a plain replacement (`never_use` is banned) or a same-line gloss
  (`gloss_once`). Unexplained abbreviations and unexplained technical loans are blocking defects.
- **Length follows content (natural pace):** no word target and no minimum. If long, cut lines — never
  plan an audio speed-up (`atempo`) or tighter turn gaps.
- **Hook (first 1–3 s):** open on a **concrete object with a number or an action already in progress**.
  Deliver visual + spoken line (≤ 2 s) + on-screen text (≤ 8 words) by **1.5 s**. No greeting, no logo,
  no claim-only opener.
- **First visible payoff ≤ 15 s:** something visibly happens on screen within 15 s that answers part of
  the hook (a denial does not count).
- **Show, then name:** plain description -> character says the technical word -> one-line gloss.
- **Jokes:** on-screen setup earlier in *this* reel; punch within 1–2 lines; explainable in one plain
  sentence; target the idea/situation, never the person.
- **One running phrase, no template endings:** plant one character phrase early, repeat it naturally,
  and pay it off once at the end as the button. Never reuse the same ending device two reels in a row,
  and ban unsetup credit-grab endings.
- **Exactly one spoken ask, after the payoff:** required, in character, after a **≥ 0.5 s hold**
  following the payoff (`comment` question, `save` for a named use, or `share` to a named recipient from
  `cta_lines`). No ask before the payoff, no second ask, and **no follow ask inside the reel** (follow
  belongs in the post caption).
- **Three-beat ending (≥ 8 s):** (1) plain takeaway, (2) running-phrase button/joke, (3) warm close or
  hook callback — then hold ≥ 0.5 s before the single ask.
- **Learn-new test (blocking):** write *"I didn't know that ___."* in ≤ 15 words, one fact, in the
  pack's spoken language. Fails if it is common knowledge, carries a second fact, or lacks its mechanism.
- **Humanize pass:** vary sentence length and openers, allow interruptions/mishearings, keep one
  concrete sourced detail, and clear the pack's `ai-tells` checklist.
- **Generator != reviewer:** write `reviews/script-writer.json` as a run record; `S5` panel reviews on
  different models.

## Pre-hand-off gates (record quoted evidence in `script.md`)

1. **Word gate:** every content word cleared against `everyday` / `never_use` / `gloss_once`.
2. **Ask gate:** 1 post-payoff ask after ≥ 0.5 s hold; zero follow asks in reel.
3. **Turn gate:** exactly one non-obvious mechanism, taken from the approved story; every other
   teaching line provably follows from it; ≤ 25 words per fact line; 1 running phrase; show-then-name.
4. **Learn-new gate:** non-obvious one-sentence takeaway (≤ 15 words, one fact) with its mechanism, in
   the pack's spoken register.

## Execution rule

- Do the work yourself in this session (no nested delegation). Write `script.md` and
  `reviews/script-writer.json` before ending your turn.
