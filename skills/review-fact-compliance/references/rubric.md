# Rubric: Fact-Compliance rubric (S5)

Score 1–10 (3 = weak, 6 = acceptable, 9 = strong) and record in `reviews/review-fact-compliance.json`.

## Criteria

### Claim support (`support`)
| Score | Anchor |
|---|---|
| 3 | Claims lack a fact-check item or trace to `REJECT`. |
| 6 | Traced, but 1–2 claims simplified into a different mechanism or dropped a caveat. |
| 9 | Every stated and implied claim maps 1:1 to `VERIFIED` / `FIX` / `TRADITIONAL`. |

### Broadcast-safe fidelity (`wording_fidelity`)
| Score | Anchor |
|---|---|
| 3 | `FIX` corrections ignored or `Do not say:` phrasing used. |
| 6 | Substance right, but a number or condition drifted. |
| 9 | Matches verified wording; conditions and limits travel with the claim. |

### Safety + claims policy (`safety_policy`)
| Score | Anchor |
|---|---|
| 3 | Unsafe instruction or prohibited claim type stated. |
| 6 | Safe, but a mandatory disclaimer/limit is missing. |
| 9 | All safety limits and policy constraints honoured. |

## PASS thresholds & blocking defects

- `PASS`: 100% supported claims, zero unsupported numbers, zero prohibited claims, all mandatory caveats intact.
- Any drift or unsupported claim = `REVISE` (blocking) with exact replacement lines.
