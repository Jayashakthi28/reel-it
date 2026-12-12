# Architecture (`reel-it`)

`reel-it` separates **channel-neutral pipeline craft and tooling** (the core) from **channel-specific identity, language, domain, and assets** (the pack).

## 1. Core vs. channel pack

- **Core (`skills/`, `agents/`, `commands/`, `engine/`, `tools/`, `templates/`):** defines how stages execute, how file contracts flow between stages, how review gates enforce quality, how audio/video are measured and rendered, and how lessons are distilled and regression-tested. Core never hard-codes a character, language, dialect, domain, or brand rule.
- **Channel pack (`packs/<channel>/`):** supplies everything specific to one channel — character cards, spoken register & plain-word lists, trusted sources & claims policy, enabled formats & role bindings, visual theme & props, sound cues, living canon (`world-state.md`), reel memory (`catalog.json`), pack-scoped lessons, and golden regression cases.

## 2. Stage map (S0–S17)

Artifacts on disk are the sole interface between stages, so any stage's agent or model can be swapped independently (`config/agents.yaml`).

```text
CONTEXT (loaded by stages): packs/<channel>/ (pack.yaml · world-state.md · catalog.json · lessons)

DISCOVERY & IDEATION
  S0  inspiration-analyst  [manual URLs now; auto-discovery ROADMAP] -> pattern cards
  S1  scout                -> knowledge/<batch>/nuggets.md
  S2  fact-checker         -> knowledge/<batch>/fact-check.md (VERIFIED / FIX / TRADITIONAL / REJECT)
  S3  concept-lead         -> knowledge/<batch>/concepts.md
  S3r concept-judge        -> knowledge/<batch>/concepts-judged.md (different model from S3)
  S2b deeper-fact          -> reels/<id>/mechanism.md   [OPTIONAL: enabled per project]

PER-REEL PRODUCTION (runs per shortlisted concept)
  S4a story-writer         -> reels/<id>/story.md (prose story: one turn, situation, place per line)
  S4b comprehension-check  -> reviews/comprehension-check.json (blind listener gate; REVISE -> S4a)
  S4  script-writer        -> reels/<id>/script.md (converts the approved story into lines)
  S5  script review panel  -> reels/<id>/comprehension.md + reviews/*.json
        (review-listener · review-fact-compliance · review-engagement · review-continuity)
        REVISE (<= 3 rounds, exact line fixes) -> S4
          (a blocking defect owned by an earlier stage routes to the earliest such stage)
        DROP -> next concept  |  PASS -> S6
  S6  scene-director       -> reels/<id>/script.json (verbatim text, shots, poses, props, pause classes,
                              meta.format / meta.pace_profile from the pack's script_defaults)
  S6g mechanical gates     -> script_defaults contract, prepare-reel, check-bounds, check-props,
                              sentence-split, verbatim
  S7  prop-artist          -> pack theme props + lexicon + reels/<id>/asset-sheet.png (+ S7r vision review)
                              runs when script.json needs_asset[] is non-empty or a prop-artist defect is routed
  S8  voice-director       -> reels/<id>/voice-plan.json (dry-run verified: 1 request per take)
  S9  voice-producer (tool)-> reels/<id>/voice/{dialogue.wav, timing.json}
  S9g voice/QA gates       -> turn-coverage, clip gate, two-sided pacing gate, pause error check
  S10 sound-designer       -> reels/<id>/sound-plan.json + voice/narration-mix.wav
  S11 renderer (tool)      -> renders/<id>.mp4 + contact-sheet.png + check-continuity gate
  S12 reel-reviewer        -> reels/<id>/reel-review.json (vision + watch-through + pacing.py + mechanical)
        Blocking defects route back to owning_stage (S4 / S6 / S7 / S8-S11)
  S12a cover-designer      -> reels/<id>/cover-brief.json + renders/<id>-cover.png (check-cover + vision review; only after S12 PASS)
  S12c caption-writer      -> reels/<id>/caption.instagram.txt + caption.youtube.txt (3 variant pairs, checker gate, different-model pick; only after S12 PASS)
  S13 human review         -> owner watches render, records verbatim feedback

AUTONOMOUS DISTRIBUTION & INSIGHTS (ROADMAP — status: planned)
  S14 publisher            [ROADMAP] -> policy gate -> scheduled platform publish
  S15 engagement-analyst   [ROADMAP] -> fetch views, likes, comments, saves, shares -> signals

LEARNING LOOP
  S16 distiller            -> content/<pack>/learning/<date>-proposed-lessons.md (proposes, never edits)
  S17 regression-eval      -> content/<pack>/learning/regress-<id>.json (golden replay per pack)
        All green + human approval -> promote to lessons + git commit
```

