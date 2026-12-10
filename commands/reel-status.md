---
description: "Show current pipeline state, stage verdicts, blocking defects, quota, and ledger for a reel."
argument-hint: "<reel-id> [--pack <pack>]"
---

Inspect the status of `<reel-id>`:

1. Run:
   ```bash
   node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/engine/pipeline/cli.ts" status "<reel-id>"
   ```
   (or read `content/<pack>/reels/<reel-id>/pipeline.json`, `reviews/*.json`, `comprehension.md`, and `reel-review.json` directly if the CLI state file is not present).
2. Present a concise table showing:
   - Current stage and terminal/pending status
   - Each completed stage's `verdict`, `round`, and `reviewer_model`
   - Open `blocking` and `non_blocking` defects with their `owning_stage`
   - Recorded token/cost and TTS request counts from the ledger (never invent numbers)
   - Next recommended command (`/reel-it:run-reel <reel-id>` or fixing the owning stage).
