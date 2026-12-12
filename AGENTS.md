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

## Context first: graphify
This project uses graphify as the standard context source for all agents. Before broad file reading or searching:

- Run `graphify query "<question>" --budget 1500` (or `path` / `explain` as appropriate) to get scoped results
- The graph lives at graphify-out/ with 3080 nodes, 8907 edges, and 103 communities
- After big changes, run `graphify update .` to keep the graph current (AST-only, no API cost)
- On a fresh clone, rebuild with `graphify extract . --code-only`
- See graphify-out/GRAPH_REPORT.md for a summary of god nodes and community structure

## graphify

This project has a knowledge graph at graphify-out/ with god nodes, community structure, and cross-file relationships.

When the user types `/graphify`, use the installed graphify skill or instructions before doing anything else.

Rules:
- When graphify-out/graph.json exists, run `graphify query "<question>"` before your first grep, search or source-file read for a codebase question, and put this rule in every subagent prompt that explores code. Read raw files only for lines the graph or an earlier read already located. Use `graphify path "<A>" "<B>"` for relationships and `graphify explain "<concept>"` for focused concepts. These return a scoped subgraph, usually much smaller than GRAPH_REPORT.md or raw grep output.
- Dirty graphify-out/ files are expected after hooks or incremental updates; dirty graph files are not a reason to skip graphify. Only skip graphify if the task is about stale or incorrect graph output, or the user explicitly says not to use it.
- If graphify-out/wiki/index.md exists, use it for broad navigation instead of raw source browsing.
- Read graphify-out/GRAPH_REPORT.md only for broad architecture review or when query/path/explain do not surface enough context.
- After modifying code, run `graphify update .` to keep the graph current (AST-only, no API cost).
- A committed graphify-out/graph.json is rewritten whole on every build, so a large diff to it in a pull request is expected. Do not flag it as churn or suggest skipping the graph rebuild or its hooks.