## 3. Stage details

| Stage | Kind | Skill / Tool | Key artifact(s) | Status |
|---|---|---|---|---|
| **S0** | Agent | `skills/inspiration-analyst` | `docs/research/<date>-inspiration-<slug>.md`, pattern cards JSON | Shipped (manual URL); auto-discovery **ROADMAP** |
| **S1** | Agent | `skills/scout` | `knowledge/<batch>/nuggets.md` | Shipped |
| **S2** | Agent | `skills/fact-checker` | `knowledge/<batch>/fact-check.md` | Shipped |
| **S3** | Agent | `skills/concept-lead` | `knowledge/<batch>/concepts.md` | Shipped |
| **S3r** | Agent | `skills/concept-judge` | `knowledge/<batch>/concepts-judged.md` | Shipped |
| **S2b** | Agent (optional) | `skills/deeper-fact` | `reels/<id>/mechanism.md` | Shipped (off by default) |
| **S4a** | Agent | `skills/story-writer` | `reels/<id>/story.md` | Shipped |
| **S4b** | Agent (review) | `skills/comprehension-check` | `reviews/comprehension-check.json` | Shipped |
| **S4** | Agent | `skills/script-writer` | `reels/<id>/script.md` | Shipped |
| **S5** | Panel (4 agents) | `skills/review-{listener,fact-compliance,engagement,continuity}` | `comprehension.md`, `reviews/*.json` | Shipped |
| **S6** | Agent | `skills/scene-director` | `reels/<id>/script.json` | Shipped |
| **S6g** | Code gates | `templates/remotion-project` scripts | `reviews/S6g.json` | Shipped |
| **S7** | Agent (conditional) | `skills/prop-artist` | Pack theme props + `asset-sheet.png` | Shipped |
| **S8** | Agent | `skills/voice-director` | `reels/<id>/voice-plan.json` | Shipped |
| **S9** | Tool | `tools/tts/synth.py` | `voice/dialogue.wav`, `voice/timing.json` | Shipped |
| **S9g** | Code gates | `tools/tts/ttslib.py`, `speaker_check.py`, `word_times.py` | `reviews/S9g.json`, `qa.json` | Shipped |
| **S10** | Agent + Tool | `skills/sound-designer`, `tools/tts/mix.py` | `sound-plan.json`, `voice/narration-mix.wav` | Shipped |
| **S11** | Tool | `templates/remotion-project` (`render`, `check-continuity`) | `reel.mp4`, `contact-sheet.png` | Shipped |
| **S12** | Agent (vision) | `skills/reel-reviewer`, `tools/measure/pacing.py` | `reel-review.json` | Shipped |
| **S12a** | Agent + Still + Gate | `skills/cover-designer`, `render:cover`, `check-cover` | `cover-brief.json`, `<id>-cover.png`, `reviews/cover-review.json` | Shipped |
| **S12c** | Agent + code gate | `skills/caption-writer`, `scripts/check_caption.py` | `caption.instagram.txt`, `caption.youtube.txt`, `caption.txt` (Instagram copy), `reviews/caption-writer.json` | Shipped |
| **S13** | Human | Project owner | Verbatim feedback file | Shipped |
| **S14** | Agent + Tool | Publisher (policy gate + official API) | Post receipt / URL | **ROADMAP** |
| **S15** | Agent + Tool | Engagement analyst | Metrics & comment digest | **ROADMAP** |
| **S16** | Agent | `skills/distiller`, `engine/learning/distill.ts` | `<date>-proposed-lessons.md` | Shipped |
| **S17** | Harness | `skills/regression-eval`, `engine/learning/regress.ts`, `promote.ts` | `regress-<id>.json`, `promotions.md` | Shipped |

