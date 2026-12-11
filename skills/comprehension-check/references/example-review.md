# Example reviews — the same story, failed and passed

Both reviews are of the short story below. The first reads the prose as a first-time listener and fails
it; the second is the rewritten prose and passes. Notice that nothing in the first review judges style.

## Story under test (prose section only)

> mira: The loaf is hard again.
> mira: I moved it to the fridge on Saturday, like the packet says.
> nana-rose: Cold is not always the answer.
> mira: Then I will buy a new one every day.

## Review 1 — REVISE

```jsonc
{
  "stage": "S4b",
  "artifact": "story.md",
  "reviewer_model": "<model>",
  "round": 1,
  "retelling": "Someone moved a loaf to the fridge and it went hard. Someone else says cold is not always the answer. The first speaker says they will buy a new loaf daily. I cannot tell why the loaf went hard, or what the second speaker is proposing (guess).",
  "answers": {
    "who_is_talking":        { "answer": "Two speakers, 'mira' and 'nana-rose'; their relation is not stated.", "evidence": "speaker tags only", "status": "match" },
    "where_they_are":        { "answer": "A kitchen is implied, but never said.", "evidence": "none", "status": "unknown" },
    "what_already_happened": { "answer": "The loaf was moved to the fridge on Saturday.", "evidence": "line 2", "status": "match" },
    "what_the_viewer_learns":{ "answer": "No mechanism is stated. I do not know why cold harmed the bread.", "evidence": "none", "status": "unknown" },
    "why_it_matters":        { "answer": "Only 'buy a new loaf every day', which is a joke, not a rule.", "evidence": "line 4", "status": "mismatch" }
  },
  "confusion_points": [
    { "line": 3, "quote": "Cold is not always the answer", "problem": "the answer to what? no mechanism follows", "severity": "blocking" },
    { "line": 1, "quote": "The loaf is hard again", "problem": "who is 'again' compared to? no earlier state", "severity": "non_blocking" }
  ],
  "scores": { "situation": 4, "turn": 1, "retellability": 3 },
  "verdict": "REVISE",
  "line_fixes": [
    { "line_ref": "line 1", "current": "mira: The loaf is hard again.", "replacement": "mira: I put the new loaf in the fridge yesterday, so it would last — and this morning it is hard.", "reason": "state the situation and what already happened in one line" },
    { "line_ref": "line 3", "current": "nana-rose: Cold is not always the answer.", "replacement": "nana-rose: It did not dry out. Cold makes the cooked starch lock back up hard — that is what stale is.", "reason": "land the one mechanism as the turn, with its why" }
  ],
  "defects": [],
  "summary": "The prose has a want (keep the loaf) but no place, no stated relationship and no mechanism: the second speaker's line points at a turn that never comes. A listener can retell the joke but not the lesson."
}
```

## Review 2 — PASS

After the fixes (and two more routine lines), the prose opens on a situation, states the wrong belief,
tests it, lands the mechanism, then shows the routine that follows.

```jsonc
{
  "stage": "S4b",
  "artifact": "story.md",
  "reviewer_model": "<model>",
  "round": 2,
  "retelling": "Mira put a new loaf in the fridge to keep it fresh. In the morning it is hard. Nana Rose says it did not dry out: fridge cold makes the cooked starch lock back up hard, which is what staleness is. She tells Mira to slice and freeze the rest and warm it in a dry pan, and Mira sends the tip to a friend who does the same thing.",
  "answers": {
    "who_is_talking":        { "answer": "Mira (confident, just moved in) and Nana Rose (cooks for the household); the address in line 2 establishes the relation.", "evidence": "line 2: 'And look at it this morning'", "status": "match" },
    "where_they_are":        { "answer": "A kitchen, morning, fridge door open, then the counter.", "evidence": "line 1: 'in the fridge yesterday'", "status": "match" },
    "what_already_happened": { "answer": "The loaf was bought and refrigerated the day before.", "evidence": "line 1", "status": "match" },
    "what_the_viewer_learns":{ "answer": "Fridge cold re-crystallises cooked starch, so bread stales faster in the fridge than on the counter.", "evidence": "line 6", "status": "match" },
    "why_it_matters":        { "answer": "Freeze the loaf instead, then refresh it in a dry pan — the opposite of the habit the story opens on.", "evidence": "line 8", "status": "match" }
  },
  "confusion_points": [],
  "scores": { "situation": 9, "turn": 9, "retellability": 9 },
  "verdict": "PASS",
  "line_fixes": [],
  "defects": [],
  "summary": "Every scene-setting question is answered by the prose itself and the mechanism is stated in everyday words on one line. A first-time listener can retell the situation, the turn and the routine."
}
```
