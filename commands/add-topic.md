---
description: "User control: add a topic or priority brief to the active channel pack's domain.yaml and/or next batch brief."
argument-hint: "<topic-title> [--area <topic_area_id>] [--pack <pack>] [--notes <context>]"
---

Add a topic to the project's active channel pack (`packs/<pack>/` or `${user_config.channel_pack}`):

1. Resolve the active pack directory in the user's project (`${CLAUDE_PROJECT_DIR}`).
2. Read `domain.yaml` (`topic_areas` and `claims_policy`) and `catalog.json` (check whether the topic was already covered recently).
3. Add the topic to the matching `topic_areas[].examples` (or create a new `topic_areas` entry if needed) in `domain.yaml`, and optionally append it to `content/<pack>/knowledge/next-batch-brief.md` with date `YYYY-MM-DD`.
4. Confirm the updated `domain.yaml` entry and note how to start a discovery batch (`S1 scout`).
