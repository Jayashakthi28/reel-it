---
description: "Run reel pipeline stages in order until the next gate or --until <stage>."
argument-hint: "<reel-id> [--pack <pack>] [--until <stage>]"
---

Advance `<reel-id>` through the `reel-it` pipeline:

1. Read `${CLAUDE_PLUGIN_ROOT}/skills/make-reel/SKILL.md` and `content/<pack>/reels/<reel-id>/pipeline.json` (or initialize if needed).
2. Enforce every gate and `generator != reviewer` (`config/agents.yaml` / `${CLAUDE_PLUGIN_ROOT}/config/agents.example.yaml`).
3. Execute stages either:
   - via the TypeScript runner:
     ```bash
     node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/engine/pipeline/cli.ts" run "<reel-id>" [--until "<stage>"]
     ```
   - or interactively by invoking each stage skill (`skills/<role>/SKILL.md`) and thin subagent (`agents/*.md`) in order until the target gate or `--until <stage>`.
4. On `S5 REVISE` or `S12` defects, route back to `owning_stage` (max 3 rounds at `S5`). A failed gate, missing outputs or a malformed reviewer file gets a bounded automatic fix round; only after the rounds are spent does the reel fail.
5. If a run stopped for something no retry can fix, resume it with `cli.ts retry <reel-id> [--from <stage>]` (keeps passed work), then `run` again.
6. Summarize completed stages, gate verdicts, any blocking defects, and the next action.
