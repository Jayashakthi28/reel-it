# Getting started (technical guide)

All commands below run from the root of a local clone of this repository.

Make researched, character-led short-form reels with AI agents — with quality gates and a learning loop.

`reel-it` is a pack-driven pipeline (research → fact-check → character-led script →
review gates → scene plan → voice → render → reel review → caption → gated learning) shipped
as 20 Agent Skills, a Claude Code plugin, a small TypeScript runner, Python media
tools, and a Remotion renderer template. Channel specifics — characters, language,
sources, style, voices — live in a swappable **channel pack**, never in the core.

## What you get

- **Staged skills for the whole job:** discovery, fact-checking with broadcast-safe
  wording, concept ranking, panel script review, scene planning, voice and sound
  direction, reel review, and a distill/regress/promote learning loop.
- **Gates that block, in code where it counts:** generators never review their own
  work, fact-check verdicts bind what writers may say, and mechanical
  bounds/props/audio/render checks run as commands, not advice.
- **A documented model scorecard:** every stage attempt is recorded and ranked by
  first-pass pass rate, cost and time per passed output; the orchestrator picks the
  model that needs the least rework, free-tier models first, paid as last resort.
- **A runnable example pack** ("Kitchen Science": two fictional characters, English)
  you can copy, edit, and drive with the bundled engine or your own agent.
- **Two install routes, one skills tree:** Claude Code plugin, or standard Agent
  Skills for other agents — no duplicated logic.

## What this is not

- Not an auto-poster by default. A human reviews every render (S13) and approves
  it; `engine/publish` can then upload that approved reel to Instagram or YouTube
  when you enable a target — see [`docs/publishing.md`](publishing.md).
- Not tied to one model, agent, voice vendor, or language. Models live in config;
  voices and language live in the pack.
- Not a media library. No audio/video assets are bundled; audio is generated or
  fetched locally by the tools, and fonts/Remotion arrive as dependencies.
- No engagement guarantees. The learning loop proposes scoped lesson edits from
  evidence and only promotes them after golden-set regression passes and a human
  approves — it does not promise results.

## Install

### Claude Code (plugin)

```text
/plugin marketplace add Jayashakthi28/reel-it
/plugin install reel-it@reel-it-plugins
```

This adds the `/reel-it:*` commands (`new-reel`, `run-reel`, `reel-status`, `learn`,
`add-source`, `add-topic`, `add-inspiration`), the skills under the `reel-it:`
namespace, and thin reviewer subagents. Update later with
`/plugin marketplace update reel-it-plugins`.

### Other agents (Agent Skills)

Requires Node ≥ 22.20 for the installer CLI:

```bash
npx skills add Jayashakthi28/reel-it
```

