# Rubric: Listener rubric (S5)

Score every criterion 1–10 against the anchors below (3 = weak, 6 = acceptable, 9 = strong). Record scores, verdict, and evidence in `reviews/review-listener.json`. Model must differ from `script-writer` (`config/agents.yaml`).

## Criteria

### Understanding on one hearing (`understanding`)
| Score | Anchor |
|---|---|
| 3 | Retelling is a vague topic phrase; who/where/when unclear. |
| 6 | Gets who + what happened, but want, turn, or ending is vague or guessed. |
| 9 | 3–5 sentence retelling matches Intended understanding on all 5 bullets; zero who/where/when confusions. |

### Interest to the end (`interest`)
| Score | Anchor |
|---|---|
| 3 | Dead spots quoted; ending adds nothing; viewer would scroll mid-reel. |
| 6 | Mostly holds, with one flat stretch or soft ending. |
| 9 | Curiosity/escalation holds; payoff lands and ending resolves meaningfully. |

### Usefulness (`usefulness`)
| Score | Anchor |
|---|---|
| 3 | No mechanism, or a mechanism with no action a viewer could take; nothing repeatable. |
| 6 | A turn exists, but the routine that follows from it is missing or vague. |
| 9 | One mechanism and the routine it implies, each step repeatable as `claim -> why -> what to do`. |

### One-turn discipline (`one_turn`)
| Score | Anchor |
|---|---|
| 3 | A list of independent tips; the viewer learns several unrelated things. |
| 6 | One mechanism, but a second independent fact competes with it for memory. |
| 9 | Exactly one non-obvious mechanism carries the reel; every other line is the routine it implies. |

### Learn-new test (`learn_new`)
Write the ONE sentence a viewer would tell a friend (*"I didn't know that ___"*), then score it:
| Score | Anchor |
|---|---|
| 3 | Common knowledge most target viewers already know (naive), or a practice with no mechanism. |
| 6 | Non-obvious point, but mechanism is thin or needs multiple sentences. |
| 9 | One non-obvious fact WITH its mechanism, retold in one plain sentence. |

### Register fidelity (`register`)
| Score | Anchor |
|---|---|
| 3 | Multiple formal/written-register lines; sounds read-aloud. |
| 6 | One borderline line acceptable in context. |
| 9 | Every line matches `packs/<channel>/language.yaml` spoken register. |

### Plain words (`plain_words`)
Channel-neutral: lists live in `packs/<channel>/language.yaml#plain_words`.
| Score | Anchor |
|---|---|
| 3 | Blocked `never_use` word spoken, or unexplained abbreviation / technical loanword. |
| 6 | One borderline content word outside `everyday` left without plain replacement or same-line gloss. |
| 9 | Every content word outside `everyday` has a plain replacement or same-line `gloss_once` explanation after showing; zero `never_use` words. |

### Jokes land (`joke_landing`)
| Score | Anchor |
|---|---|
| 3 | Unexplainable in one sentence, or setup missing from this reel. |
| 6 | Explainable, but caught only on re-reading or weak setup. |
| 9 | On-screen setup, punch within 1–2 lines, one-sentence explanation, caught on first hearing. |

## Viewer-gate checks (`a`–`o`)

Record `PASS`/`FAIL` with quoted evidence for each:

| # | Check | Pass condition |
|---|---|---|
| a | Hook | Concrete object with a number or action already in progress; scroll-stopping in 1.5 s (visual + spoken + text). No greeting, logo, or claim-only hook. |
| b | Retelling | 3–5 sentence blind retelling of who, want, problem, turn, ending. |
| c | Line clarity | Zero lines unclear on first hearing or dependent on guessing the previous line. |
| d | Repetition | Every teaching point listed with line numbers; zero repeated teaching points (except final takeaway). |
| e | Padding | Zero lines cuttable without loss. |
| f | Jokes | Setup line, punch line, gap (<= 2 lines), one-sentence explanation, caught on first hearing. |
| g | Human or AI | Zero AI-tell violations against `packs/<channel>/ai-tells.md` / humanize rules. |
| h | Address | Zero address-register violations against pack character cards. |
| i | Register | Zero formal/written-register lines against `language.yaml#banned_forms`. |
| j | Learning | One non-obvious mechanism stated with its why; zero practices shown without their reason (the routine must follow from the turn, not from a second mechanism). |
| k | Engagement | Exactly 1 spoken ask, placed after the payoff and >= 0.5 s hold; zero follow asks inside the reel. |
| l | Ending | Three-beat ending (takeaway, button, warm close/callback) rather than abrupt stop. |
| m | Scores | 1–10 with reasons for understanding, interest, usefulness, jokes. |
| n | Plain words | List every content word outside `plain_words.everyday`; verify plain replacement (`never_use`) or same-line gloss (`gloss_once`). Any unexplained abbreviation/loanword or `never_use` hit is blocking. |
| o | Learn-new | One *"I didn't know that …"* sentence with mechanism; fail if naive or missing why. |

## PASS thresholds & blocking defects

`PASS` requires **all** of: 5/5 `MATCH` on Intended understanding · `understanding >= 8` · `interest >= 8` · `usefulness >= 7` · `one_turn >= 7` · `joke_landing >= 6` · `register >= 7` · `plain_words >= 9` · `learn_new >= 7` · hook `PASS` · zero repeated teaching points · zero address/register violations · zero unexplained practices · all jokes explainable · exactly 1 post-payoff ask (no follow ask) · three-beat ending · zero AI-tells/padding lines.

Any miss = `REVISE` (<= 3 rounds, exact spoken-register line rewrites) -> `DROP` if still failing after round 3.
