# Golden Regression Pass Rules (`S17`)

## Case schema (`packs/<pack>/golden/cases.yaml`)

```yaml
pack: <pack>
cases:
  - id: kg-example
    kind: known-good
    input: packs/<pack>/golden/inputs/kg-example.md
    agent: review-listener
    expect:
      verdict: PASS
      min_scores: { understanding: 8, interest: 8, usefulness: 7, new_facts: 2 }
  - id: kb-example
    kind: known-bad
    input: packs/<pack>/golden/inputs/kb-example.md
    agent: review-listener
    expect:
      verdict: FAIL
      fail_on: never_use
```

## Scope coverage

- `scope: pack` or `character` -> runs against the active pack's `golden/cases.yaml`.
- `scope: core` -> runs against **every** pack in `packs/*/golden/cases.yaml`.

## Promotion guard (`promote.ts`)

`promote.ts` refuses execution unless:
1. `regress-<id>.json` exists and has `"allGreen": true`.
2. `--approved-by "<name>"` is non-empty.
3. The proposal passes `validateProposal` and its `add` line is not already present (or `remove` line exists verbatim).
