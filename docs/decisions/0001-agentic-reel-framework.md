# 0001 — Agentic reel framework: role agents, file contracts, channel packs, gated self-improvement, model routing, and cost ledger

- **Status:** Proposed
- **Date:** 2026-12-09
- **Deciders:** project owner (direction), coordinator and review agents (draft)

## Context

Short-form video production with a single general coordinator and monolithic prompts breaks down across stages: visuals and narrator tone can look fine while comprehension, continuity, and factual discipline fail silently. To make production reliable, auditable, and reusable across channels, the pipeline needs specialised role agents (content exploration, fact verification, story narration, scene direction, visual/audio review, rendering), each tuned from feedback, paired with an inspiration analyst, per-stage model fit and cost tracking, and a clean split between the open-source framework core and channel-specific packs.

## Decision

We will shape the agentic reel framework around this core:

1. **Role agents.** One specialised skill per purpose (`skills/<role-id>/`: instructions, references/rubrics, versioned lessons, model assignment, tool permissions).
2. **File contracts between stages stay binding.** Stage markdown/JSON contracts (including `reel-script` and `tts-worker`) remain the integration boundary; agents read and write them, and swapping an agent or model must not require contract changes.
3. **Channel packs over a generic core.** Core = role skills, contracts, formats, tools, renderer, runtime adapters, self-improvement loop, and cost ledger; channel pack = characters, language/register, domain topics, source whitelist, voices, visual theme, sound cues, policies, and golden cases.
4. **Gated self-improvement loop.** Lessons proposed → regression-tested against golden sets → human approval → versioned promotion under an earned autonomy ladder (start with human sign-off, earn higher autonomy later).
5. **Per-stage model routing and cost ledger.** Stage-to-model config (`config/agents.yaml`) resolved via a runtime-neutral adapter, plus a per-reel token/cost ledger.

## Options considered

- **A — Keep a single coordinator-driven prompt/skill.** Pros: fewer files. Cons: mixes research, writing, reviewing, and rendering in one context; lacks an independent comprehension gate.
- **B — One specialised role skill per stage with binding file contracts (chosen).** Pros: swappable, tunable, independently evaluable units with clean separation between generator and reviewer. Cons: more packaging surface to maintain.
- **C — A single monolithic orchestrator agent.** Cons: couples all stages and reintroduces unreviewed self-approval.

## Consequences

- Composes small tools and stage-scoped skills cleanly around file contracts.
- Keeps TTS engine selection as pure config (`voices.yaml` / `engines.yaml`) while adding stage-level model configuration (`config/agents.yaml`).
- Instruction promotion passes through regression evaluation and human approval; lessons are versioned in git.

## Links

- `docs/architecture.md`
- `docs/decisions/0002-staged-pipeline-and-channel-packs.md`
