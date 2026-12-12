# Channel packs (`packs/<channel>/`)

A **channel pack** is pure data and theme assets. Swapping or adding a pack changes the characters, language, spoken register, domain, trusted sources, claims policy, formats, visual style, sound cues, canon, and evaluation cases — with **zero changes to core skills, engine, tools, or renderer**.

See [`packs/example/`](../packs/example/) for a complete, minimal English pack ("Kitchen Science").

## Pack directory layout

```text
packs/<channel>/
├── pack.yaml            # Channel identity, target lengths, audience, file manifest, production defaults
├── house-rules.md       # Optional: standing rules quoted verbatim into EVERY stage prompt
├── acceptance.yaml      # Optional: the numbers a final review judges against (or an inline block)
├── language.yaml        # Spoken register rules, plain_words lists, CTA lines, TTS rate & dangling words
├── caption.yaml         # Post-caption policy: hook/hashtag/emoji limits, banned tags, sign-off, required lines
├── domain.yaml          # Topic areas, source whitelist, claims policy, seasonal calendar
├── formats.yaml         # Enabled formats (F1-F7, story), role->character bindings, timing targets
├── voices.yaml          # Character-to-TTS-engine voice mapping (optional override of engine defaults)
├── world-state.md       # Living canon: locations, cast, relationships, running gags, learned-so-far
├── catalog.json         # Produced reel memory: facts taught, hooks, props, verdicts
├── ai-tells.md          # Channel-specific AI-writing tells checklist (optional)
├── characters/
│   └── <id>.yaml        # Character card: roles, personality, humour engine, register, poses, hard limits
├── theme/
│   ├── theme.json       # Palette, fonts, stroke width, canvas, caption style (bubble | chunks)
│   ├── cover.json       # Reel cover defaults: fonts, high-contrast colours, 1:1 & 4:5 crop margins, pose defaults
│   ├── inventory.json   # Allowed background & prop ids
│   ├── prop-lexicon.json# Pack-language word stems -> prop asset ids
│   ├── characters/      # Character visual rigs (or config referencing shared rig)
│   ├── backgrounds/     # Scene background definitions/art
│   └── props/           # Prop art assets created by S7 prop-artist
├── sound/
│   ├── sound-design.json# Background->ambience, prop->SFX, emotion->music bed overrides
│   ├── cues.yaml        # Custom music/SFX cue prompts
│   └── README.md        # Channel audio style notes
├── lessons/
│   └── <stage>.md       # Pack-scoped craft/taste lessons (e.g. script-writer.md, story-writer.md)
├── golden/
│   ├── cases.yaml       # Known-good and known-bad regression cases for S17
│   ├── inputs/          # Self-contained input scripts for golden cases
│   └── reels/<id>/      # Accepted reference reels (shape examples: story, script.json, voice plan, QA)
└── content/             # Optional starter facts or seed briefs (e.g. facts.md)
```

> **Important:** never place a `SKILL.md` file inside `packs/`. Packs are data, not skills; Agent Skills discovery walks must never mistake a pack for an executable skill.

## Production defaults declared by the pack

Four `pack.yaml` keys turn a channel's taste into something the engine reads instead of a rule an agent
has to remember (plus one optional size knob). All are optional; omit one and the engine falls back to
its documented default.

| Key | Shape | What the engine does with it |
|---|---|---|
| `script_defaults` | `{format: comic \| serial-narrated, pace_profile: <name>}` | The scene director must write both values into `script.json` `meta`; the S6g gate fails the plan when either is missing or different (`engine/pipeline/contracts.ts`). This is the fix for a wrong `meta.format` silently disabling designed pauses, room tone and the pacing gate. |
| `acceptance` | a path (`acceptance.yaml`) or an inline mapping | Quoted into the `S12` reviewer's prompt; the reviewer judges these numbers instead of fixed thresholds in its skill. |
| `always_include` | list of pack/project-relative files | Inlined in full (never clipped) into every stage prompt, so a standing rule lives in a file the stages actually read. If one of these files pushes a prompt past the safety limit, the run fails with an error naming the file instead of silently cutting it. |
| `soft_include` | list of `{path, stages, heading?}` | Optional, data-driven guidance (for example `insights/learnings.md`) inlined only into the listed stages (stage ids such as `S4a`, or agent names such as `concept-lead`), under a separate "Soft guidance" heading that says binding rules win on conflict. `path` supports `{contentRoot}` and `{packDir}`; other relative paths resolve like `always_include`. A missing or empty file is silently omitted (never a defect). Content is capped at `soft_include_cap` with an explicit truncation note. |
| `soft_include_cap` | integer characters | Cap per `soft_include` file; default 12000. Does not affect `always_include`, which is never clipped. |
| `golden_reels` | list of `{id, story, script, voice_plan, qa}` | Inlined as shape examples in the `S4a`/`S4`/`S6`/`S12` prompts, with the instruction to match the shape and never the content. |
| `inline_cap` | integer characters | Cap for *non-binding* prompt includes only (golden references and an `acceptance` file); default 8000. `always_include` files and pack lessons are never capped. |

