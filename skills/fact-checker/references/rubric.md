# Rubric: Fact-Checker rubric (S2)

Score every criterion 1–10 against the anchors below (3 = weak, 6 = acceptable, 9 = strong). Record scores, verdict, and evidence in `reviews/fact-checker.json`. Any reviewer spot-audit must use a different model (`config/agents.yaml`).

## Criteria

### Claim-by-claim verification (`verification`)
| Score | Anchor |
|---|---|
| 3 | Verdict given without opening the cited sources. |
| 6 | Most claims checked; one number/mechanism taken on trust. |
| 9 | Every specific claim checked against an opened source; searches done where citations were thin. |

### Broadcast-safe wording quality (`wording`)
| Score | Anchor |
|---|---|
| 3 | Wording overclaims, uses unsayable jargon, or drops the caveat. |
| 6 | Accurate but caveated awkwardly; one condition missing. |
| 9 | 2–4 plain sentences, claim + mechanism + conditions, safe to say on air verbatim. |

### Safety + claims-policy flags (`safety`)
| Score | Anchor |
|---|---|
| 3 | Safety/prohibited-claim risks missed. |
| 6 | Risks noted but not tied to the exact line/procedure. |
| 9 | Every safety and policy risk flagged per nugget with the limiting wording supplied. |

## Blocking defects

- Citing a source that was not opened.
- Issuing broadcast-safe wording containing an unsourced number or a prohibited claim type.
- Passing a safety-critical quantity or procedure without flagging it.

## Evidence rule

Every score below 7 needs a quoted line or source URL as evidence. Fixes are exact rewrites, never general advice.
