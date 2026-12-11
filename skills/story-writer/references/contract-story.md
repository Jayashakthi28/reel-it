# Contract: story (`S4a` → `S4b` → `S4` → `S6`)

**Producer:** `skills/story-writer/SKILL.md` · **Gate:** `S4b comprehension-check` (different model) ·
**Consumer:** `S4 script-writer` converts it into lines; `S6` packages those lines.

**Artifact:** `content/<pack>/reels/<reel-id>/story.md`

The story is the reel's argument. It is written before any script line exists, and it is the only
artifact a blind listener is asked to retell. If the prose does not carry a situation and a turn, no
script edit can add them back.

## Mandatory sections, in this order

### 1. `## What the viewer learns`

A numbered list, one unit per line. The first unit is **the turn** (the one non-obvious mechanism);
every other unit is the routine that follows from it.

- Mark each `NEW` or `KNOWN`.
- Cite the concept item and the fact-check item that clears the wording.
- A number without an opened source is a blocking defect.

### 2. `## Intended understanding`

One logline (the sentence a viewer could repeat, ≤ 15 words, one fact), then:

- **Who** — who is talking, in what relation to each other, and what state each is in.
- **Wants** — what the wrong believer wants to be true, and what the viewer wants to know.
- **Problem** — the visible evidence that already contradicts the wrong belief.
- **Turn** — the one mechanism that reframes the scene, and the line that lands it.
- **Ending** — the routine that follows, the takeaway, and where the single ask sits.

`S4b` compares its blind retelling against this section only after answering from the prose.

### 3. `## Story (spoken lines)` (or the pack's language name)

- One utterance per line: `speaker: line` using the pack's character ids.
- Prose register per `packs/<channel>/language.yaml`; no scene slots, no shot list, no per-line caps.
- ` … ` marks a real beat, at a sentence or paragraph boundary only.
- The opening lines establish who, where, what already happened, and the stake.
- Every practice shown states its why in the same or the next line.

### 4. `## Translation`

Line-by-line into the pack's working language, same speaker tags, same order. If the working language
is the spoken language, keep the lines aligned instead of duplicating them.

### 5. `## On-screen objects`

| # | Line (short) | Place | Must be visible | Asset |
|---|---|---|---|---|
| 1 | `<first words of the line>` | `<location from world-state.md>` | `<object, action, label>` | `<inventory id>` ✓ / `NEEDS-ASSET` |

- **Place is a required column.** A place change is a real change of location or time, not a camera pan.
- Every named object is either an inventory id or `NEEDS-ASSET` for `S7 prop-artist`.

### 6. `## Beat timing`

| t (s) | Beat | Lines | Place | Visual change |
|---|---|---|---|---|
| 0.0–x.x | Situation | 1–2 | `<place>` | `<what changes on screen>` |

- Estimate from the pack's planning rate; label it an estimate.
- Name the beat that lands the turn and the silent hold before the single ask.
- No beat table may prescribe a total length; length is a consequence of the prose.

### 7. `## Joke ledger`

| # | Setup (line) | Punch (line) | One-sentence explanation |
|---|---|---|---|

Or one line stating there is no joke, and why the reel does not need one.

### 8. `## Sources`

Concept item ids, fact-check item ids and opened URLs exactly as read. For the optional mechanism
stage: two independent sources per mechanism, named.

### 9. `## Claims deliberately not made`

The tempting claims the story avoids, and why (conditional numbers, a second mechanism, a product
recommendation, a guarantee). This section is how a later reviewer proves restraint was deliberate.

### 10. `## Word count and runtime`

Counted with a script (never guessed): spoken lines, words, estimated runtime at the pack's rate.

### 11. `## Self-check`

Answer each question from the SKILL's self-check with quoted evidence, not adjectives.

## Rules the gate enforces

- `S4b` must answer **who is talking, where they are, what already happened, what the viewer learns,
  and why that matters** from the prose alone. A missing or wrong answer is a `REVISE` back to `S4a`.
- The comprehension model must differ from the story writer (the runner enforces it).
- `S4` may shorten and cut the story into lines; it may not add a new situation, a new mechanism, or a
  new fact. A script that needs one is a story defect routed back to `S4a`.
