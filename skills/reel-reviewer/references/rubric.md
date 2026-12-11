# Rubric: Reel Reviewer rubric (S12)

Score every pass 1–10 (3 = weak, 6 = acceptable, 9 = strong) and record in `reel-review.json`. Model must differ from `script-writer`, `scene-director`, and `voice-producer` (`config/agents.yaml`).

## Criteria

### Visual pass (`visual`)
| Score | Anchor |
|---|---|
| 3 | Frames contradict narration, missing props, clipped text, or speaker flicker. |
| 6 | One minor non-blocking framing issue; rest clean and on-style. |
| 9 | Every frame matches narration; all named props visible; pack style consistent; speaker transitions clean. |

### Watch-through & pacing (`watch_through`)
| Score | Anchor |
|---|---|
| 3 | Dead air holes, mid-sentence audio cuts, lost ending, or rushed speech. |
| 6 | Minor pacing sag; payoff and ending land cleanly. |
| 9 | Natural conversational rhythm; bed fills gaps; clear ending and post-payoff ask. |

#### Pacing measurements (`tools/measure/pacing.py`)

Apply the thresholds the pack's `acceptance:` block declares. When a pack declares none, these are
fallback bands (generic, not derived from any one channel's accepted reels) and the review must say
they are fallbacks:

| # | Measurement | Fallback threshold |
|---|---|---|
| PM-1 | Speech/audio fill share | `>= 85%` of runtime |
| PM-2 | Longest unlisted pause | None `> 1.2 s` |
| PM-3 | Designed holds | At most ONE per reel, `<= 2 s`, after a landing line or punch |
| PM-4 | New visible element | At least one every `6 s` |
| PM-5 | Distinct setups | At least 2 real place changes per reel; each new taught fact gets one |

*Two-sided rule:* a rushed take fails too. Fix low speech fill by carrying the bed through turn gaps and varying visuals — never by enabling audio speed-up or shrinking natural turn gaps.

### Mechanical reports (`mechanical`)
| Score | Anchor |
|---|---|
| 3 | A gate failed and was shipped anyway, or gate reports are missing. |
| 6 | Gates pass with routed non-blocking warnings. |
| 9 | All supplied gates pass cleanly. |

## Blocking defects

- Picture contradicts narration at any frame.
- Named object missing from screen at its spoken moment.
- Audio discontinuity inside a sentence (level jump, click, clipped onset/tail, artificial pause mid-sentence).
- Hard visual cut inside a speaker's continuous line.
- On-screen text clipped or overlapping cast/props.
- Any `PM-1`..`PM-5` miss, failed `RA-1`..`RA-15` check, or missing/duplicate/pre-payoff ask.
