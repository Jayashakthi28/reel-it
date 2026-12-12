# Rubric: caption pick (S12c)

The writer drafts 3 variants (different hook angles, same anatomy) and runs the deterministic checker on each. A **different model** then scores the checker-passing variants below and picks one. The writer's scores are a run record only — generator ≠ reviewer, as everywhere in the pipeline (`config/agents.yaml` stage `caption-writer`).

Score each criterion 1–10 (3 = weak, 6 = acceptable, 9 = strong). Record all scores, the pick, and the spoken ask's id/name in `reviews/caption-writer.json` (schema: `contract-caption.md`).

## Criteria

### Hook strength (`hook_strength`)
| Score | Anchor |
|---|---|
| 3 | Greeting, topic label, or hashtag-first opener; nothing lost if the reader keeps scrolling. |
| 6 | States the topic with one concrete object/action; learn-new fact visible but buried late in the line. |
| 9 | Learn-new fact (or its object/number/action) lands in the first ~55 chars; scrolling past feels like missing something. |

### Clarity (`clarity`)
| Score | Anchor |
|---|---|
| 3 | Needs the video playing to parse; pronouns without referents; recap order scrambles claim/why/do. |
| 6 | Understandable cold, with one vague line. |
| 9 | A cold reader can retell the mechanism after one read; each recap line carries its why. |

### Honesty vs the reel (`honesty_vs_reel`)
| Score | Anchor |
|---|---|
| 3 | Hook promises a payoff, number, or certainty the reel/fact-check doesn't contain. |
| 6 | Every claim is supported; one line overstates by a shade ("stops" where the reel says "slows"). |
| 9 | Every claim traces to broadcast-safe fact-check wording; hook payoff is in the reel. |

### Plain words (`plain_words`)
| Score | Anchor |
|---|---|
| 3 | Textbook or `never_use` phrasing survives (checker failures can't reach here — this scores the near misses). |
| 6 | Mostly pack `everyday` words; one unexplained technical term. |
| 9 | Spoken, plain register throughout; any technical term follows its gloss. |

### Ask discipline (`ask_discipline`)
| Score | Anchor |
|---|---|
| 3 | Repeats/paraphrases the spoken ask, stacks two CTAs, or has no caption CTA. |
| 6 | Exactly one caption CTA and no spoken-ask repeat; the optional question slightly duplicates it. |
| 9 | One pack follow/save CTA verbatim; spoken ask absent; optional question (if any) is genuine and distinct. |

### Hashtag quality (`hashtag_quality`)
| Score | Anchor |
|---|---|
| 3 | Generic/bait tags, duplicates, or tags unrelated to this reel (checker catches format/bans; this scores relevance). |
| 6 | Relevant but padded to the cap. |
| 9 | 3–8 tags, each naming this topic/mechanism or the pack pool, pack `always_include` present, nothing wasted. |

### Length fit (`length_fit`)
| Score | Anchor |
|---|---|
| 3 | Transcript-length wall of text, or so clipped the why is gone. |
| 6 | Readable; one recap line runs long. |
| 9 | Hook within the platform limit with the punch front-loaded, 2–4 tight body lines, total comfortably inside the pack budget. |

### Platform fit (`platform_fit`)
| Score | Anchor |
|---|---|
| 3 | The same text pasted into both boxes, or a first line that ignores the platform's fold/search behaviour. |
| 6 | Two texts, but one still reads like the other platform (e.g. a hashtag-led YouTube opener). |
| 9 | Instagram opens for the thumb; YouTube opens with the object and the words a viewer would search, `#Shorts` present, and neither repeats the other's opening. |

## Blocking defects (variant cannot be picked at any score)

- Fails `check_caption.py` on either platform (length, hook length, hashtag
  count/format/ban list, missing `#Shorts`, banned words, missing
  pack-required line, emoji cap).
- Any claim not in `fact-check.md` broadcast-safe wording, including unsourced numbers.
- Hook payoff absent from the reel (clickbait).
- Spoken ask repeated or paraphrased; more than one caption CTA line per platform.
- Required sources/disclosure/sign-off line missing or reworded.
- One platform's text pasted into the other (identical first line and body).

## Pick rule

- Highest total (max 80). Ties break on `honesty_vs_reel`, then `clarity`,
  then `hook_strength`.
- If the best total is **< 42** (average below acceptable) or the best variant carries a blocking defect, return exact `line_fixes[]` to the writer for a rewrite round (max 2), then re-score. After round 2, escalate to human review (S13) with the best variant and open defects recorded — never auto-publish a below-threshold caption.
- The reviewer never edits variants directly; fixes route back to the writer with exact replacement text, as in every other stage.
