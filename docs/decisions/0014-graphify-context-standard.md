# 0014 — Graphify as standard context source for all agents

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** maintainers

## Context

Maintainers asked for one standard, cheap context source that every agent uses before reading files. The current agent workflow relies on broad file reading and searching, which consumes tokens and can miss cross-file relationships. Graphify builds a persistent knowledge graph that enables scoped queries, saving tokens and surfacing hidden connections.

## Decision

1. **Install graphify** as the standard context source for all agents:
   - `graphify hook install` - git hooks that auto-rebuild the graph after commits (code-only, no LLM costs)
   - `graphify <agent-cli> install` - writes the graphify section to AGENTS.md plus that CLI's pre-tool plugin
   - `graphify claude install` - writes graphify section to CLAUDE.md + Claude PreToolUse hooks

2. **Create `.graphifyignore`** to exclude:
   - node_modules, build outputs, renders/*.mp4, audio (mp3/wav), images
   - Generated outputs and caches
   - Secrets (.env*, consent/)
   - graphify-out itself
   - archive folders

3. **Build the knowledge graph** using code-only extraction:
   - 3080 nodes, 8907 edges, and 103 communities
   - Re-run with `graphify extract . --code-only` on fresh clones

4. **Add graphify rules to AGENTS.md**:
   - Query with `graphify query "<question>" --budget 1500` before broad file reading
   - Run `graphify update .` after big changes
   - See graphify-out/GRAPH_REPORT.md for god nodes and community structure

5. **Add graphify-out/ to .gitignore** (local artifact, rebuilt by git hooks)

6. **Commit GRAPH_REPORT.md** to the repo (clean summary with no absolute paths)

## Options considered

- **No graphify:** Continue with current grep/read workflow. Rejected: wastes tokens, misses relationships, no audit trail.
- **Code-only graph:** cheapest, but loses the docs and skills, which carry most of the design intent. The graph includes docs where an extraction backend is available; git hooks refresh the code part without any model calls.

## Consequences

- **Token savings:** Agents query the graph (scoped subgraph) instead of reading many files. Sample query "how does instagram publishing work" returns 63 nodes with focused results.
- **Faster context:** Graph-based queries are faster than file-by-file reads.
- **Cross-file discovery:** God nodes and community structure reveal relationships agents wouldn't discover by reading files in isolation.
- **Audit trail:** The graph includes provenance (EXTRACTED/INFERRED/AMBIGUOUS) showing how each entity was found.
- **Maintainer overhead:** Git hooks keep the graph fresh automatically. Agents must remember to use `graphify query` first.
- **Channel-neutral:** the graphify rules are generic and contain no machine-specific paths; per-machine hook config stays gitignored.