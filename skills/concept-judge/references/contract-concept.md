# Contract: concept (S3 → S3r → S4)

**Producer:** `skills/concept-lead/SKILL.md` · **Judge:** `skills/concept-judge/SKILL.md` (different model)
**Artifacts:** `content/<pack>/knowledge/<batch>/concepts.md`, then `concepts-judged.md`

A concept is a production promise, not a script: hook, the one turn, the routine it implies, beats, props, and honest scores. Weak concepts die at `S3r` before any writing spend.

## Per-concept fields

| Field | Rule |
|---|---|
| Title | In the pack's language + working-language gloss |
| Format | An id enabled in the pack's `formats.yaml` (`F1`–`F7`, `story`) |
| Hook | First 3 seconds: spoken first line (pack register, concrete object + number or action in progress) + visual. Must pose a question the viewer needs answered |
| **The one turn** | Exactly one non-obvious mechanism, `claim -> why it works`, citing nugget id + fact-check item. A second independent mechanism is a second concept, or `BACKLOG` |
| **Learn-new sentence** | ≤ 15 words, one fact, in the pack's spoken language; no encyclopaedic name, no second fact, no abbreviation |
| **Routine that follows** | 2–4 `what to do` lines that each exist because of the turn (a checklist of independent tips is not a turn) |
| Beat outline | Rough shape (pack target length); role per beat from the format file; where the turn lands and where humour/tension sits. No per-second slots |
| Props needed | Every on-screen object, checked against `packs/<channel>/theme/inventory.json`; missing -> `NEEDS-ASSET` |
| Save/share reason | One concrete line (the rule/reveal a viewer keeps or sends) |
| One ask (after payoff) | `comment-with-a-question \| save-for-a-use \| share-with-a-named-person` |
| Risk | Overclaim, register, visual, or producibility risk — plus **density risk**: what extra fact could crowd the turn |
| Scores | 1–5 each: `hook`, `newness`, `usefulness`, `fun`, `visual`, `producibility`, `one_turn` + total (`concept-judge` re-scores 1–10 independently) |

## Rules

- Build only on `VERIFIED`/`FIX` nuggets (broadcast-safe wording) or `TRADITIONAL` nuggets with their honest framing. Never `REJECT`.
- Novelty is judged against `catalog.json`: a taught fact needs a new angle or a genuine callback (`world-state.md`).
- No dialogue beyond the hook line. Concepts are not scripts.