No installer? Copy or symlink the `skills/*` folders into your agent's skills
folder — for example `.agents/skills/` in a project, or `~/.claude/skills/` for a
user-level Claude Code install. Per-agent paths are listed in the
[`skills` CLI agent docs](https://github.com/vercel-labs/skills/blob/main/docs/agents.md).

## 5-minute quick start — first output, no API key

From a local clone of this repo. Nothing below needs a key or a network call to a
model provider: the engine dry run only plans stages, and the renderer example
uses placeholder timing with silent audio.

**1. Engine dry run with the example pack**

```bash
npm install
SMOKE=$(mktemp -d)
node --experimental-strip-types engine/pipeline/cli.ts new example onion-tears \
  --concept packs/example/golden/inputs/kg-onion-tears.md --content-root "$SMOKE/content"
node --experimental-strip-types engine/pipeline/cli.ts run onion-tears --dry-run \
  --content-root "$SMOKE/content"
node --experimental-strip-types engine/pipeline/cli.ts status onion-tears \
  --content-root "$SMOKE/content"
```

Expected: a plan for `onion-tears` covering stages S4a–S12 (story, comprehension gate,
script, review panel, scene plan, mechanical gates, voice, sound, render, reel review),
the launcher shown as `manual`, models shown as `(none)` until you configure real model
ids, and `status` reporting every stage `pending`. The optional `S2b` mechanism hunt is
listed as not enabled; add `--enable-stage S2b` (or engine-config `optionalStages`) to
run it. See [`engine/README.md`](../engine/README.md) for launchers and model config.

**2. Render the bundled example (placeholder timing, silent track)**

```bash
cd templates/remotion-project
npm install
npm run fixture -- --id=example --silent
npm run render:example
npm run render:cover:example
npm run check-cover -- example
```

Expected: `out/example.mp4` — a short vertical render of the 4-scene Kitchen
Science sample, with timing estimated from caption length instead of recorded
voice — and `out/cover.png` (`1080×1920` comic reel cover checked against 1:1
and 4:5 profile-grid crops by `check-cover`). Run `npm run check-props -- example`
and `npm run check-bounds -- example` any time to re-check the sample against the
theme gates. The template's [`RENDER.md`](../templates/remotion-project/RENDER.md)
documents every render command.

**3. Real path (needs keys and model config)**

Copy `config/agents.example.yaml` to `config/agents.yaml` and replace the model
placeholders (see [Configuration](#configuration) below), and put the TTS key for
your chosen engine in your environment or project-root `.env` — key names only:
`GEMINI_API_KEY` (starter cast), `ELEVENLABS_API_KEY`, `SARVAM_API_KEY`. Then, in
Claude Code:

```text
/reel-it:new-reel example <reel-id> <concept-or-topic>
/reel-it:run-reel <reel-id>
/reel-it:reel-status <reel-id>
```

Other agents: invoke the `make-reel` skill, or drive the engine with the `manual`
launcher (`prepare` prints each stage prompt for your agent to execute). Voice QA
note: TTS QA and word timings use `mlx-whisper`, which is Apple Silicon only; on
other platforms run the voice stage with `--no-qa`.

## Portal (`reel-it portal`) — local review & publish desk

A local web portal for watching reels, reading every stage prompt and review,
and approving/publishing. It reads the same content root as the engine, resolves
the final render the same way, and calls the publisher CLI (it is disabled with
a clear message until `engine/publish/cli.ts` exists).

```bash
node --experimental-strip-types portal/server.ts --project-root . --port 4377
```

Open the printed `http://127.0.0.1:4377/?token=...` URL. The server binds
loopback only, generates a fresh session token per start, and requires it on
every mutating request. Dashboard filters, per-stage timelines with run-ledger
wall-clock, readable prompt/review drawers, the script table, story, a seekable
render player, and the publish panel all live there. Full details and the API
are in [`docs/portal.md`](portal.md). Run its tests with:

```bash
node --experimental-strip-types --test portal/tests/
```

## Insights (`npm run insights`) — learn from published reels

`engine/insights` collects per-reel metrics and comments from Instagram and YouTube
for published reels (`collect --due` on a schedule), records your own ratings
(`feedback add <reel-id> --rating 1-5`), prints a deterministic per-view report
ranked against your account's rolling median (`report`), and runs the
`performance-analyst` skill to keep `content/insights/learnings.md` up to date as
soft guidance for the next reels (`analyze`). Off by default; setup, the storage
contract and scheduling are in [`docs/insights.md`](insights.md).

## How channel packs work

A pack is pure data: characters, spoken register and plain-word lists, trusted
sources and claims policy, formats, voices, visual theme, sound cues, living
canon, reel memory, lessons, and golden regression cases. Copy
[`packs/example/`](../packs/example/) to start your own:

```bash
cp -R packs/example packs/my-channel
```

| File | Supplies | Read by |
|---|---|---|
| `pack.yaml` | Channel id, languages, audience, target lengths, file manifest, production defaults (`script_defaults`, `acceptance`, `always_include`, `golden_reels`) | All stages |
| `characters/*.yaml` | Role bindings (asker/expert/…), personality, catchphrases, voice refs, poses | S2b–S8, S12 |
| `language.yaml` | Register rules, `plain_words` (`everyday` / `never_use` / `gloss_once`), CTA lines, speech rate | S1, S3–S5, S8, S9, S11 |
| `caption.yaml` | Post-caption policy: hook/hashtag/emoji limits, banned tags, sign-off, pack-required lines | S12c |
| `domain.yaml` | Topic areas, tiered source whitelist, claims policy | S1, S2, S2b, S3r, S5 |
| `formats.yaml` | Enabled formats (F1–F7, story), role-to-character bindings, per-format beats | S3, S4a, S4, S6 |
| `voices.yaml` | Character-to-TTS-engine voice mapping (library voices) | S8, S9 |
| `theme/` | Palette, fonts, caption style, cover defaults (`theme/cover.json`), background/prop inventory, prop lexicon | S6, S7, S11, S12, S12a |
| `sound/` | Music beds, ambience and SFX cue names, per-pack levels | S10, S12 |
| `world-state.md` | Living canon: locations, cast state, running phrases | S3–S5, S12, S16 |
| `catalog.json` | Reel memory for novelty and callback checks | S1, S3, S3r, S5 |
| `acceptance.yaml` | The numbers a finished reel must meet (pace, story shape, production) | S12 |
| `house-rules.md` (any `always_include:` file) | Standing rules quoted verbatim into every stage prompt | All stages |
| `lessons/*.md` | Pack-scoped craft lessons, promoted via the learning loop | Owning stage |
| `golden/` | Known-good/known-bad regression cases for S17, plus accepted `golden_reels` shape examples | S17, S4a, S4, S6, S12 |

Core formats reference **roles**, never character names, so swapping characters
needs no core changes. Never put a `SKILL.md` inside a pack. Full guide:
[`docs/packs.md`](packs.md).

## Review gates

Gates are the point of the framework: editorial gates catch weak hooks, jargon,
and unverified claims before any audio/render spend; mechanical gates verify the
artifact in code. Full table: [`docs/gates.md`](gates.md).

| Gate | Stage | Checks | If it fails |
|---|---|---|---|
| Fact compliance | S2, S5 | Writers may state only `VERIFIED`, `FIX` (corrected wording), or `TRADITIONAL` claims; `REJECT` and unsourced numbers block | Nugget dropped or wording bound |
| Generator ≠ reviewer | S3r, S4b, S5, S7r, S12 | Review model must differ from the generator model; the runner enforces it | Stage refuses to run |
| Story & comprehension | S4a, S4b | Prose story with a situation, one turn and a place per line; a different model retells it blind and must answer who/where/what already happened/what is learned and why | `REVISE` with exact story-line fixes → `S4a` (max 3, then drop) |
| One turn | S3r, S4, S5 | One non-obvious mechanism per reel; other teaching lines only as the routine it implies; ≤25 words per fact line; learn-new ≤15 words, one fact | `REVISE` / `BACKLOG` |
| Plain words | S4, S5 | Words outside the pack's `everyday` list need a plain replacement or a same-line gloss (`never_use` is banned) | `REVISE` with exact line fixes |
| Hook + one ask | S4, S5 | Concrete object/number in the first 1–3 s, visible payoff by 15 s, exactly one ask after the payoff | `REVISE` (max 3 rounds, then drop) |
| Bounds / props | S6g, S11 | `meta.format`/`meta.pace_profile` equal the pack's `script_defaults`; captions inside the safe zone; every named object visible or in `needs_asset[]`; audio/shot continuity | Fix the scene plan or create the asset (S7) |
| Voice QA | S8, S9g | Dry-run verifies exactly 1 TTS request per take; turn-coverage, clip gate, and a two-sided pacing gate; no speed-up (`atempo = 1.0`); exit code 75 holds the stage instead of failing it | Re-align or re-take within quota, or resume the held stage |
| Reel review | S12 | Vision check of the render, watch-through, `pacing.py` measurements judged against the pack's `acceptance` numbers, one-turn and CTA checks | Each blocking defect routes to its owning stage; no PASS means no deliverable |
| Cover | S12a | 3 hook variants (`<=6` words, plain words, curiosity gap); `check-cover` (1:1 & 4:5 grid-safe area, `minGlyphPx`, WCAG `>=4.5` contrast, zero face/text overlap, PNG format/size); independent vision model review | Fix `cover-brief.json` and re-render before human review |
| Caption | S12c | 3 post-caption variants; deterministic checker (hook/total length, hashtag count/format/ban list, banned words, pack-required lines) then a different-model rubric pick (hook, clarity, honesty vs the reel, plain words, ask discipline, hashtag quality, length); spoken ask never repeated, exactly one caption follow/save CTA | Rewrite with exact line fixes (max 2 rounds), then escalate to human review |

## Architecture

Stages communicate only through artifacts on disk, so any stage's agent or model
can be swapped via config. Dashed = planned.

```mermaid
flowchart TD
  T[Topic brief] --> S1[Research<br/>scout · S1]
  S0[Reference study<br/>inspiration-analyst · S0, manual URLs] -.-> S1
  S1 --> S2[Fact-check<br/>fact-checker · S2]
  S2 --> G2{{Claims verified?}}
  G2 -->|drop nugget / fix wording| S1
  G2 -->|yes| S3[Concepts<br/>concept-lead · S3]
  S3 --> S3r[Concept judge<br/>concept-judge · S3r]
  S3r -->|shortlisted| S4a[Story<br/>story-writer · S4a]
  S2b[Mechanism hunt<br/>deeper-fact · S2b, optional] -.-> S4a
  S4a --> S4b{{Comprehension gate<br/>comprehension-check · S4b<br/>blind read of the prose}}
  S4b -->|REVISE| S4a
  S4b -->|PASS| S4[Script from the story<br/>script-writer · S4]
  S4 --> S5{{Script review panel · S5<br/>listener · fact-compliance<br/>engagement · continuity}}
  S5 -->|REVISE, max 3 rounds| S4
  S5 -->|PASS| S6[Scene plan<br/>scene-director · S6]
  S6 --> S6g{{Mechanical gates<br/>script defaults · prepare · bounds · props}}
  S6g -->|PASS| S7[Props if needed<br/>prop-artist · S7]
  S7 --> S8[Voice plan<br/>voice-director · S8]
  S8 --> S9[TTS + QA gates<br/>tools/tts · S9/S9g]
  S9 --> S10[Sound mix<br/>sound-designer · S10]
  S10 --> S11[Render<br/>Remotion template · S11]
  S11 --> S12{{Reel review<br/>reel-reviewer + pacing · S12}}
  S12 -->|blocking defect to owning stage| S4
  S12 -->|PASS| O[Reel + review notes]
  O --> S13[Human review · S13]
  S13 -.->|planned| S14[Policy gate + publisher<br/>official API · S14]
  S14 -.->|planned| S15[Engagement analyst · S15]
  S15 -.->|planned signals| L[Learning loop<br/>distiller S16 → regression-eval S17]
  S13 --> L
  L -->|approved lessons only| S4
  PK[(Channel pack<br/>characters · language · sources · theme · voices)] -.-> S1
  PK -.-> S4
  PK -.-> S8
  PK -.-> S11
```

Deep dive: [`docs/architecture.md`](architecture.md) (stage table, file
contracts, runtime adapters). Learning loop: [`docs/learning-loop.md`](learning-loop.md).
Diagram source: [`docs/assets/architecture.md`](assets/architecture.md).

A panel `REVISE` normally sends the script back to `S4`. When a blocking defect names
an earlier stage in that reel's graph (for example the story stage `S4a`), the
review goes to the **earliest** such stage instead: it and everything after it are
reset, and the defects become that stage's fix note. The three-round limit still
applies.

## Configuration

**Stage models.** Copy [`config/agents.example.yaml`](../config/agents.example.yaml)
to `config/agents.yaml` in your project and replace the `<your-...>` placeholders
with model ids your agent runtime understands. Model names live only in config —
never in skills or code — and a reviewer model must differ from its generator.

**Post-caption policy.** Length, hashtag, emoji, sign-off, and required-line rules live in the pack's `caption.yaml` (the example pack caps hashtags at 5 — the stricter of Instagram's two published figures; see `skills/caption-writer/references/instagram-limits.md`). Check any drafted caption deterministically before the reviewer pick:

```bash
python3 skills/caption-writer/scripts/check_caption.py <caption.instagram.txt> \
  --pack packs/<channel>/caption.yaml --language packs/<channel>/language.yaml
```

**Engine launcher.** Copy `engine/config.example.json` to `reel-it.config.json` in
your project root (or `engine/config.json` next to the engine) and pick a launcher:

| Launcher | Behaviour |
|---|---|
| `manual` (default) | Prints each stage prompt for your own agent; finished outputs are adopted on the next run. Works in any agent host. |
| `command` | Runs your configured agent CLI as an argv template (never through a shell). |
| `paseo` | Optional adapter for a locally installed binary of that name; nothing else needs it. |
| `fake` | Canned outputs for tests and dry runs. |

Environment overrides (names verified in `engine/pipeline/config.ts`):
`REEL_IT_LAUNCHER`, `REEL_IT_CONFIG`, `REEL_IT_COMMAND`, `REEL_IT_COMMAND_JSON`,
`REEL_IT_ROUTER_CLI` (optional external model-router CLI), `REEL_IT_PASEO_BIN`,
`REEL_IT_SCORECARD`, `REEL_IT_MODEL_SELECTION`, `REEL_IT_MODEL_PRICES`,
`REEL_IT_OPTIONAL_STAGES` (enable optional stages such as `S2b`),
`REEL_IT_INLINE_CAP` (cap for non-binding includes) and `REEL_IT_MAX_PROMPT_CHARS`
(a composed prompt over this fails loudly instead of being clipped).
Tool paths can be redirected with `REEL_IT_RENDER_DIR`, `REEL_IT_AUDIO_DIR`,
`REEL_IT_SOUND_DESIGN`, and `REEL_IT_REVIEW_DIR`. `ttsDailyLimit` in the engine
config caps daily voice requests the runner will spend (`0` = unlimited).

**Pack-declared production defaults.** A pack can make its taste binding instead of
leaving it to a prompt (`pack.yaml`): `script_defaults` (the `meta.format` /
`meta.pace_profile` the scene plan must carry — checked by the S6g gate),
`acceptance` (the numbers the final review judges against), `always_include` (files
quoted verbatim, in full, into every stage prompt) and `golden_reels` (accepted reels
quoted as shape examples). An `always_include` file is never clipped; a file that
pushes a prompt past the safety limit fails the run with an error naming it. Details:
[`docs/packs.md`](packs.md).

**Optional stages and holds.** A `stages.yaml` entry marked `optional: true` runs
only when enabled (`optionalStages` in the engine config, `REEL_IT_OPTIONAL_STAGES`,
or `--enable-stage <id>`); `S2b deeper-fact` ships that way. A tool command that
exits `75` (`EX_TEMPFAIL`) holds the reel in `waiting` instead of failing it, and a
later `run`/`retry` resumes it. A reel is reported `passed` only when
`reel-review.json` says `PASS`.

**Model choice and scorecard.** The runner records every stage attempt (verdict,
rework rounds, tokens, cost, wall time, quota/rate-limit errors) in
`content/ledger/runs.jsonl` and picks each stage's model from that evidence instead
of a fixed guess. Two optional config files drive it:

- `config/model-selection.yaml` — quality/cost/time/failure weights, Bayesian prior and
  trust threshold, spend tier (`free_only` | `free_first_paid_fallback` (default) |
  `any`), seeded exploration rate, manual pins, per-role allow/avoid lists.
- `config/model-prices.yaml` — USD per 1M tokens; `free` is allowed; unlisted models
  are unknown, never zero.

```bash
cp config/model-selection.example.yaml config/model-selection.yaml
cp config/model-prices.example.yaml config/model-prices.yaml
npm run scorecard        # writes docs/model-scorecard.md + content/scorecard.json
node --experimental-strip-types engine/scorecard/cli.ts pick --role write --stage S4
node --experimental-strip-types engine/pipeline/cli.ts scoreboard  # per stage x model + recommendations
```

`pipeline scoreboard` answers the owner-facing question — which model does better on
each stage on quality, time and cost — and writes `content/insights/model-scoreboard.{json,md}`.
`--since 30d`, `--stage S5`, `--json` and `--suggest-prefs` (a review-only preferences diff)
are available. Guide: [`docs/models.md`](models.md).

The default spend tier tries free models first and keeps paid models at the tail of
the fallback chain. With `REEL_IT_ROUTER_CLI` set, an external router owns the pick
(`pick ... --role ... --explore --json`, alternatives become the fallback chain) and
receives every stage grade; the local scorecard still records what happened. Full
guide: [`docs/model-selection.md`](model-selection.md).

**API keys (env var names only).** For cloud TTS engines, set the key for the
engine your pack selects: `GEMINI_API_KEY` (starter/example cast),
`ELEVENLABS_API_KEY`, or `SARVAM_API_KEY` — in your shell environment or a
gitignored project-root `.env`. Keys are sent only as request headers and must
never be committed or placed in pack files. The Claude Code manifest also
declares optional `userConfig` values (`channel_pack`, sensitive `tts_api_key`);
generic-agent installs use the environment variables above.

**What needs network:** model-provider calls by your agent, cloud TTS (when a
cloud engine is selected), and first-run dependency/font downloads. The quick
start above needs none of those beyond `npm install`. Voice QA uses local
`mlx-whisper` on Apple Silicon; elsewhere the voice stage runs with `--no-qa`.

## Skills catalogue

The canonical logic lives in flat `skills/<name>/SKILL.md` folders (the only copy);
Claude Code `agents/*.md` are thin wrappers over the reviewer skills.

| Skill | Stage | What it does — use when… |
|---|---|---|
| `make-reel` | orchestrator | Runs S0–S17 end to end and enforces the gates — use when starting any reel from a topic or concept. |
| `inspiration-analyst` | S0 | Measures a public reference or your own render into pattern cards — use when studying a reference. |
| `scout` | S1 | Gathers 12–18 checkable nuggets with mechanisms and opened sources — use for a discovery batch. |
| `fact-checker` | S2 | Verifies claims against opened sources and issues verdicts plus broadcast-safe wording — use before any writing. |
| `concept-lead` | S3 | Turns verified nuggets into 8–12 ranked concepts, each with one turn and a ≤15-word learn-new sentence — use after fact-checking. |
| `concept-judge` | S3r | Scores concepts on hook, novelty, one turn, producibility and shortlists — use to filter before scripting (different model than `concept-lead`). |
| `deeper-fact` | S2b (optional) | Hunts the non-obvious mechanism behind one concept with two independent sources — use when a teaching reel needs a turn worth repeating. |
| `story-writer` | S4a | Writes the prose story first: what the viewer learns, who/wants/problem/turn/ending, story and translation, on-screen objects with a place per line, beat timing, joke ledger — use before any script exists. |
| `comprehension-check` | S4b | Reads only the story prose and must answer who is talking, where, what already happened, what is learned and why — use as the blind gate on the story (different model). |
| `script-writer` | S4 | Converts the approved story into a speaker-tagged script within fact, register, hook, one-turn and one-ask rules — use after the story gate passes. |
| `review-listener` | S5 | Blind-retelling, plain-word and learn-new gate — use to panel-review a script as a first-time listener. |
| `review-fact-compliance` | S5 | Line-by-line claim trace against fact-check wording — use to panel-review a script for drift. |
| `review-engagement` | S5 | Hook, payoff timing, one turn, running phrase, single ask, ending — use to panel-review retention. |
| `review-continuity` | S5 | Canon, catalog novelty, callback and character-fit audit — use to panel-review world consistency. |
| `scene-director` | S6 | Packages the approved script verbatim into `script.json` scenes/shots/props — use after script PASS. |
| `prop-artist` | S7 | Creates missing assets in pack style and registers them — use when gates report `NEEDS-ASSET`. |
| `voice-director` | S8 | Plans delivery, pronunciation and the 1-request dry-run voice plan — use before spending TTS quota. |
| `sound-designer` | S10 | Plans ambience, SFX, ducked beds and the loudness master — use to build the mix. |
| `reel-reviewer` | S12 | Vision + watch-through + pacing audit of the render — use as the final gate before human review. |
| `cover-designer` | S12a | Picks a `<=6`-word plain-word curiosity hook (3 scored variants), writes `cover-brief.json`, renders the `1080×1920` Remotion `Cover` still, and gates grid crops/contrast/face overlap with `check-cover` + independent vision review. |
| `caption-writer` | S12c | Writes the two post captions for a reviewed reel — an Instagram caption (≤125-char hook, why-recap lines, one caption-only ask, 3–8 hashtags) and a different YouTube Shorts description (≤100-char searchable hook, summary, 3–5 hashtags incl. `#Shorts`) — as 3 variant pairs for a different-model pick; pack-configurable disclosure. Use after reel review passes, before human review. |
| `performance-analyst` | S15 | Explains what worked and why from the insights report, sampled comments and all human feedback, and writes evidence-backed learnings with one-variable tests — use for `insights analyze`. |
| `distiller` | S16 | Turns feedback and review defects into scoped lesson proposals — use to start the learning loop. |
| `regression-eval` | S17 | Replays golden cases in a shadow copy and gates promotion — use after `distiller`, before any lesson edit. |

S9 (TTS synthesis) and S11 (render) are tools, not skills: [`tools/tts/`](../tools/tts/README.md)
and [`templates/remotion-project/`](../templates/remotion-project/README.md).

## Status and roadmap

**v0.1.0.** Shipped: discovery-to-review skills (manual reference study at S0;
scout → fact-check → concepts → judge → story → comprehension gate → script → panel →
scenes), the engine runner (S4a–S12, optional S2b, manual/command launchers),
TTS/sound/measure tools, the Remotion template with a runnable example, human review
(S13), and the gated learning loop (`distiller` → `regression-eval` →
human-approved promotion).

Planned (not in v0.1): the autonomous loop — S0 auto inspiration discovery, an S13
policy gate that can auto-approve eligible reels, S14 scheduled auto-posting via
the official Instagram API, S15 insights-driven engagement learning feeding the
distiller, and a user control plane/scheduler that drives the loop (the steering
commands `/add-source`, `/add-topic`, `/add-inspiration`, `/learn` already edit
pack files today). Details and guardrails: [`docs/roadmap.md`](roadmap.md).

Known limits in v0.1: tool stages need local installs (`uv`, `npm`, `ffmpeg`);
the engine's S9g gate checks voice outputs exist while deeper audio QA lives in
the TTS tools; S7r vision review runs as part of the prop-artist stage rather
than as a separate engine stage.

## Contributing

Read [`CONTRIBUTING.md`](../CONTRIBUTING.md) and [`AGENTS.md`](../AGENTS.md) first.
Before opening a PR, run the full validation (plugin manifest, skill
frontmatter, leak scan, engine/tool tests, template lint — no API keys needed):

```bash
./scripts/validate.sh
```

Non-trivial choices (tools, contracts, gates, packaging) need an ADR in
[`docs/decisions/`](decisions/) — see the template there.

## Acknowledgements

README method adapted from [readme-crafter-skill](https://github.com/linhai0872/readme-crafter-skill) (MIT).

## Licence

MIT — see [`LICENSE`](../LICENSE). Exceptions and third-party terms:

- The renderer template's own code is MIT, but its Remotion dependencies are
  under the [Remotion Company License](https://www.remotion.dev/license), not MIT.
- Fonts (e.g. Fredoka, Nunito, Plus Jakarta Sans) are loaded from Google Fonts
  under the SIL Open Font License (OFL) and are not bundled.
- No media files are bundled in v0.1. Audio is generated or fetched locally by
  the tools under their own source licences; check those terms before publishing.
