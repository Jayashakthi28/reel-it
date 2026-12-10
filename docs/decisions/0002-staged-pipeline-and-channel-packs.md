# 0002 — Staged content pipeline with review gates, a learning loop, and reusable channel packs

- **Status:** Accepted
- **Date:** 2026-12-09
- **Deciders:** project owner (approved), coordinator (draft)
- **Refines:** 0001 (agentic reel framework: role agents, channel packs, self-improvement, routing, cost ledger)

## Context

Production requires an end-to-end flow: content discovery → verification & filtering (one batch feeds many reels) → concept selection → prose-first script → multi-angle script review (comprehension, facts, engagement, continuity) → revision or drop → scenes → missing props → voice direction → voice synthesis → sound mix → video render → final multimodal reel review → feedback distillation and regression testing. Every step must be gated, generations must maintain continuity with earlier content, and the framework itself must be open source and reusable for any channel, language, cast, or domain.

## Decision

1. **Adopt the staged pipeline (S0–S17).** Each stage is a role skill with file artifacts between stages, a `review.json` per stage, and a gate per stage. Generators never review their own work. Mechanical checks are code.
2. **Context continuity** comes through a per-pack `world-state.md`, a `catalog.json`, and scoped `lessons.md` files. All three are passed to concept, script, and review stages.
3. **Gated learning loop:** the distiller (`S16`) proposes scoped lessons (`core` / `pack` / `character`); regression eval (`S17`) runs on the golden sets of installed packs (`core` proposals test against all installed packs); a human approver promotes passing proposals; lessons are versioned in git.
4. **Core vs. channel pack:** nothing channel-specific lives in core. Characters, language and register, domain and sources, formats in use, theme, sound, golden set, catalog, and world state live in `packs/<channel>/`. A second, distinct example pack must build and review cleanly with zero core changes.
5. **Models are configured per stage** in `config/agents.yaml` through a provider-neutral adapter, enforcing `reviewer_model !== generator_model`.

## Consequences

- **Positive:** a new channel or character is a data change, not a code change. Channel taste and generic craft improve separately. Every reel passes the same editorial and mechanical gates.
- **Negative:** more structure to maintain; every core skill must be written against pack placeholders rather than concrete channel examples.

## Links

- `docs/architecture.md`
- `docs/packs.md`
- `docs/gates.md`
- `docs/learning-loop.md`
