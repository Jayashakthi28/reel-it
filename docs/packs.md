# Channel packs (`packs/<channel>/`)

A **channel pack** is pure data and theme assets. Swapping or adding a pack changes the characters, language, spoken register, domain, trusted sources, claims policy, formats, visual style, sound cues, canon, and evaluation cases — with **zero changes to core skills, engine, tools, or renderer**.

See [`packs/example/`](../packs/example/) for a complete, minimal English pack ("Kitchen Science").

## Pack directory layout

```text
packs/<channel>/
├── pack.yaml            # Channel identity, target lengths, audience, file manifest
├── language.yaml        # Spoken register rules, plain_words lists, CTA lines, TTS rate & dangling words
├── caption.yaml         # Post-caption policy: hook/hashtag/emoji limits, banned tags, sign-off, required lines
├── domain.yaml          # Topic areas, source whitelist, claims policy, seasonal calendar
├── formats.yaml         # Enabled formats (F1-F6, story), role->character bindings, timing targets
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
│   └── <stage>.md       # Pack-scoped craft/taste lessons (e.g. script-writer.md)
├── golden/
│   ├── cases.yaml       # Known-good and known-bad regression cases for S17
│   └── inputs/          # Self-contained input scripts for golden cases
└── content/             # Optional starter facts or seed briefs (e.g. facts.md)
```

> **Important:** never place a `SKILL.md` file inside `packs/`. Packs are data, not skills; Agent Skills discovery walks must never mistake a pack for an executable skill.

## Required files and what reads them

| File | What it supplies | Read by |
|---|---|---|
| `pack.yaml` | Pack id, working & spoken language, audience profile, target lengths, disclosure policy | All stages |
| `characters/*.yaml` | Role bindings, personality, catchphrases, address rules, voice ref, visual poses, `do`/`dont` | S3–S8, S12 |
| `language.yaml` | Register rules, `banned_forms`, `plain_words` (`everyday`, `never_use`, `gloss_once`), `cta_lines`, `chars_per_sec`, `dangling_words`, `pronunciation_fixes` | S1, S3–S5, S8, S9, S11, S12c |
| `caption.yaml` | Post-caption policy: `max_chars`, `hook_max_chars`, hashtag min/max/ban list/pool, emoji cap, caption CTA pointer, sources-line requirement, sign-off and required lines (verbatim-enforced) | S12c |
| `domain.yaml` | Topic slices, tiered `source_whitelist`, hard `claims_policy`, seasonal calendar | S1, S2, S3r, S5 |
| `formats.yaml` | Enabled core formats (`F1`–`F6`, `story`), role-to-character bindings, timing targets | S3, S4, S6 |
| `theme/` | Palette, fonts, `cover.json` (reel cover typography/colours/crop defaults), `caption.style` (`bubble` default or `chunks`), background/prop inventory, prop lexicon | S6, S7, S11, S12, S12a |
| `sound/` | Emotion-to-bed, background-to-ambience, prop-to-SFX mappings | S10, S12 |
| `world-state.md` | Living canon, running phrases/gags, character knowledge state, open threads | S3–S5, S12, S16 |
| `catalog.json` | Published/planned reel registry for novelty and callback checks | S1, S3, S3r, S5 |
| `lessons/*.md` | Pack-scoped rules promoted through S16–S17 | Corresponding stage + S16 |
| `golden/cases.yaml` | Regression cases (`known-good` / `known-bad`) with expected verdicts and axes | S17 |

## Creating a new pack

1. Copy `packs/example/` to `packs/<your-channel>/` (either inside your own project repo or in `packs/`).
2. Update `pack.yaml` with your channel id, audience, target lengths, and language.
3. Author your character cards in `characters/*.yaml` using role bindings (`asker`, `expert`, `foil`, `narrator`). Core formats reference roles, never character names, so you can swap or add characters without touching core formats.
4. Populate `language.yaml` with your spoken register rules, `banned_forms`, `plain_words` (`everyday`, `never_use`, `gloss_once`), and `cta_lines`; add `caption.yaml` with your post-caption limits, hashtag ban list, emoji cap, sign-off, and any required lines.
5. Define your `domain.yaml` topic areas, trusted `source_whitelist`, and `claims_policy`.
6. Configure `formats.yaml`, `theme/theme.json`, `theme/inventory.json`, `theme/prop-lexicon.json`, and `sound/sound-design.json`.
7. Seed `world-state.md`, an empty `catalog.json`, and 3–5 tiny `golden/cases.yaml` examples so the learning loop can verify future changes immediately.
8. Run `/reel-it:new-reel` (or `make-reel`) pointing at your new pack.
