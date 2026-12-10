---
description: "Create a new reel pipeline state from a topic or shortlisted concept using a channel pack."
argument-hint: "<pack> <reel-id> <concept-or-topic>"
---

Create a new reel in the user's project workspace (`${CLAUDE_PROJECT_DIR}`):

1. Read `${CLAUDE_PLUGIN_ROOT}/skills/make-reel/SKILL.md` to resolve the active channel pack (`packs/<pack>/` or `${user_config.channel_pack}`).
2. Validate `<reel-id>` is kebab-case (lowercase letters, digits, hyphens).
3. If the user gave a shortlisted concept file path (e.g. `content/<pack>/knowledge/<batch>/concepts-judged.md#C1`), initialize the reel state via:
   ```bash
   node --experimental-strip-types "${CLAUDE_PLUGIN_ROOT}/engine/pipeline/cli.ts" new "<pack>" "<reel-id>" "<concept-path>"
   ```
   If the user gave a raw topic instead of an existing concept, create `content/<pack>/knowledge/<batch>/brief.md` with that topic and run `S1 scout` -> `S2 fact-checker` -> `S3 concept-lead` -> `S3r concept-judge` first (never skip fact-checking).
4. Report the created reel state path (`content/<pack>/reels/<reel-id>/pipeline.json`) and the next pending stage.
