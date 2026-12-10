---
description: "User control: append a trusted reference source to the active channel pack's domain.yaml whitelist."
argument-hint: "<url-or-domain> [--tier <tier-id>] [--pack <pack>] [--note <reason>]"
---

Add a trusted source to the project's active channel pack (`packs/<pack>/domain.yaml` or `${user_config.channel_pack}/domain.yaml`):

1. Resolve the active pack directory in the user's project (`${CLAUDE_PROJECT_DIR}`). Never modify bundled plugin files inside `${CLAUDE_PLUGIN_ROOT}`.
2. Read `domain.yaml` (`source_whitelist.tiers`).
3. Validate the source is an authoritative institutional, peer-reviewed, or documented context source (never add unverified social posts or random blogs to high-trust tiers; confirm tier placement with the user if unclear).
4. Append the new source entry cleanly under the requested tier in `domain.yaml` while preserving all existing comments and formatting.
5. Print the added entry and remind the user that `S1 scout` and `S2 fact-checker` will use it on the next batch.
