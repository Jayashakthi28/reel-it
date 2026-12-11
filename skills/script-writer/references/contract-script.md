# Contract: script (S4 → S5 → S6)

**Producer:** `skills/script-writer/SKILL.md` · **Reviewers:** S5 panel (all different models) · **Consumer:** `scene-director` (S6)
**Artifact:** `content/<pack>/reels/<reel-id>/script.md`

The script is cut from an **approved story** (`S4a` prose, `S4b` comprehension PASS): same situation,
same one turn, same routine. This stage is line craft — a change of story is a defect routed back to
`S4a`, never a silent rewrite. Downstream, the scene-director packages these lines **verbatim** into
`script.json` per `reel-script`.

## Mandatory sections, in this order

### 1. `## What the viewer learns`
The story's teaching units, unchanged in substance: **one** non-obvious mechanism (the turn) plus the
routine that follows from it. Each line: `claim -> why it works (the turn's mechanism) -> what to do`,
marked `NEW`/`KNOWN`, citing its fact-check item id. These are the only facts the reel may state, and
there is no fact count to hit — a reel with one strong turn and no second mechanism is the target shape.

### 2. `## Intended understanding`
`Who / Wants / Problem / Turn / Ending` bullets + one-line logline, copied from `story.md` (it was
written for the story and tested by `S4b`). The listener reviewer reads this only *after* its blind
retelling and compares against it — so it must describe what was actually written.

### 3. `## Story (spoken lines)`
- One line per utterance: `<speaker>: <line>`, where `<speaker>` is the character id/name from the pack's character cards (`formats.yaml`).
- Spoken register only, per `packs/<channel>/language.yaml`. Short natural sentences; technical terms explained in plain words first.
- Pause marker: ` … ` inside a line marks an intended beat (only at sentence/paragraph boundaries).
- Every practice shown states its reason in the same or the next line.

### 4. `## Translation`
Line-by-line translation into the pack's working language (`pack.yaml`), same speaker tags, same order (if working == spoken language, note that or keep aligned).

### 5. `## On-screen objects`
| Line | Speaker | Objects/actions named that must be visible | Status |
|---|---|---|---|
| 1 | `asker` | `<object, action>` | `present` / `NEEDS-ASSET` |

### 6. `## Beat timing`
| t (s) | Beat | Lines | Visual change |
|---|---|---|---|
| 0.0-2.9 | Hook | 1 | duo, push-in; burst at 0 s |

### 7. `## Joke ledger`
| # | Setup (line) | Punch (line) | One-sentence explanation |
|---|---|---|---|
| J1 | 5 | 6 | `<why it is funny, in one sentence>` |

### 8. `## Sources`
Fact-check item ids + opened URLs used, exactly as verified.

### 9. `## Word count and runtime`
Counted with a script (never guessed by eye) using the pack's `chars_per_sec` / speaking rate. Target from `formats.yaml`.

### 10. `## Self-check`
(a) What can a viewer *do* after watching? (b) Funniest line and why? (c) Any formal/written sentence? (d) Any practice shown without its why? (e) Weakest line rewritten? (f) Any removable line? (g) Every teaching point stated once? (h) Ending lands in three beats + 1 post-payoff ask?
