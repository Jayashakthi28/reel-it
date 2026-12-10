# Contributing to `reel-it`

Thank you for contributing to `reel-it`. This repository ships as both a **Claude Code plugin** and a collection of **standard Agent Skills** backed by a pack-driven TypeScript/Python toolchain.

## Core design principles

1. **Channel-neutral core, data-driven packs:** never hard-code a language, dialect, character name, domain topic, or brand rule into `skills/`, `agents/`, `commands/`, `engine/`, `tools/`, or `templates/`. Put channel specifics in `packs/<name>/`.
2. **Generator != reviewer:** any stage that produces an artifact cannot be reviewed by the same model that produced it.
3. **Evidence-backed learning:** core lesson changes (`skills/*/references/lessons.md`) must include dated evidence and pass `packs/example/` golden regression checks before promotion.
4. **No vendored unlicensed assets:** do not commit third-party skills without compatible licences or binary media lacking explicit CC0 / Public Domain / original-synthesis provenance.

## Repository layout

- `.claude-plugin/` — Claude Code plugin and marketplace manifests (`plugin.json`, `marketplace.json`)
- `skills/` — flat `<skill-name>/SKILL.md` + `references/` (shared canonical source for both Claude Code and generic Agent Skills)
- `agents/` — thin Claude Code subagent wrappers over `skills/`
- `commands/` — Claude Code slash commands (`/reel-it:*`)
- `packs/example/` — reference English "Kitchen Science" pack
- `config/` — provider-neutral stage-to-model config example (`agents.example.yaml`)
- `engine/` — TypeScript pipeline runner and learning loop
- `tools/` — Python TTS, audio mix, sound/music builders, and pacing measurement
- `templates/` — Remotion vertical-video renderer template
- `docs/` — architecture, packs, gates, learning loop, roadmap, and ADRs

## Validation before submitting a PR

1. **Validate the Claude Code plugin manifests and skills:**
   ```bash
   claude plugin validate .
   claude plugin validate --strict .
   ```
2. **Validate Agent Skills frontmatter** (if `skills-ref` is installed):
   ```bash
   for d in skills/*/; do skills-ref validate "$d"; done
   ```
3. **Check for pack/channel leaks in core:** ensure no hard-coded channel names, character names, or local machine home/user filesystem paths appear in `skills/`, `agents/`, `commands/`, `engine/`, `tools/`, `templates/`, or `docs/`.
4. **Run engine & tool tests:**
   ```bash
   node --test engine/pipeline/tests/
   node --test engine/learning/tests/
   python3 -m unittest discover -s tools/measure -p 'test_*.py' -v
   ```
5. **Follow ADR rules:** if your change alters contracts, gates, pack schemas, or packaging layout, add an ADR in `docs/decisions/` using `docs/decisions/0000-template.md`.

## Licence

By contributing, you agree that your contributions to `reel-it` are licensed under the [MIT License](LICENSE). Note that downstream project templates (such as the optional Remotion renderer dependency) carry their own third-party licence terms that users must check independently.
