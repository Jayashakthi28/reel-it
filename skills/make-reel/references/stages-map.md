# Pipeline Stage Map (`S0`–`S17`)

| Stage | Skill / Script | Inputs | Outputs (under `<project_root>/content/<pack>/`) |
|---|---|---|---|
| `S0` | `skills/inspiration-analyst` | Public URLs + own renders | `docs/research/<date>-inspiration-<slug>.md`, `knowledge/<batch>/inspiration/<date>-<slug>.json` |
| `S1` | `skills/scout` | `domain.yaml`, `catalog.json`, batch brief | `knowledge/<batch>/nuggets.md`, `reviews/scout.json` |
| `S2` | `skills/fact-checker` | `nuggets.md`, `domain.yaml` | `knowledge/<batch>/fact-check.md`, `reviews/fact-checker.json` |
| `S3` | `skills/concept-lead` | `fact-check.md`, `formats.yaml`, `catalog.json`, `world-state.md` | `knowledge/<batch>/concepts.md`, `reviews/concept-lead.json` |
| `S3r` | `skills/concept-judge` | `concepts.md`, `fact-check.md`, `catalog.json` | `knowledge/<batch>/concepts-judged.md`, `reviews/concept-judge.json` |
| `S2b` *(optional)* | `skills/deeper-fact` | Selected concept, `domain.yaml` | `reels/<id>/mechanism.md`, `reviews/deeper-fact.json` |
| `S4a` | `skills/story-writer` | Concept, optional `mechanism.md`, pack characters/language | `reels/<id>/story.md`, `reviews/story-writer.json` |
| `S4b` | `skills/comprehension-check` | `story.md` prose only | `reels/<id>/reviews/comprehension-check.json` |
| `S4` | `skills/script-writer` | Approved `story.md`, concept, `language.yaml`, `characters/` | `reels/<id>/script.md`, `reviews/script-writer.json` |
| `S5` | `skills/review-{listener,fact-compliance,engagement,continuity}` | `script.md`, `fact-check.md`, pack context | `reels/<id>/comprehension.md`, `reviews/review-*.json` |
| `S6` | `skills/scene-director` | Approved `script.md`, `theme/`, `world-state.md` | `reels/<id>/script.json`, `reviews/scene-director.json` |
| `S6g` | `prepare-reel`, `check-bounds`, `check-props`, pack `script_defaults` contract | `script.json`, pack `theme/` | `reviews/S6g.json` |
| `S7` | `skills/prop-artist` (+ `S7r` vision check) | `script.json` (`needs_asset[]`), `theme/` | Pack props + lexicon, `reels/<id>/asset-sheet.png`, `reviews/prop-artist.json` |
| `S8` | `skills/voice-director` | `script.json`, `voices.yaml`, `language.yaml` | `reels/<id>/voice-plan.json`, `reviews/voice-director.json` |
| `S9`/`S9g` | `tools/tts/synth.py` + QA gates | `script.json`, `voice-plan.json` | `reels/<id>/voice/{dialogue.wav, timing.json, qa.json}`, `reviews/S9g.json` |
| `S10` | `skills/sound-designer` + `tools/tts/mix.py` | `script.json`, `voice/*`, `sound/sound-design.json` | `reels/<id>/sound-plan.json`, `voice/narration-mix.wav` |
| `S11` | `templates/remotion-project` (`render`, `check-continuity`) | `script.json`, `voice/*`, pack `theme/` | `<project_root>/renders/<id>.mp4`, `contact-sheet.png` |
| `S12` | `skills/reel-reviewer` + `tools/measure/pacing.py` | `reel.mp4`, `contact-sheet.png`, `script.*`, gate reports | `reels/<id>/reel-review.json` |
| `S12a` | `skills/cover-designer` + `render:cover` + `check-cover` | `script.json`, `script.md`, pack `theme/cover.json`, optional reel frame | `reels/<id>/cover-brief.json`, `<project_root>/renders/<id>-cover.png`, `reviews/cover-review.json` |
| `S12c` | `skills/caption-writer` + `scripts/check_caption.py` | `script.json`, `fact-check.md`, pack `caption.yaml`/`language.yaml` | `reels/<id>/caption.txt`, `reviews/caption-writer.json` |
| `S13` | Human owner | `reel.mp4` | Verbatim feedback file |
| `S14`–`S15` | Publisher & Engagement Analyst *(ROADMAP)* | Approved reel, official API | Post receipt & engagement digest |
| `S16` | `skills/distiller` + `engine/learning/distill.ts` | Feedback, `reviews/*.json`, `comprehension*.md` | `learning/<date>-proposed-lessons.md` |
| `S17` | `skills/regression-eval` + `engine/learning/{regress,promote}.ts` | Proposals, `golden/cases.yaml` | `learning/regress-*.json`, `learning/promotions.md` |
