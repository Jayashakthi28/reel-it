# Proposal output format (`S16 distiller` → `S17 regression-eval`)

Write one Markdown block per proposal (`## P1`, `## P2`, …) in `content/<pack>/learning/<YYYY-MM-DD>-proposed-lessons.md`. The TypeScript parser (`engine/learning/proposals.ts`) reads these exact literal field names:

```markdown
## P1
- scope: pack
- stage: review-listener
- target file: packs/<channel>/lessons/review-listener.md
- change: add
- line: - **Rule.** <one small specific rule.> **Evidence.** <YYYY-MM-DD, source.>
- evidence: <YYYY-MM-DD> <repo-relative-source-path> "<verbatim quoted evidence>"
- pack: <channel>
```

## Field rules

- `scope`: `core` | `pack` | `character`
- `stage`: stage/skill id (e.g. `script-writer`, `review-listener`)
- `target file`: repo-relative path:
  - `core` -> `skills/<stage>/references/lessons.md`
  - `pack` -> `packs/<channel>/lessons/<stage>.md`
  - `character` -> `packs/<channel>/characters/<id>.yaml`
- `change`: `add` | `remove` (`remove` must quote the existing line verbatim)
- `line`: complete single Markdown list line starting with `- ` (no trailing commentary)
- `evidence`: dated source path + verbatim quote
