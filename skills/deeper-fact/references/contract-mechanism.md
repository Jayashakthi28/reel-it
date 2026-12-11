# Contract: mechanism (`S2b` → `S4a`)

**Producer:** `skills/deeper-fact/SKILL.md` · **Consumer:** `S4a story-writer` (the turn).

**Artifact:** `content/<pack>/reels/<reel-id>/mechanism.md`

A candidate mechanism is usable only when a viewer could repeat it, an editor could film it, and two
independent sources say it. Everything else is a note.

## Candidate block (one per mechanism)

```markdown
### M1 — <short name in the pack's spoken language>

- **Claim it corrects:** <the belief a normal viewer holds>
- **Mechanism (the why):** <plain-language why, 1-2 sentences, no jargon before its gloss>
- **Observable result:** <what changes, visibly>
- **Repeatable line:** <≤ 15 words, one fact, spoken register>
- **Sources (2, independent):**
  1. <author/institution> — <title> — <url opened> — "<quoted sentence>"
  2. <author/institution> — <title> — <url opened> — "<quoted sentence>"
- **Qualifier kept on air:** <"may" / "up to" / "in this species" / none>
- **Can be shown as:** <cutaway | before/after | measurement | none — and why>
- **Scores:** surprise _/5 · evidence _/5 · plainness _/5 · visual _/5 · safety _/5
```

## Sections required in `mechanism.md`

1. `## The concept's claim` — one sentence, as the viewer would say it.
2. `## Candidates` — one block per mechanism, best first, honest scores.
3. `## Recommendation` — the one candidate `S4a` should try to build the turn on, and why it beats the
   runner-up.
4. `## Claims this does not prove` — every place the sources stop short.
5. `## Numbers deliberately not aired` — conditional or context-bound numbers left out on purpose.

## Review record (`reviews/deeper-fact.json`)

The shared review schema, with `stage: "S2b"`, `artifact: "mechanism.md"`, scores per the five
dimensions of the recommended candidate, `verdict`, and `summary`. `defects[]` names any candidate that
failed the two-source rule instead of silently dropping it.

| Verdict | Condition |
|---|---|
| `PASS` | At least one candidate with two independent sources, a plain-language why, and a repeatable line. |
| `REVISE` | Sources exist but are not independent, or the plain line carries a second fact. |
| `DROP` | No candidate mechanism; the concept is a routine and the story should proceed without a turn (record why). |

## Hand-off

`S4a` reads `## Recommendation` first. It may pick a lower-ranked candidate when the recommended one
cannot be staged inside the pack's inventory, but it must say so in `## Claims deliberately not made`.
A mechanism whose sources are not in the pack's whitelist never reaches the story.
