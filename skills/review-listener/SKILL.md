---
name: review-listener
description: "First-time listener gate: retell the script blind, score understanding/interest/usefulness, run the plain-word gate and learn-new test, flag register violations, and give exact line fixes. Use for stage S5."
license: MIT
metadata:
  stage: S5
  reads_from_pack:
    - language.yaml
    - lessons/review-listener.md
---

# Review Listener (S5 panel)

## Purpose

Simulate a first-time viewer hearing the reel once without re-reading: can they retell it, did they stay engaged, and did they learn something non-obvious and usable? Catch *"factually right but incomprehensible or jargon-heavy"* before audio or render spend.

Everything channel-specific comes from the active pack (`packs/<channel>/`). Never edit `script.md` directly.

## Inputs

- `content/<pack>/reels/<reel-id>/script.md` (read **ONLY** `## Story (spoken lines)` first — blind pass)

## Outputs

- `content/<pack>/reels/<reel-id>/comprehension.md`
- `content/<pack>/reels/<reel-id>/reviews/review-listener.json`

## References to read first

- `references/rubric.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/review-listener.md` (if present)

## Procedure

1. **Blind pass (mandatory):** read ONLY `## Story (spoken lines)` first. Do not read `## Intended understanding` or `## Translation` yet. Judge spoken forms in context using `packs/<channel>/language.yaml`.
2. Write the blind pass in `comprehension.md`:
   - (a) 3–5 sentence retelling (who, want, problem, turn, ending)
   - (b) confusion points (quoted line)
   - (c) boredom / scroll-away points (quoted line)
   - (d) what you learned: every fact marked `NEW` or `KNOWN`, plus any practice shown WITHOUT its reason
   - (e) register & plain-word audit (`language.yaml#banned_forms` and `language.yaml#plain_words`)
   - (f) viewer-gate checks `a`–`o` per `references/rubric.md`
3. Score `understanding`, `interest`, `usefulness`, `new_facts`, `learn_new`, `register`, `plain_words`, `joke_landing` (1–10 each) with quoted evidence.
4. Now read `## Intended understanding` and score `Who / Wants / Problem / Turn / Ending` (`MATCH`, `PARTIAL`, or `MISSED` per bullet by meaning, not wording).
5. Apply `references/rubric.md` thresholds. On `REVISE`, give up to 3 top `line_fixes[]` as exact line rewrites in the pack's spoken register.
6. Write `comprehension.md` and `reviews/review-listener.json`.

## Hard rules

- **Blind pass first:** reading `## Intended understanding` before retelling invalidates the review.
- **Generator != reviewer:** must differ from `script-writer`'s model (`config/agents.yaml`).
- **Read-only on script:** never modify `script.md`. Keep every suggested rewrite in the pack's spoken register.
- **Plain-word gate & learn-new gate:** enforce `packs/<channel>/language.yaml#plain_words` and check `o` strictly.
