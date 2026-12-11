# Rubric: Engagement rubric (S5)

Score every criterion 1–10 (3 = weak, 6 = acceptable, 9 = strong) and record in `reviews/review-engagement.json`. Model must differ from `script-writer` (`config/agents.yaml`).

## Criteria

### 3-second hook (`hook`)
| Score | Anchor |
|---|---|
| 3 | Greeting, logo, or claim-only opening before anything concrete is on screen. |
| 6 | Concrete object present, but no number and no action in progress. |
| 9 | First frame is a concrete object WITH a number or an action already in progress; visual + spoken + text by 1.5 s. |

### First visible payoff (`first_payoff`)
| Score | Anchor |
|---|---|
| 3 | No visible payoff in the first 15 s, or only a verbal denial. |
| 6 | Picture changes as decoration or promise rather than a real payoff. |
| 9 | One visible payoff lands by 15 s and answers part of the hook. |

### Retention / no dead spots (`retention`)
| Score | Anchor |
|---|---|
| 3 | Repeated point or flat stretch where viewers scroll away. |
| 6 | Mostly moves, with one sagging beat. |
| 9 | Every beat escalates or teaches; callbacks/re-hooks land before attention drops. |

### One turn and words per idea (`fact_density`)
| Score | Anchor |
|---|---|
| 3 | Several independent mechanisms, or a routine recommended before the turn explains it; fact lines run well over 25 words, padded with reaction-only lines. |
| 6 | One turn exists but a second mechanism competes with it, or one fact line sprawls / two filler reactions remain. |
| 9 | One non-obvious mechanism per reel carries the turn, every other teaching line is the routine it implies, and every fact line (`claim -> why -> what to do`) is <= 25 words. |

### Fun / humour in register (`fun`)
| Score | Anchor |
|---|---|
| 3 | No humour, or gags break register/character. |
| 6 | Jokes interrupt teaching rather than riding the beats. |
| 9 | Format humour lands on facts in character register. |

### Payoff (`payoff`)
| Score | Anchor |
|---|---|
| 3 | Emotional close only; the mechanism is not repeatable. |
| 6 | Facts earlier, ending only restates topic. |
| 9 | Viewer can state the rule(s) and why; ending lands the final payoff clearly. |

### Learn-new test (`learn_new`)
| Score | Anchor |
|---|---|
| 3 | Common knowledge most viewers already know, or practice with no mechanism. |
| 6 | Non-obvious point, but mechanism is thin or multi-sentence. |
| 9 | One non-obvious fact WITH its mechanism in one plain sentence. |

### Save / share reason (`save_share`)
| Score | Anchor |
|---|---|
| 3 | None stated or imaginable. |
| 6 | Rule exists but is not framed as keepable/shareable. |
| 9 | Concrete rule/checklist/demo a viewer saves or sends to a specific person. |

### One ask, after the payoff (`single_ask`)
| Score | Anchor |
|---|---|
| 3 | Zero asks, >= 2 asks, ask before payoff, or follow ask inside the reel. |
| 6 | One post-payoff ask, but generic and untied to the reel's value. |
| 9 | Exactly 1 in-character ask after the payoff and >= 0.5 s hold (comment, save, or named-person share). Zero follow asks in the reel. |

### Ending lands (`landed_ending`)
| Score | Anchor |
|---|---|
| 3 | Hard stop after last fact, or unsetup credit-grab ending. |
| 6 | Takeaway present, missing running-phrase button or warm close. |
| 9 | Three beats (takeaway, button, warm close/hook callback) >= 8 s; single ask speaks only after payoff hold. |

### No padding (`no_padding`)
| Score | Anchor |
|---|---|
| 3 | Repeated points or length-target filler. |
| 6 | One soft cuttable line. |
| 9 | Every line earns its runtime. |

### Human, not AI (`no_ai_tells`)
| Score | Anchor |
|---|---|
| 3 | Textbook Q&A, symmetric lists, uniform hedges/openers, zero interruptions. |
| 6 | One minor tell without breaking flow. |
| 9 | Natural rhythm, varied openers, real concrete detail, clears pack `ai-tells`. |

### Address forms (`address_forms`)
| Score | Anchor |
|---|---|
| 3 | Multiple address-register errors vs character cards. |
| 6 | One borderline line. |
| 9 | Zero address-register violations. |

### Jokes (`joke_landing`)
| Score | Anchor |
|---|---|
| 3 | Unexplainable in one sentence. |
| 6 | Explainable, missing on-screen setup. |
| 9 | On-screen setup, punch within 1–2 lines, one-sentence explanation. |

## Engagement checks (`E1`–`E7`)

| # | Check | Pass condition |
|---|---|---|
| E1 | First visible payoff | Visible action/change by 15 s (not a denial/promise). |
| E2 | One turn | Exactly one non-obvious mechanism (the turn); other teaching lines are the routine it implies, none independent. |
| E3 | Words per idea | Each fact line (`claim -> why -> do`) <= 25 words; zero reaction-only lines. |
| E4 | Running phrase | One running phrase named with setup/punch; no consecutive-reel ending repeat. |
| E5 | The ask | Exactly 1 ask after payoff + >= 0.5 s hold; zero follow asks in reel. |
| E6 | Learn-new | Non-obvious one-sentence takeaway with mechanism. |
| E7 | Show, then name | Plain description before character names any technical term + one-line gloss. |

## PASS thresholds

`PASS` requires: `hook >= 7`, `first_payoff >= 7`, `retention >= 7`, `fact_density >= 7`, `payoff >= 7`, `learn_new >= 7`, `single_ask >= 7`, `landed_ending >= 7`, `no_padding >= 7`, `no_ai_tells >= 7`, `address_forms >= 7`, `joke_landing >= 6`, and no criterion below 5.
