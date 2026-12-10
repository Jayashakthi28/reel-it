---
name: script-writer
description: "Write a prose-first, speaker-tagged spoken script for an approved concept using only fact-checked claims, pack spoken register, plain-word rules, hook/payoff pacing, and a single post-payoff ask. Use for stage S4."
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

Turn one shortlisted concept into a script that teaches: **write continuous spoken prose first, cut into speaker-tagged lines second**. The viewer must learn 2–4 fact units, be able to retell the reel on one hearing, and leave with one non-obvious *"I didn't know that …"* fact they can retell in a single sentence.

Everything channel-specific — characters, spoken register, domain, formats in use, plain-word lists, lessons — comes from the active pack (`packs/<channel>/`). If a required pack file is missing, stop and record a blocking defect; never hard-code channel assumptions.

## Inputs

- `content/<pack>/knowledge/<batch>/concepts-judged.md` (chosen shortlisted concept)
- `content/<pack>/knowledge/<batch>/fact-check.md` (broadcast-safe wording)
- `packs/<channel>/world-state.md`
- `packs/<channel>/catalog.json` (recent reels)
- `packs/<channel>/characters/*.yaml`
- `packs/<channel>/language.yaml`
- `packs/<channel>/formats.yaml`

## Outputs

- `content/<pack>/reels/<reel-id>/script.md`
- `content/<pack>/reels/<reel-id>/reviews/script-writer.json`

## References to read first

- `references/contract-script.md`
- `references/format-overview.md` (and the concept's `references/format-*.md`)
- `references/lessons.md` and `packs/<channel>/lessons/script-writer.md` (if present)

## Procedure

1. Read the shortlisted concept, its format file, the cited `fact-check.md` items, character cards, `language.yaml` (`plain_words`, `banned_forms`, `cta_lines`), `world-state.md`, and recent `catalog.json` entries.
2. **Prose first:** write continuous, natural spoken sentences — no scene slots, no per-line character caps, no beat percentages. Establish who, where, when, and what is at stake early.
3. **Cut into spoken lines:** segment into `<speaker>: <line>` per `references/contract-script.md`, binding roles from the format file via `packs/<channel>/formats.yaml` and character cards.
4. Weave each fact unit in as an event: `claim -> why it works -> what to do` in broadcast-safe wording only, in **≤ 25 words**. Every practice shown gets its reason in the same or the next line. Explain any technical term in plain words *before* naming it ("show, then name"). State each teaching point once.
5. Write `## Intended understanding` (`Who / Wants / Problem / Turn / Ending` + logline) to match what you actually wrote (the `S5` listener tests blind against it).
6. Complete `## Translation`, `## On-screen objects`, `## Beat timing`, `## Joke ledger`, `## Sources`, `## Word count and runtime` (computed via script, never guessed), run the humanize pass, run `## Self-check` and all **Pre-hand-off gates** below, then write `reviews/script-writer.json`.

## Hard rules & craft gates

- **Knowledge first:** teach 2–4 verified fact units (`VERIFIED`/`FIX` broadcast-safe wording, or `TRADITIONAL` with honest framing). Never `REJECT`, never unsourced numbers.
- **Spoken register & plain-word gate:** follow `packs/<channel>/language.yaml`. Content words outside `plain_words.everyday` require a plain replacement (`never_use` is banned) or a same-line gloss (`gloss_once`). Unexplained abbreviations and unexplained technical loans are blocking defects.
- **Length follows content (natural pace):** no word target and no minimum (~15–18 s per new fact unit + hook + ending). If long, cut lines — never plan an audio speed-up (`atempo`) or tighter turn gaps.
- **Hook (first 1–3 s):** open on a **concrete object with a number or an action already in progress**. Deliver visual + spoken line (≤ 2 s) + on-screen text (≤ 8 words) by **1.5 s**. No greeting, no logo, no claim-only opener.
- **First visible payoff ≤ 15 s:** something visibly happens on screen within 15 s that answers part of the hook (a denial does not count).
- **≤ 25 words per fact & density:** each fact (`claim -> why -> do`) in ≤ 25 words; target **3–5 fact units per 60 s** (or tight personified conflict in story reels); cut reaction-only filler lines (`"oh"`, `"really?"`, echoes); state each teaching point once.
- **Show, then name:** plain description -> character says the technical word -> one-line gloss.
- **Jokes:** on-screen setup earlier in *this* reel; punch within 1–2 lines; explainable in one plain sentence; target the idea/situation, never the person.
- **One running phrase, no template endings:** plant one character phrase early, repeat it naturally, and pay it off once at the end as the button. Never reuse the same ending device two reels in a row, and ban unsetup credit-grab endings.
- **Exactly one spoken ask, after the payoff:** required, in character, after a **≥ 0.5 s hold** following the payoff (`comment` question, `save` for a named use, or `share` to a named recipient from `cta_lines`). No ask before the payoff, no second ask, and **no follow ask inside the reel** (follow belongs in the post caption).
- **Three-beat ending (≥ 8 s):** (1) plain takeaway, (2) running-phrase button/joke, (3) warm close or hook callback — then hold ≥ 0.5 s before the single ask.
- **Learn-new test (blocking):** write *"I didn't know that ___."* Fails if common knowledge or missing its mechanism.
- **Humanize pass:** vary sentence length and openers, allow interruptions/mishearings, keep one concrete sourced detail, and clear the pack's `ai-tells` checklist.
- **Generator != reviewer:** write `reviews/script-writer.json` as a run record; `S5` panel reviews on different models.

## Pre-hand-off gates (record quoted evidence in `script.md`)

1. **Word gate:** every content word cleared against `everyday` / `never_use` / `gloss_once`.
2. **Ask gate:** 1 post-payoff ask after ≥ 0.5 s hold; zero follow asks in reel.
3. **Shape gate:** object+number/action hook, ≤ 15 s visible payoff, ≤ 25 words/fact, 3–5 facts/60 s, 1 running phrase, show-then-name.
4. **Learn-new gate:** non-obvious one-sentence takeaway with mechanism, in pack character voice.

## Execution rule

- Do the work yourself in this session (no nested delegation). Write `script.md` and `reviews/script-writer.json` before ending your turn.
