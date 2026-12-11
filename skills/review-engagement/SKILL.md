---
name: review-engagement
description: "Critic pass on 3-second hook, visible payoff <= 15 s, one turn with <= 25 words per fact line, retention, humour, running phrase, single post-payoff ask, and three-beat ending. Use for stage S5."
license: MIT
metadata:
  stage: S5
  reads_from_pack:
    - formats.yaml
    - world-state.md
    - catalog.json
    - language.yaml
    - lessons/review-engagement.md
---

# Review Engagement (S5 panel)

## Purpose

Judge the script as a retention editor: does it stop the scroll in 3 seconds, land a visible payoff by 15 seconds, carry **one** non-obvious mechanism with its routine in ≤ 25 words per fact line, avoid padding, land its running phrase and jokes, close in three beats, and speak exactly one ask after the payoff?

Everything channel-specific comes from the active pack (`packs/<channel>/`). Never edit `script.md` directly.

## Inputs

- `content/<pack>/reels/<reel-id>/script.md`
- `content/<pack>/knowledge/<batch>/concepts-judged.md` (chosen concept)

## Outputs

- `content/<pack>/reels/<reel-id>/reviews/review-engagement.json`

## References to read first

- `references/rubric.md`
- `references/contract-review.md`
- `references/format-overview.md` (and the concept's `references/format-*.md`)
- `references/lessons.md` and `packs/<channel>/lessons/review-engagement.md` (if present)

## Procedure

1. Read `## Story (spoken lines)` once as a viewer; quote any line where attention drops.
2. Check **hook (0–3 s)**: concrete object with a number or action already in progress + visual + spoken line (≤ 2 s) + on-screen text by 1.5 s. No greeting, logo, or claim-only hook.
3. Check **first visible payoff (≤ 15 s)**: something visibly happens (not a denial or promise).
4. Check **one turn & words per idea**: **one non-obvious mechanism per reel** (the turn), and every other teaching line is the routine that follows from it. Each fact line (`claim -> why -> what to do`) is ≤ 25 words (a line-length rule, not a count to hit). Flag any second independent mechanism, any routine line that does not follow from the turn, and any reaction-only filler; each teaching point is stated once.
5. Check **show, then name**: technical terms explained in plain words before being named.
6. Check **running phrase & jokes**: one running phrase planted early and paid once at the end (no consecutive-reel template repeat or unsetup credit-grab); every joke has on-screen setup and a one-sentence explanation.
7. Check **ending & single ask**: three-beat ending (≥ 8 s), then ≥ 0.5 s hold, then **exactly 1 ask** (`comment`, `save`, or `share` to a named person). Zero asks before payoff, zero second asks, zero follow asks inside the reel.
8. Score all rubric criteria and write exact line rewrites / cut ranges in `reviews/review-engagement.json`.

## Hard rules

- Never recommend padding to hit a runtime target.
- **One turn is a gate, not a preference:** a second independent mechanism is a blocking defect, not a
  bonus fact. Send it to the catalog, not into the reel.
- Humour must fit the pack's characters and spoken register.
- **Generator != reviewer:** must differ from `script-writer`'s model (`config/agents.yaml`).