## 4. Packaging: Claude Code plugin + Agent Skills

`reel-it` ships one canonical `skills/<role>/SKILL.md` tree at the repository root:

- **Claude Code:** `.claude-plugin/plugin.json` and `.claude-plugin/marketplace.json` expose the root repository as a plugin (`reel-it`), adding thin `agents/*.md` subagent wrappers and `commands/*.md` slash commands (`/reel-it:*`).
- **Any Agent Skills-compatible client:** tools such as Codex, Cursor, Gemini CLI, Antigravity, or other Agent Skills hosts discover the same flat `skills/*/` folders directly (e.g., via `.agents/skills/` or `npx skills add`).
- **Workspace separation:** when installed as a plugin, bundled scripts resolve from the plugin/skill root (e.g. `${CLAUDE_PLUGIN_ROOT}` in Claude Code or the directory containing `SKILL.md`), while user packs, generated reels, renders, and `.env` secrets stay in the user's project directory.

## 5. Runtime adapters and model neutrality

`engine/pipeline/` isolates agent invocation and model selection behind adapter interfaces (`Launcher`, `ModelResolver`, `Grader`). Model assignments live in `config/agents.yaml` (never inside skills or code), and the runner enforces `reviewer_model !== generator_model` on every gated step.

`engine/scorecard/` turns that into an evidence loop: every stage attempt is appended to `content/ledger/runs.jsonl` (verdict, rework rounds, tokens, cost from a user price table, wall time, quota/rate-limit errors), scored per `(model, role)`, and used to rank each stage's candidates by first-pass pass rate, cost and time per passed output. Selection is deterministic (manual pins win; free-tier models are tried before paid ones; seeded exploration only on low/standard-risk stages; the ranked list is the quota fallback chain) and documented in `docs/model-scorecard.md`. When an external router CLI is configured it owns the pick and receives every grade, while the local ledger keeps recording.

## 6. Project-level engine overrides and vision enforcement

A project can replace the bundled stage graph and tool commands without forking the engine: `--pipeline-dir <dir>` (or engine-config `pipelineDir`) points at a directory with its own `stages.yaml`, and `<project>/config/reel-it/stages.yaml` is picked up automatically. Precedence: flag > config > project file > bundled graph. Engine-config `dirs` maps placeholder names (`{ttsDir}`, `{videoDir}`, or arbitrary names) to the project's own tool directories. Stage input/output paths must stay inside the reel/project/content roots — escapes fail the stage loudly.

Stages marked `needs_vision` (S7, S12, S12a by default) only run on vision-capable models: the router is asked with `--require-vision`, the agents-config `defaults.vision_models` capability list is enforced in candidate selection, and when no vision model is available the stage fails with a clear `no vision model available` error — or pauses for a human review when `vision_fallback: manual` is set. Dry runs resolve models through the same configured resolver as a real run, so a plan shows the actual picks (and any reviewer==generator problem) before anything is spent.

## 7. Optional stages, holds, and the deliverable invariant

- **Optional stages:** a `stages.yaml` entry marked `optional: true` is absent from the graph unless the project enables it (engine-config `optionalStages`, `REEL_IT_OPTIONAL_STAGES`, or `--enable-stage <id>`). `S2b deeper-fact` ships this way: it costs a research pass, so a project opts in.
- **Holds, not failures:** a tool command that exits `75` (`EX_TEMPFAIL`, for example a voice provider's daily window is spent) sets the stage to `waiting` and the reel to `waiting`. Nothing failed, no rework round was spent, and `run`/`retry` resumes it later. Same shape as the daily voice-quota gate, one exit code more general.
- **Deliverable means PASS:** the engine only reports `overall=passed` when the final review file (`reel-review.json`) says `PASS`. A hand-repaired render whose review still says `REVISE` is reported as `failed`, with the review stage carrying the reason, and `status` prints `deliverable=no`.

