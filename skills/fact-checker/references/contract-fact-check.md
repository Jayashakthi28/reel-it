# Contract: fact-check (S2 → S3/S4)

**Producer:** `skills/fact-checker/SKILL.md` · **Consumers:** `concept-lead` (S3), `script-writer` (S4), `review-fact-compliance` (S5)
**Artifact:** `content/<pack>/knowledge/<batch>/fact-check.md`

The fact-checker's output is the **only** wording downstream stages may state as fact. Writers never paraphrase a claim into a stronger form.

## Verdicts

| Verdict | Meaning | Downstream may… |
|---|---|---|
| `VERIFIED` | Every specific claim supported by an opened source | Use the broadcast-safe wording |
| `FIX` | Usable only with the stated corrections | Use the corrected broadcast-safe wording; never the original |
| `TRADITIONAL` | Folk/traditional practice, limited evidence | Present it only with the honest evidence framing in the item |
| `REJECT` | Wrong or unsupported | Never use it. No wording rescues it. |

## Required structure

1. **Summary table first:** nugget id, title, verdict, one-line reason (one row per nugget checked).
2. **Per-nugget detail:** verdict · what was confirmed/corrected (mechanism, numbers, quantities, names, costs) · broadcast-safe wording where applicable · `Do not say:` list for `FIX` items · evidence note for `TRADITIONAL` · safety flags · source URLs actually opened (1–2 best).
3. **Counts by verdict** at the end.

## Broadcast-safe wording rules

- 2–4 plain, sayable sentences: claim + mechanism + conditions/caveats.
- No unsourced numbers. A number travels only with its source and its conditions.
- No claim type prohibited by the pack's `domain.yaml` claims policy.
- Safety limits (dose, timing, temperature, who must not do it, when to seek a professional) are part of the wording, not footnotes.

## Example

```markdown
| nugget-07 | <title> | FIX | Mechanism right; the percentage had no visible source |

### nugget-07 — FIX
- Problem: <what was wrong, with the corrected value/wording>
- Broadcast-safe: "<2-4 plain sentences the script may say>"
- Do not say: "<the forbidden phrasing>"
- Safety: <flag or "none">
- Sources opened: <url-1>, <url-2>
```
