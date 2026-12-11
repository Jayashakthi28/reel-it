# Rubric: Concept Judge rubric (S3r)

Score every criterion 1–10 against the anchors below (3 = weak, 6 = acceptable, 9 = strong). Record scores, verdict, and evidence in `reviews/concept-judge.json`. The judge model must differ from the `concept-lead` model (`config/agents.yaml`).

## Criteria

### Hook (first 3 seconds) (`hook`)
| Score | Anchor |
|---|---|
| 3 | A title, greeting, or topic with no question; viewer can scroll without losing anything. |
| 6 | A question is posed but generic; the visual restates the title. |
| 9 | Concrete object + number or action already in progress + a spoken question the viewer needs answered. |

### One turn (`one_turn`)
| Score | Anchor |
|---|---|
| 3 | Four or more independent fact units with no single surprise; the reel is a checklist. |
| 6 | A mechanism is named, but a second independent fact competes with it for the viewer's memory. |
| 9 | Exactly one non-obvious mechanism a viewer could repeat in ≤ 15 words, and every other line is the routine that follows from it. |

### Newness of facts (`newness`)
| Score | Anchor |
|---|---|
| 3 | Common knowledge, or a routine with no mechanism; viewer learns nothing repeatable. |
| 6 | One genuinely new unit, but the mechanism needs more than one sentence. |
| 9 | One non-obvious mechanism most viewers could repeat with its why after one hearing. |

### Usefulness (what to do) (`usefulness`)
| Score | Anchor |
|---|---|
| 3 | Interesting trivia; no action a viewer could take. |
| 6 | A usable step exists but is buried, or it does not follow from the turn. |
| 9 | Concrete do-this-differently routine, each step explained by the same mechanism; viewer can act without guessing. |

### Fun / tension (`fun`)
| Score | Anchor |
|---|---|
| 3 | Lecture outline with no humour, tension, or character conflict. |
| 6 | Gag potential exists, but beats do not use the foil/asker role. |
| 9 | Format humour sources (wrong confidence, cheat attempt, reveal, running gag) sit naturally in the beats. |

### Visual clarity (`visual`)
| Score | Anchor |
|---|---|
| 3 | Abstract claim; nothing to show except talking heads. |
| 6 | Showable objects exist, but the key mechanism has no visual. |
| 9 | Mechanism itself is drawable (before/after, cutaway, split-screen, close-up) with props named. |

### Producibility (`producibility`)
| Score | Anchor |
|---|---|
| 3 | Most props/backgrounds missing; heavy new art required. |
| 6 | Core props exist; 1–3 simple `NEEDS-ASSET` additions. |
| 9 | Ready with current inventory plus at most trivial additions. |

### Novelty vs catalog (`novelty_vs_catalog`)
| Score | Anchor |
|---|---|
| 3 | Repeats a taught fact from `catalog.json` with no new angle. |
| 6 | Adjacent to a prior reel with a distinct angle or genuine callback. |
| 9 | Fresh territory, or overlap turned into an explicit supported callback. |

### Season / timing fit (`season_fit`)
| Score | Anchor |
|---|---|
| 3 | Off-season: advice cannot be applied for months. |
| 6 | Usable soon; timing caveat needed. |
| 9 | Timely or year-round; window named in concept. |

## Thresholds

Nine criteria, 90 points total.

- **SHORTLIST:** total >= 63/90 AND no criterion < 4 AND `novelty_vs_catalog >= 6` AND `hook >= 7` AND `one_turn >= 7`.
- **BACKLOG:** total 45–62, or one fixable weakness with no blocking fail (a concept with no turn is BACKLOG, not DROP).
- **DROP:** total < 45, OR any criterion <= 2, OR built on `REJECT`/forbidden wording, OR `novelty_vs_catalog <= 3`.

## Blocking defects

- Uses a `REJECT` nugget or `Do not say:` wording.
- Repeats a `catalog.json` fact with no new angle and no callback.
- Missing 3-second hook (object+number/action + spoken question + visual).
- More than one independent mechanism, or a learn-new sentence over 15 words / carrying a second fact.
- A routine recommended before the turn explains why it works.
