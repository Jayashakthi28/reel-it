# AGENTS.md — contributor and agent rules

This repository is designed for **swappable agents, models, and contributors**. Nothing important may live only in a chat transcript. If you (human or agent) make or change a decision, record it in the repository.

## Project in one line

An open-source, pack-driven agentic pipeline (`reel-it`) that researches topics, fact-checks every claim, writes character-led short-form scripts, enforces editorial and mechanical review gates, renders vertical Reels, and improves from feedback and engagement data via a gated learning loop.

## Where context lives

| What | Where |
|---|---|
| Pipeline architecture (S0–S17) | `docs/architecture.md` |
| Channel pack guide | `docs/packs.md` |
| Review & mechanical gates | `docs/gates.md` |
| Learning loop (distill, regress, promote) | `docs/learning-loop.md` |
| Autonomous loop & control-plane roadmap | `docs/roadmap.md` |
| Architecture decisions (ADRs) | `docs/decisions/` |

## Rules for any agent or contributor

1. **Read before proposing work:** read `docs/architecture.md`, `docs/decisions/README.md`, and `docs/gates.md` before changing pipeline stages, contracts, or pack schemas.
2. **Record non-trivial choices as ADRs:** any non-trivial change (tool, model policy, contract, gate, autonomy level, packaging) gets an ADR using `docs/decisions/0000-template.md`. Never silently reverse an Accepted ADR; supersede it with a new one.
3. **Keep core channel-neutral:** everything specific to a channel — characters, language/register, domain topics, trusted sources, claims policy, visual theme, sound cues, channel lessons, and golden cases — belongs in a pack under `packs/<channel>/`, never hard-coded in `skills/`, `engine/`, `tools/`, or `templates/`.
4. **Keep vendor/model choices behind config:** configure models per stage in `config/agents.yaml` (starting from `config/agents.example.yaml`), never hard-coded in prompts, skills, or runner logic. Reviewers must use a different model from the generator they check.
5. **Never commit secrets:** API keys, platform tokens, voice-consent forms, and `.env` files stay outside git.
6. **Date everything in absolute form:** use `YYYY-MM-DD` (never "today" or "yesterday").
7. **Third-party skills, tools, and assets:** read the `SKILL.md`, source scripts, and licence before adopting; pin versions/commits; disable telemetry; verify redistribution rights under MIT (note that optional renderer dependencies such as Remotion carry their own licence terms).
8. **Respect review gates:** generators never pass their own artifacts; reviewers have read-only access to the artifact under review and route defects back to the owning stage.
