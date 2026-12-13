# Model tryouts: rate unrated models off the reel path

A real reel must never be the first thing an untested model writes or reviews.
The `tryout` command gives candidate models **fixed practice tasks** in a
sandbox (`<content-root>/.state/tryouts/<date>-<stage>-<model>-<case>/`), never
under `content/reels/`, and scores them before they are trusted with a stage.

```bash
# one explicit candidate on one stage
cli.ts tryout --pack <pack> --stage S4a --model <provider/model> [--case <id>] [--judge <model>]

# the N most promising unrated/under-tried free models (router `models`/`stats`,
# best public-benchmark evidence first; contributor/training-data models allowed)
cli.ts tryout --pack <pack> --stage S4a --auto 4
cli.ts tryout --pack <pack> --auto 4 --max-trials 12     # rotates across stages, stops on quota errors
cli.ts tryout --pack <pack> --stage S4a --auto 2 --dry-run
```

## Scoring (two tiers)

1. **Mechanical gates** — every declared output exists and is non-empty, JSON
   outputs parse, review verdicts are PASS/REVISE/DROP, any per-file
   `limits` in the fixture manifest hold, and the stage's own shell gates run
   (unless the fixture sets `"gates": false`).
2. **Judge** — a *proven* model from a **different family** than the candidate
   (config `proven_models` for the stage, then the stage reviewer list, then
   the paid fallback; `--judge`/`judge_model` override) grades the candidate
   output against the stage rubric and a stored **reference output** from a
   proven model, 1–10 with reasons. A gate failure caps the score at 3; a
   known-bad practice case (`"bad": true`) that the candidate *passes* as a
   reviewer caps the score at 2.

Every trial is recorded in `<content-root>/insights/tryouts.jsonl` and
regenerated into `<content-root>/insights/model-tryouts.md` (per stage:
promoted / on trial / banned), and graded back to the router with
`feedback <model> --role <role> --score <n> --difficulty standard --note "tryout <stage>: …"`.
When the router CLI advertises `--stage`, the feedback also carries
`--stage <pack>:<stage>`; otherwise bans are kept locally (below).

## Bans and promotion

- **Banned for a stage** when a tryout scores ≤ 3, or mechanical gates fail
  twice for the same model+stage. Bans are written to
  `<content-root>/.state/tryout-bans.json` (`{"bans": {"<stage>": [{model, reason, …}]}}`),
  which `--auto` excludes and a pipeline adapter can read to filter its picks.
  Provider/quota errors are recorded as `provider-error`, never scored, and
  stop an `--auto` batch early. The same unscored treatment (`launch-error`)
  applies to a candidate launch that dies before writing any output — an
  instant death, a degraded provider function, a manual-launcher stop: that
  is a harness problem, not a quality verdict, so there is no judge, no
  score, no router feedback and no ban. A launch that fails *after* writing
  partial outputs is graded on what exists.
- **Promoted** after ≥ 3 scored runs (≥ 2 for lower-risk stages such as
  captions `S12c`, the mechanism hunt `S2b`, the cover brief, and the scout)
  with average ≥ 7 and no gate failures: the model is appended to that
  stage's `proven_models` list in the project's agents config (surgical
  append preserving comments; `--no-promote` disables). Creative/approval
  stages (`S4a`, `S4`, `S4b`, `S5`, `S6`, `S8`, `S12`) always need 3.

## Fixtures

A pack supplies practice inputs per stage (accepted inputs/outputs from
earlier passing reels make good fixtures):

```
packs/<pack>/tryouts/<stage>/manifest.json   # cases: inputs, reference, bad flag, limits
packs/<pack>/tryouts/<stage>/rubric.md       # optional judge rubric (else the skill rubric)
packs/<pack>/tryouts/<stage>/files/<case>/…  # the actual practice files
```

Panel stages try out one member at a time (the first agent, or `--agent`).
`"auto": false` in a manifest keeps a stage out of `--auto` rotation (for
example binary-output stages that need a full render toolchain).