## Required files and what reads them

| File | What it supplies | Read by |
|---|---|---|
| `pack.yaml` | Pack id, working & spoken language, audience profile, target lengths, disclosure policy, `script_defaults`, `acceptance`, `always_include`, `golden_reels` | All stages |
| `characters/*.yaml` | Role bindings, personality, catchphrases, address rules, voice ref, visual poses, `do`/`dont` | S2b–S8, S12 |
| `language.yaml` | Register rules, `banned_forms`, `plain_words` (`everyday`, `never_use`, `gloss_once`), `cta_lines`, `chars_per_sec`, `dangling_words`, `pronunciation_fixes` | S1, S3–S5, S8, S9, S11, S12c |
| `caption.yaml` | Post-caption policy: `max_chars`, `hook_max_chars`, hashtag min/max/ban list/pool, emoji cap, caption CTA pointer, sources-line requirement, sign-off and required lines (verbatim-enforced) | S12c |
| `domain.yaml` | Topic slices, tiered `source_whitelist` (optional concrete `news_sources`), hard `claims_policy`, seasonal calendar | S1, S2, S2b, S3r, S5, nightly scout |
| `formats.yaml` | Enabled core formats (`F1`–`F7`, `story`), role-to-character bindings, timing targets, per-format beats | S3, S4a, S4, S6 |
| `theme/` | Palette, fonts, `cover.json` (reel cover typography/colours/crop defaults), `caption.style` (`bubble` default or `chunks`), background/prop inventory, prop lexicon | S6, S7, S11, S12, S12a |
| `sound/` | Emotion-to-bed, background-to-ambience, prop-to-SFX mappings | S10, S12 |
| `world-state.md` | Living canon, running phrases/gags, character knowledge state, open threads | S3–S5, S12, S16 |
| `catalog.json` | Published/planned reel registry for novelty and callback checks | S1, S3, S3r, S5 |
| `acceptance.yaml` (or inline `acceptance:`) | The numbers a rendered reel must meet (pace, shape, production) | S12 |
| `house-rules.md` (or any `always_include:` file) | Standing rules quoted verbatim into every stage prompt | All stages |
| `golden/reels/<id>/` | Accepted reference reels quoted as shape examples | S4a, S4, S6, S12 |
| `lessons/*.md` | Pack-scoped rules promoted through S16–S17 | Corresponding stage + S16 |
| `golden/cases.yaml` | Regression cases (`known-good` / `known-bad`) with expected verdicts and axes | S17 |

## Creating a new pack

1. Copy `packs/example/` to `packs/<your-channel>/` (either inside your own project repo or in `packs/`).
2. Update `pack.yaml` with your channel id, audience, target lengths, and language.
3. Author your character cards in `characters/*.yaml` using role bindings (`asker`, `expert`, `foil`, `narrator`). Core formats reference roles, never character names, so you can swap or add characters without touching core formats.
4. Populate `language.yaml` with your spoken register rules, `banned_forms`, `plain_words` (`everyday`, `never_use`, `gloss_once`), and `cta_lines`; add `caption.yaml` with your post-caption limits, hashtag ban list, emoji cap, sign-off, and any required lines.
5. Define your `domain.yaml` topic areas, trusted `source_whitelist`, and `claims_policy`.
6. Configure `formats.yaml`, `theme/theme.json`, `theme/inventory.json`, `theme/prop-lexicon.json`, and `sound/sound-design.json`.
7. Declare the production defaults: `script_defaults` (the `meta.format`/`meta.pace_profile` your channel's reels must carry), `acceptance` (the numbers a render must meet), and `always_include` (standing rules every stage must read), and optionally `soft_include` (stage-scoped guidance that may be absent).
8. Seed `world-state.md`, an empty `catalog.json`, 3–5 tiny `golden/cases.yaml` examples, and at least one `golden_reels` entry once you have an accepted reel.
9. Run `/reel-it:new-reel` (or `make-reel`) pointing at your new pack.
