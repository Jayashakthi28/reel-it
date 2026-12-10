# Lessons (core, generic): regression-eval

Generic craft lessons for `S17 regression-eval`.

- Never pass expected verdicts or `note` provenance to the agent under test; evaluate blind on the raw input file (2026-12-09, eval harness design).
- A `known-bad` case that flips to `PASS` — or fails for an unrelated reason while missing `fail_on` — blocks promotion (2026-12-09, eval harness design).
- Core lessons must clear every installed pack's golden set so one channel's fix cannot silently degrade another channel (2026-12-09, channel-pack design).
