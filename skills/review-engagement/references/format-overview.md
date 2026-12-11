# Core format library

Generic beat structures written with **roles** — never character names. The active pack binds roles to characters in `packs/<channel>/formats.yaml`.

## Roles

| Role | Job in every format |
|---|---|
| `asker` | Voices the viewer's question or common belief |
| `expert` | Tests, explains the mechanism, states limits and the practical rule |
| `foil` | Confidently wrong; defends the belief or tries to cheat the test (often the same character as `asker`) |
| `narrator` | Optional framing voice; used sparingly only where the pack calls for it |

## Formats

| File | Name | One line |
|---|---|---|
| `format-f1-myth-collision.md` | Myth collision | A common belief is performed, challenged, tested, and replaced by a rule |
| `format-f2-side-by-side-experiment.md` | Side-by-side experiment | Two identical setups, one change, measured result first |
| `format-f3-tradition-decoder.md` | Tradition decoder | A remembered practice is decoded: real problem, mechanism, honest evidence, limits |
| `format-f4-mystery-quiz.md` | Mystery quiz | Strange scene, three plausible answers, each wrong answer teaches something |
| `format-f5-problem-to-hack.md` | Problem → hack | A visible failure, wrong obvious fix, real cause, working hack with limits |
| `format-f6-build-chain.md` | Build chain | One everyday object through 4–6 links; plain words before the name, last link is the payoff |
| `format-story-turn-two-hander.md` | Story-turn two-hander | Two people, one wrong belief, one test, one non-obvious mechanism (the turn), then the routine it implies |
| `format-story.md` | Story | Prose-first narrative: want, obstacle, escalation, turn, knowledge-rich payoff |

## Shared rules (all formats)

- Standalone reel by default; no series badge unless the pack's format entry asks for one.
- **One non-obvious mechanism per reel** (the turn), in broadcast-safe wording (`fact-check.md`). Every
  other teaching line is the routine that mechanism implies; there is no fact count to hit.
- Every practice shown states its reason in the same or the next line, and that reason is the turn.
- Every named object appears on screen at its moment.
- Beats are order and shape, not a schedule. Where a format file gives percentages, treat them as
  ceilings; never plan a reel by filling fact slots. Every spoken number must come from an opened source.
- Humour comes from the format's beats in the pack's spoken register — never imported gags that break character.
