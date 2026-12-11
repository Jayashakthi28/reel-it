---
name: make-reel
description: "Orchestrate the end-to-end reel-it pipeline from any agent: load a channel pack, run stages S0-S17 in order, enforce editorial and mechanical gates (generator != reviewer), and route outputs cleanly into the user's project."
license: MIT
metadata:
  stage: orchestrator
---

# Make Reel (`reel-it` Orchestrator)

## Purpose

Run the complete `reel-it` staged pipeline from a topic, batch brief, or shortlisted concept through to a reviewed vertical video render (`renders/<reel-id>.mp4`) and gated learning loop — inside **any** agent runtime.

## Resolving `<plugin_root>` and `<project_root>`

- **`<plugin_root>` (read-only toolchain & skills):**
  - In **Claude Code:** `${CLAUDE_PLUGIN_ROOT}`
  - In **any other Agent Skills client** (Codex, Cursor, Gemini CLI, Antigravity, or compatible runners): resolve the directory two levels above this loaded `SKILL.md` (`skills/make-reel/SKILL.md` -> `<plugin_root>`).
- **`<project_root>` (writable workspace):** your current working directory (`${CLAUDE_PROJECT_DIR}` in Claude Code).
- **Never write outputs, caches, or `.env` files inside `<plugin_root>` or `${CLAUDE_PLUGIN_ROOT}`.** All generated content, reels, renders, and state belong in `<project_root>/content/<pack>/` and `<project_root>/renders/`.

## Step 1 — Resolve the active channel pack

1. Locate `<pack_dir>` in priority order:
   - Explicit `--pack <name>` / user-supplied path (`packs/<name>/`)
   - Claude Code plugin setting `${user_config.channel_pack}` (if configured)
   - `<project_root>/packs/<name>/` (or `<plugin_root>/packs/example/` for a quick Kitchen Science smoke test)
2. Read `<pack_dir>/pack.yaml` plus `world-state.md`, `catalog.json`, `language.yaml`, `domain.yaml`, and `formats.yaml`.
3. Never invent missing pack data; if a required pack file is missing, stop and ask the user or fix the pack first.

## Step 2 — Choose execution mode

### Mode A — Interactive / Agent-driven orchestration (any agent)
Execute each stage sequentially by loading the corresponding skill under `<plugin_root>/skills/<role>/SKILL.md` (and its `references/`), spawning separate subagents where available (e.g., `agents/fact-checker.md`, `agents/script-writer.md`, `agents/script-reviewer.md`, `agents/scene-director.md`, `agents/reel-reviewer.md` in Claude Code) or running distinct model calls per stage so **`reviewer_model !== generator_model`**.

### Mode B — TypeScript pipeline CLI (automated per-reel state machine, `S2b` optional + `S4a`–`S12`)
Resolve `<plugin_root>` and run:
```bash
node --experimental-strip-types <plugin_root>/engine/pipeline/cli.ts new <pack> <reel-id> <concept-path>
node --experimental-strip-types <plugin_root>/engine/pipeline/cli.ts run <reel-id> [--until <stage>]
node --experimental-strip-types <plugin_root>/engine/pipeline/cli.ts status <reel-id>
```

**Model choice per stage:** never guess a model. Ask the scorecard — `node --experimental-strip-types <plugin_root>/engine/scorecard/cli.ts pick --role <role> --stage <stage> --json` — and let it rank first-pass pass rate against cost and time per passed output (pins and `reviewer_model != generator_model` still win, free-tier models run before paid ones). The pipeline CLI already applies this policy, records every attempt in `<project_root>/content/ledger/runs.jsonl`, and refreshes `docs/model-scorecard.md` via `... scorecard`; when `REEL_IT_ROUTER_CLI` is set the router owns the pick and every stage grade goes back to it.

## Step 3 — Stage execution order & gates

Follow `references/stages-map.md` and `references/gates-summary.md`:

1. **Optional `S0 inspiration-analyst`:** if given reference reel/Short URLs, extract ≤ 2 pattern cards per reel (anonymous capture only).
2. **Discovery batch (`S1` → `S2` → `S3` → `S3r`, optional `S2b`):**
   - `S1 scout` -> `content/<pack>/knowledge/<batch>/nuggets.md`
   - `S2 fact-checker` -> `fact-check.md` (`VERIFIED`, `FIX`, `TRADITIONAL`, `REJECT`). **Gate:** downstream may state *only* cleared facts.
   - `S3 concept-lead` -> `concepts.md` (one turn per concept, learn-new sentence ≤ 15 words)
   - `S3r concept-judge` (different model from `S3`) -> `concepts-judged.md`. **Gate:** shortlist clears hook ≥ 7, novelty ≥ 6, one turn ≥ 7, total ≥ 63/90.
   - *Optional `S2b deeper-fact`* (enable per project) -> `reels/<id>/mechanism.md`: the non-obvious mechanism with two independent sources, for the selected concept.
