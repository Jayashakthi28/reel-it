# Contract: knowledge nuggets (S1 → S2)

**Producer:** `skills/scout/SKILL.md` · **Consumer:** `skills/fact-checker/SKILL.md`
**Artifact:** `content/<pack>/knowledge/<batch>/nuggets.md`

A discovery batch is the raw material for many reels. Every nugget must be checkable: a precise claim, its mechanism, and sources actually opened.

## Batch header

- Batch id, domain slice, season/window (from the pack's `domain.yaml`), date (`YYYY-MM-DD`)
- Sources-opened count; scout model (for grading)

## Per-nugget fields (stable id `nugget-NN`)

| Field | Rule |
|---|---|
| Title | Short spoken-friendly title + one-line hook question in the pack's spoken register (`language.yaml`) |
| Claim | What is true, stated precisely. One claim per nugget. |
| Why it works | The mechanism (`cause -> effect`). The most important field — this is what a viewer repeats afterwards. |
| How | Concrete steps a viewer could follow; quantities/timing/cost only where an opened source gives them. |
| Wow 1–5 | One line of reasoning (*"would the target viewer say I didn't know that?"*). |
| Usefulness 1–5 | One line of reasoning; is there an action the viewer can take? |
| Visual idea | What could be shown: objects, before/after, simple demonstration. |
| Sources | >= 1 (preferably 2) from the pack's source whitelist; URLs actually opened. Tradition-only -> label `TRADITIONAL, LIMITED EVIDENCE` and state what is/isn't proven. |
| Safety/claims note | Anything that must not be overclaimed; any claim type the pack policy prohibits. |

## Closing section

`Top 5 for reels` — the five nuggets with the best `wow × usefulness × visual` potential, one paragraph angle each.

## Example

```markdown
### nugget-07 — "Why does X sink/float/change colour?"
- Hook (pack register): "<one-line question in the pack's spoken register>"
- Claim: <precise claim>
- Why it works: <mechanism, cause -> effect>
- How: <steps; quantities only from source>
- Wow: 4 — <reason> · Usefulness: 5 — <reason>
- Visual idea: <split-screen before/after + magnified detail>
- Sources: <url-1 opened>, <url-2 opened>
- Safety/claims note: <what not to promise>
```
