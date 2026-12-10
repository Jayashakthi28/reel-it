# 0005 — Framework name: reel-it

- **Status:** Accepted
- **Date:** 2026-12-10
- **Deciders:** project owner

## Context

The framework separates generic staged reel production (research, fact-checking, character-led scripting, review gates, scene direction, TTS, Remotion rendering, reel review, and learning loop) from channel-specific brand packs (`packs/<channel>/`). For open-source release under the MIT licence, the framework needs a public, channel-neutral name that describes making reels with agents without tying the core to any specific brand, language, or domain.

## Decision

1. The open-source framework is named **`reel-it`**, effective 2026-12-10.
2. All channel-specific identities, characters, languages, domains, and assets live solely inside channel packs (`packs/<channel>/`), never in the framework name or core code.

## Options considered

- **Keep a single channel's brand name for the framework.** Rejected: conflates the reusable core with one channel pack.
- **A long descriptive name** (e.g., "agentic reel framework"). Rejected: unwieldy in CLI commands, plugin manifests, and documentation.
- **`reel-it` (chosen).** Short, names both the artifact and the action, and stays neutral across channels, languages, and domains.

## Consequences

- Plugin manifests (`.claude-plugin/plugin.json`), slash commands (`/reel-it:*`), package names, and documentation all use `reel-it` consistently while channel packs remain pluggable data directories.