3. **Story, comprehension gate, script & panel (`S4a` → `S4b` → `S4` ↔ `S5`, max 3 rounds each):**
   - `S4a story-writer` -> `story.md` (prose story first: what the viewer learns, who/wants/problem/turn/ending, story in the pack's language, translation, on-screen objects **with a place per line**, beat timing, joke ledger).
   - `S4b comprehension-check` (different model) reads the prose **only** and must answer who is talking, where, what already happened, what the viewer learns and why. **Gate:** any missing or wrong answer -> `REVISE` back to `S4a`.
   - `S4 script-writer` -> `script.md`: converts the approved story into speaker-tagged lines; it does not invent a new story.
   - `S5` panel (all models ≠ `S4` model): `review-listener` (blind retelling + plain-word gate + learn-new test) · `review-fact-compliance` · `review-engagement` (hook, ≤ 15 s visible payoff, one turn, ≤ 25 words per fact line, running phrase, 1 post-payoff ask, 3-beat ending) · `review-continuity`.
   - **Gate:** all 4 pass -> `S6`. Any `REVISE` -> route exact `line_fixes[]` back to `S4` (≤ 3 rounds, then `DROP`).
4. **Scenes & assets (`S6` → `S6g` → conditional `S7`/`S7r`):**
   - `S6 scene-director` -> `script.json` (verbatim lines; `meta.format` / `meta.pace_profile` from the pack's `script_defaults`; hard cuts only at speaker change or designed pause; change rate per the pack's acceptance numbers).
   - `S6g` code gates (`<plugin_root>/templates/remotion-project` scripts): `script_defaults` contract check, `prepare-reel`, `check-bounds`, `check-props`, verbatim & sentence-split checks.
   - If `needs_asset[]` is non-empty (or the scene director routes a defect to the prop artist) -> `S7 prop-artist` draws & registers assets + `asset-sheet.png`, then `S7r` vision review (different model) approves.
5. **Voice, sound & render (`S8` → `S9` → `S9g` → `S10` → `S11`):**
   - `S8 voice-director` -> `voice-plan.json` (`reel-natural` default, `atempo = 1.0`). **Gate:** `synth.py --dry-run` plans 1 take per reel/strategy without quota explosion.
   - `S9` TTS synthesis (`uv run --project <plugin_root>/tools/tts python <plugin_root>/tools/tts/synth.py ...`) -> `voice/dialogue.wav`, `voice/timing.json`.
   - `S9g` code gates: turn-coverage, clip gate (≤ 0.04 RMS/peak edges), two-sided pacing gate, seam jitter check.
   - `S10 sound-designer` + `mix.py` -> `sound-plan.json`, `voice/narration-mix.wav` (bed fills gaps, −14 LUFS).
   - `S11` Remotion render (`npm --prefix <plugin_root>/templates/remotion-project run -s render -- <reel-id>`) -> `renders/<reel-id>.mp4`, `contact-sheet.png`, `check-continuity`.
6. **Final review & human sign-off (`S12` → `S13`):**
   - `S12 reel-reviewer` (vision model ≠ `S4`/`S6`/`S9` models) inspects `contact-sheet.png` and runs:
     ```bash
     python3 <plugin_root>/tools/measure/pacing.py renders/<reel-id>.mp4 \
       --script content/<pack>/reels/<reel-id>/script.json \
       --lang-config <pack_dir>/language.yaml \
       --json content/<pack>/reels/<reel-id>/reviews/pacing.json
     ```
     Routes any blocking defect by `owning_stage`.
   - `S12a cover-designer` (only after S12 PASS, before S13): writes 3 scored hook variants (<=6 words, plain words, paid off by the reel), renders the 1080x1920 `Cover` still, gates it with `check-cover` (1:1 & 4:5 grid crops, contrast >=4.5, face overlap), and a different vision model reviews it → `reels/<id>/cover-brief.json` + `renders/<id>-cover.png` + `reviews/cover-review.json`.
   - `S12c caption-writer` (only after S12 PASS, before S13): writes 3 Instagram post-caption variants from `script.json` + fact-check wording + pack `caption.yaml`, gates each with `skills/caption-writer/scripts/check_caption.py`, and a different model picks one by rubric → `reels/<id>/caption.txt` + `reviews/caption-writer.json` (spoken ask never repeated; exactly one caption follow/save CTA).
   - `S13` project owner watches the render and records verbatim feedback.
7. **Learning loop (`S16` → `S17` → human promotion):**
   - `node --experimental-strip-types <plugin_root>/engine/learning/distill.ts --pack <pack>`
   - `node --experimental-strip-types <plugin_root>/engine/learning/regress.ts --baseline --pack <pack>`
   - `node --experimental-strip-types <plugin_root>/engine/learning/regress.ts P1 --pack <pack>`
   - After explicit human approval: `node --experimental-strip-types <plugin_root>/engine/learning/promote.ts P1 --approved-by "<name>"`

## Hard rules (non-negotiable)

1. **Generator != reviewer:** never let a model grade or review its own output.
2. **Never skip gates:** `S2`, `S3r`, `S5`, `S6g`, `S8` dry-run, `S9g`, `S11`, `S12`, and `S17` are hard stops.
3. **Pack-driven only:** never edit core skills or scripts for channel-specific words, voices, or visuals — put those in the active pack.
4. **Secrets stay out of git and prompts:** API keys stay in `<project_root>/.env` or Claude Code secure `userConfig`.
