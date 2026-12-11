---
name: comprehension-check
description: "Read only the story prose once, as a first-time listener, and answer who is talking, where they are, what already happened, what the viewer learns and why, and what was confusing; fail the story when any answer is missing or wrong against the intended understanding. Use for stage S4b."
license: MIT
metadata:
  stage: S4b
  reads_from_pack:
    - pack.yaml
    - language.yaml
    - lessons/comprehension-check.md
---

# Comprehension Check (S4b)

## Purpose

Be the first listener, not an editor. Before a script exists, read the story prose **once** and try to
retell it. If you cannot say who is talking, where they are, what already happened, what the viewer
learns and why it matters, the story is not understandable — and no later stage can repair that. Your
verdict is the gate.

You are a **different model** from the story writer (the runner enforces it). You never edit the story.

## Inputs

- `content/<pack>/reels/<reel-id>/story.md` — **read the story prose section only** on the first pass.
  Do not open `## Intended understanding`, `## Sources` or any earlier draft until step 3.
- `packs/<channel>/language.yaml` — the register the listener represents.

## Outputs

- `content/<pack>/reels/<reel-id>/reviews/comprehension-check.json`

## References to read first

- `references/contract-review.md` — the review schema and the answer fields
- `references/example-review.md` — a passing and a failing review of the same story
- `packs/<channel>/lessons/comprehension-check.md` (if present)

## Procedure

1. **Blind pass.** Read the story prose once, start to finish, at listening speed, as if you had never
   seen the topic. Do not reread a line to make it work.
2. **Write the retelling first**, in your own words, before any judgement: who was talking, where they
   were, what already happened before the first line, what the problem was, what the turn was, and how
   it ended. Three to six sentences. If a sentence is speculation, mark it `(guess)`.
3. **Answer the five questions** in `answers{}`:
   - `who_is_talking` — every speaker, and how you know which is which from the prose alone.
   - `where_they_are` — the place(s) and any time of day, with the quote that established it.
   - `what_already_happened` — the state of the world before the first line.
   - `what_the_viewer_learns` — the one mechanism, in your words, and the line that carried it.
   - `why_it_matters` — what a viewer would do differently, and why the mechanism explains it.
4. **Now open `## Intended understanding`** and compare. For each answer, record `match` or
   `mismatch` with the exact story line you relied on. A missing answer, a guess that contradicts the
   intended understanding, or two speakers you cannot tell apart is a `mismatch`.
5. **List confusion points** with quotes: an unresolved word, a jump with no bridge, a pronoun with no
   referent, a number with no anchor, a place that appears from nowhere.
6. **Verdict:**
   - `PASS` — all five answers present, correct against the intended understanding, and no confusion
     point that breaks the retelling.
   - `REVISE` (also accepted as `FAIL`) — any answer missing or wrong, or a confusion point that makes
     the retelling wrong. Write `line_fixes[]` as exact story-line replacements or cut ranges; the
     story writer applies them.
   - `DROP` — the prose has no situation and no turn at all, and cannot be fixed by line edits.
7. Write `reviews/comprehension-check.json` in the schema from `references/contract-review.md`.

## Hard rules

- **Prose only.** A script, a scene plan or a caption is not the artifact under test; if they exist,
  do not read them.
- **No charity.** Do not reconstruct the intended meaning from the topic. If the prose did not say it,
  the answer is `unknown`, and `unknown` is a mismatch.
- **No editing.** Route exact `line_fixes[]` to the story; never rewrite the prose yourself.
- **Generator != reviewer.** If you wrote this story, stop and record a blocking defect.
- **Quote, never paraphrase, the evidence.** Each answer cites the line it came from.

## Execution rule

Do the work yourself in this session (no nested delegation). Write
`reviews/comprehension-check.json` before ending your turn.
