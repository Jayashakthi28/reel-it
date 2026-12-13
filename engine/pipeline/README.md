# engine/pipeline — per-reel stage runner

A deterministic Node/TypeScript CLI that drives one reel through stages
S4 → S5 → S6 → S6g → S7 (only when S6g reports `NEEDS-ASSET`) → S8 → S9 → S9g → S10 → S11 → S12 → S12a (cover) → S12c (caption).
It is channel-neutral: no channel-specific names, languages or domains appear
here. Everything per-channel comes from a pack; stage logic comes from
`skills/` in the plugin root. See `../README.md` for roots, launcher and model
configuration.

## How to run

```bash
node --experimental-strip-types engine/pipeline/cli.ts new <pack> <reel-id> --concept <path>
node --experimental-strip-types engine/pipeline/cli.ts run <reel-id> --dry-run
node --experimental-strip-types engine/pipeline/cli.ts prepare <reel-id>   # manual: print next prompt
node --experimental-strip-types engine/pipeline/cli.ts next <reel-id> [--force-tools]
node --experimental-strip-types engine/pipeline/cli.ts run <reel-id> [--until S12] [--no-grade] [--force-tools]
node --experimental-strip-types engine/pipeline/cli.ts retry <reel-id> [--from <stage>]
node --experimental-strip-types engine/pipeline/cli.ts status <reel-id>
node --experimental-strip-types engine/pipeline/cli.ts ledger <reel-id>
node --experimental-strip-types engine/pipeline/cli.ts scout --pack <pack> [--dry-run] [--adopt]
node --experimental-strip-types engine/pipeline/cli.ts daily --pack <pack> [--max-parallel N] [--dry-run]
```

`scout` and `daily` are the nightly/daily cadence documented in `../../docs/daily.md`.

- Node ≥ 22 runs the `.ts` files directly via type stripping.
  `js-yaml@4.3.2` (pinned in the repo-root `package.json`) is the only dependency.
- `--project-root` (default cwd) holds the user project's `packs/`, `content/`
  and `config/`; `--plugin-root` (default: this installation) holds `skills/`,
  `packs/example`, `tools/` and the renderer template.
- `--content-root <path>` (default `<project-root>/content`) prefixes every reel
  path and quota state, so dry-runs and tests can use a temp root. Smoke test:

```bash
node --experimental-strip-types engine/pipeline/cli.ts new example onion-tears \
  --concept packs/example/golden/inputs/kg-onion-tears.md --content-root /tmp/reel-it-smoke/content
node --experimental-strip-types engine/pipeline/cli.ts run onion-tears --dry-run --content-root /tmp/reel-it-smoke/content
```

- Tests (fake/manual/command launchers, temp dirs, no network, no external
  binary): `node --test engine/` (or `npm test`).
- Exit codes: `0` ok/passed/dropped/manual-prepared, `1` a stage failed,
  `2` usage, `3` waiting for daily voice quota.

## Files

| File | Concern |
|---|---|
| `cli.ts` | argument parsing, wiring, exit codes (includes `retry`) |
| `runner.ts` | the state machine: transitions, REVISE loop, S12 routing, quota refusal, recovery |
| `state.ts` | `pipeline.json` schema, load/save, resume helpers |
| `stages.ts` + `stages.yaml` | stage definitions (data, not code) |
| `fingerprint.ts` | tool-stage reuse: fingerprint sidecars + legacy mtime rule |
| `prompt.ts` | prompt composition: binding pack files in full, non-binding includes capped, stage-scoped `soft_include` guidance (capped, omitted when absent), an over-limit prompt fails loudly |
| `launcher.ts` | `Launcher` interface, manual/command/fake adapters |
| `adapters/paseo.ts` | optional adapter for a locally installed binary |
| `runtime.ts` | launcher/resolver/grader factories from engine config |
| `models.ts` | model resolution from agents config + optional external router, grading |
| `paths.ts` | plugin/project/content root and pack resolution |
| `config.ts` | engine config (`launcher`, `command`, `routerCli`, `ttsDailyLimit`, `pipelineDir`, `dirs`, `inlineCap`, `maxPromptChars`, `cadence`, paseo options) |
| `quota.ts` | daily voice-request quota |
| `plan-store.ts` | plan-file reads/writes, dedupe, selected picks, daily summaries |
| `scout.ts` | nightly topic scout: pack inputs, schema validation, retries, picks |
| `daily.ts` | daily showrunner: create/run selected reels within voice and publish budgets |
| `ledger.ts` | per-stage cost ledger + totals |
| `tryout.ts` | practice-fixture model trials in a sandbox: mechanical gates + proven-model judge, router feedback, per-stage bans, promotion into `proven_models` (see `docs/tryouts.md`) |

## State machine

- Each stage records: `status` (`pending|running|passed|failed|revise|dropped|skipped|waiting-quota`),
  `round`, `gateFixes` (fix rounds a mechanical gate drove, counted apart from `round`),
  `model`, `agentId`, `startedAt`/`finishedAt`, artifact paths, `reviewPath`, `verdict`.
- Resumable: re-running continues where it stopped; a stage left `running` by a crash is re-run.
- S5 panel verdicts aggregate the four reviewer agents: any `DROP` drops the reel;
  any `REVISE` sends the script-writer (S4) back with the collected `line_fixes[]`
  (injected into the next S4 prompt), max 3 rounds, then the reel is dropped.
  When a blocking defect names an earlier stage in this reel's graph (for example
  `owning_stage: S4a`), the REVISE goes to the **earliest** such stage instead:
  that stage and everything after it are reset (`retry --from` semantics, rounds
  bumped) and the defects become its fix note. With no earlier `owning_stage`,
  behaviour is unchanged.
- S12 `REVISE` with a blocking defect resets from the defect's `owning_stage` onward
  (rounds bumped) and re-runs to S12.
- S6g scans `script.json` after the mechanical gates; `NEEDS-ASSET` there un-skips S7.
- Tool stages (`kind: tool`) are reused when their declared outputs exist and their
  fingerprint (filled command + declared input contents) matches the sidecar under
  `<reel>/.fingerprints/<stage>.json`: the command does not run, the stage is
  `passed` with verdict `REUSED`, and the pipeline ledger records `reused: true`.
  A stage with no sidecar is reused only when the oldest output is strictly newer
  than the newest input (legacy rule, then the sidecar is backfilled). Reuse is
  decided before the S9 quota gate, so a preserved voice run spends nothing;
  `--force-tools` skips reuse. Full format: `../README.md`.
- S9 checks the quota before spending (a reused S9 is decided first and spends nothing); when spent, the stage is `waiting-quota` and the run stops.
- Manual launcher: an agent/panel stage whose outputs are all present on disk is
  adopted (gates + post-processing run) instead of being launched; missing outputs
  prepare a prompt and stop with the stage left pending.

### Recovery (bounded retries, logged as rework)

A recoverable failure gets a fix round instead of failing the reel:

- **Gate stage failure** (`S6g` gate output, e.g. `N MISSING-IN-SCENE`): the exact
  gate stdout/stderr goes into a fix-round prompt for the owning agent stage
  (`fix_owner` in stages.yaml, else the nearest preceding agent whose
  `review_stage` is that gate — `S6` for `S6g`). The owner reruns, then the gate
  reruns, for up to **3 gate fix rounds per owner**. That budget is kept apart
  from the owner's review rounds (`stage.gateFixes`), because a mechanical
  contract error is still fixable after the review loop has spent its rounds; a
  human `retry` starts the gate budget over.
- **Agent stage's own gate/command failure** (`S8`'s 1-request gate, `S12a`'s
  `check-cover`): same stage gets a fix round with the gate output.
- **Missing/invalid review JSON** (panel reviewer, `S12`): retry the same model
  once with the schema error, then the next fallback models; never a hard fail on
  a single malformed file.
- **No outputs from an agent stage**: the model is graded 2 ("no outputs") and
  recorded as a scorecard failure, excluded for the rest of the run, and the
  stage retries with the next candidate; exploration is disabled for that stage.
- **Dropped** after max review rounds stays dropped; `dropped-reason.md` (last
  blocking items) is written next to the reel and noted in the scorecard.

Each retry is recorded in the failed attempt's `ledger[].recoveries[]`
(attempt, reason, model) and as a failure record in `content/ledger/runs.jsonl`,
so the scorecard counts reworks. In manual mode a fix round writes a corrective
prompt and leaves the stage pending.

`retry <reel-id> [--from <stage>]` resets failed/running stages (or the named
`<stage>` and every later stage) to pending while keeping passed work, so a
stopped run resumes with `run`/`next`. `--from` never resets an upstream stage
(passed, failed or dropped), so preserved tool outputs are reused by the
fingerprint rule above; a reset tool stage is reused too when its fingerprint
still matches, so add `--force-tools` to the following run when it must execute.
Without `--from` it also works when a stage is failed but `overall` is still
`running`; a no-op retry reports that and changes nothing. A dropped reel still
needs `--from <stage>` so the dropped stage is redone.

## stages.yaml format

One entry per stage id:

```yaml
- id: S4                      # stage id (S4..S12)
  kind: agent                 # agent | panel | gate | tool
  agent: script-writer        # skill dir under plugin skills/ (agent/panel kinds)
  agents: [review-listener]   # panel only: one reviewer agent per entry
  config_key: script-writer   # key into the agents config for model choice
  review_stage: S5            # stage that judges this one (documentation/routing)
  conditional: needs-asset    # optional: only run when S6g reported NEEDS-ASSET
  tool: tts                   # tool stages only
  tts_requests: 1             # tool stages only: quota units spent per run
  inputs: ["{concept}"]       # paths handed to the prompt composer
  outputs: ["script.md", "reviews/script-writer.json"]   # relative to the reel dir
  gates:                      # shell commands, run after the stage (cwd = project root)
    - "npm --prefix {videoDir} run -s check-continuity -- {reel}"
  commands:                   # tool stages: the work itself (shell, cwd = project root)
    - "uv run --project {ttsDir} python {ttsDir}/synth.py {reelDir}/script.json --out {reelDir}/voice"
```

Placeholders: `{reel}` `{pack}` `{reelDir}` `{contentRoot}` `{projectRoot}`
`{pluginRoot}` `{repoRoot}` `{toolsDir}` `{ttsDir}` `{videoDir}` `{packDir}`
`{skillsDir}` `{concept}`. `{videoDir}` defaults to
`<plugin-root>/templates/remotion-project` and `{ttsDir}` to
`<plugin-root>/tools/tts`, but a project can override both (and add arbitrary
named dirs) in the engine config `dirs` map — see "Extending for your own
tools" below. An optional top-level `vars:` map in stages.yaml adds more
placeholders. Input/output paths resolve against the reel dir and must stay
inside the reel/project/content roots (`{projectRoot}/...` absolute forms are
accepted); an escaping path fails the stage.
S5 is a `panel`: four reviewer agents, each must differ from the S4 model, and
their verdicts aggregate as above. S6g/S9g are `gate` stages (shell only).
S9/S10/S11 are `tool` stages (shell only, model recorded from config).
S12a (cover-designer) and S12c (caption-writer) are post-review agent stages
gated by `check-cover` and the caption checker respectively.

Optional stage fields: `needs_vision: true` (the stage only runs on
vision-capable models), `generator_stage: S11` (this stage reviews that
stage's output, so its model must differ), `vision_fallback: manual`, and
`fix_owner: S6` on a gate stage (which agent stage must fix that gate's failure;
defaults to the nearest preceding agent whose `review_stage` is this gate).

## Extending for your own tools

A project that already owns a renderer/TTS toolchain does not need a wrapper
script around the engine — override the stage graph and the tool dirs:

1. Copy `stages.yaml` to `<project>/config/reel-it/stages.yaml` (picked up
   automatically), or point `--pipeline-dir <dir>` / engine-config
   `"pipelineDir"` at a directory containing your `stages.yaml` (a path to
   the file itself also works). Precedence: `--pipeline-dir` > config
   `pipelineDir` > `<project>/config/reel-it/stages.yaml` > bundled graph.
   The graph is validated at load (unique ids, valid kinds, list shapes).
2. In `reel-it.config.json`, set `"dirs": { "ttsDir": "...", "videoDir": "...",
   "rendersDir": "..." }` to point command templates at your tools. Values
   may be absolute, project-relative, or use `{projectRoot}` placeholders;
   `--tts-dir`/`--video-dir` flags override just those two.
3. Outputs may live outside the reel dir, e.g. `"{projectRoot}/renders/{reel}.mp4"`,
   as long as they stay inside the project root.

## Prompt composition

For each agent launch the runner writes `prompts/<stage>-<agent>-r<round>.md`
under the reel dir, composed from: the skill's `SKILL.md`, its
`references/rubric.md` (if present), its `references/lessons.md` (if present),
the pack's `lessons/<agent>.md` (if present), the pack files the skill's
frontmatter names in `reads_from_pack` (paths listed; directories listed, not
dumped), any REVISE `line_fixes`, concrete input/output paths, and a hard
footer (write only the listed outputs, no git, no paid APIs, do the work
yourself in this run).

Manual mode prints exactly this prompt (plus the file list) for the user's own
agent; `prepare` does the same without running tool/gate stages.

## Launchers

Selected by engine config `launcher` (`../config.example.json`), overridable
with `--launcher` or `REEL_IT_LAUNCHER`:

- `manual` (default): print prompt, stop, adopt finished outputs next run.
- `command`: argv template with `{prompt_file}` `{model}` `{title}`
  placeholders (plus `{prompt}` `{stage}` `{agent}` `{cwd}` `{reel_dir}`
  `{round}`), executed via `execFile` argv — never a shell string.
- `paseo`: optional adapter in `adapters/paseo.ts`; needs a locally installed
  binary, nothing else in the engine does. A router pick's provider string and
  variant are passed verbatim (`--provider`, `--model` = provider string minus
  its harness segment, `--thinking`); without a router pick the provider is
  derived from the model id (`opencode/<m>`, `opencode-go/<m>`,
  `antigravity/<m>` → `opencode/…`). Modes are per-provider
  (`paseoModes`, e.g. `{"opencode": "build", "antigravity": "full-access"}`;
  default `build` for the opencode harness, none otherwise), and
  `paseoWorkspace` adds `--workspace`. Config via `reel-it.config.json`
  (flat keys or a nested `"paseo": {...}` object) or `--paseo-workspace` /
  `--paseo-mode` flags.
- `fake`: canned outputs for tests.

## Models, reviewer≠generator, grading

Model choice per stage, in order (`models.ts`):

1. agents config primary for the stage's `config_key`;
2. optional external router pick (only when `routerCli`/`REEL_IT_ROUTER_CLI` is set);
3. `alt_primary`, then router alternatives, then the config reviewer list,
   then the paid fallback from config — last resort only.

Filtered out: `avoid` entries, `<placeholder>` entries, and — for every review
launch — any candidate canonically equal to the generator's model (provider
prefixes and version suffixes are stripped, so `provider/model-1.2-free` ≡
`model` — including across provider prefixes: `opencode/<model>-free` and
`opencode-go/<model>-free` are the *same* reviewer identity. Do not rely on a
provider-suffix difference to make a reviewer "different"). If nothing
survives, the stage fails loudly instead of self-reviewing.

Dry runs resolve models through the configured resolver exactly like a real
run (router picks are read-only and cost nothing), so the plan shows the real
models — including the router's provider/variant when reported — and checks
reviewers against the generator model the plan itself resolves. `--no-resolve`
forces config-only resolution for an offline plan.

Vision stages (`needs_vision: true` in the agents config or the stage def —
S7, S12, S12a by default) are hard-gated: the router is asked with
`--require-vision`, and candidates are filtered to the vision-capable models
listed in `defaults.vision_models` (stage-level `vision_models` overrides).
A router pick that itself reports vision capability (`vision: true` or an
image/vision capability entry) is also accepted. When nothing vision-capable
remains, the stage does not run a text model: it fails with
`no vision model available …`, or pauses as `awaiting manual vision review`
when `vision_fallback: manual` is set (stage config, agents defaults, or
engine config `visionFallback`).

Grading (skip with `--no-grade`; no-op without a router): after S5 the S4
writer's model is graded; after S12 the owning stage's model (S11 on PASS).
Score rule: no rubric scores → PASS 8, REVISE 4, DROP 2; with scores → their
mean (×2 when the rubric is 1–5), capped to PASS 6–10 / REVISE 2–5 / DROP 1–3.

## Quota

- Limit: `ttsDailyLimit` in the engine config (`0` = unlimited).
- Usage (runtime state): **`<content-root>/.state/quota.json`** — per content
  root, so a temp `--content-root` gets its own isolated quota file.
- S9 spends `tts_requests` (1) units after a successful run; with the budget
  spent S9 refuses to run and is marked `waiting-quota` until the date rolls over.

## Ledger

`pipeline.json` carries one entry per stage execution: model, agent id,
wall-clock seconds, round, TTS requests, render seconds (S11 wall-clock), and
token counts when the launcher reports them (otherwise `null`, never invented).
A reused tool stage is recorded too, with `reused: true`, `ttsRequests: 0` and
the matching fingerprint; `ledger` marks that row as reused.

## How a new pack plugs in

Zero engine code changes. Create `packs/<pack>/` in your project with the pack
files (`pack.yaml`, `characters/`, `language.yaml`, `voices.yaml`,
`domain.yaml`, `formats.yaml`, `theme/`, `sound/`, `world-state.md`,
`catalog.json`, optional `lessons/<agent>.md`), then run `new <pack> <reel-id>`.
Stage skills already name the pack files they read (`reads_from_pack`); pack
lessons add channel taste on top of skill lessons. With no project pack, the
bundled `packs/example` is the fallback for `--pack example`.

## Known gaps

- Tool-stage commands (S9 synth, S10 mix, S11 render) need the bundled tools
  installed (`uv` environments, renderer `node_modules`) unless the project
  overrides them via a project stage graph + `dirs` (see above); missing
  tools fail the stage loudly rather than silently.
- Tool-stage commands still run through `sh -c` (they are project-owned shell
  in stages.yaml) with a 30-minute timeout; agent *launches* remain argv-only
  via `execFile`. The asymmetry is deliberate: gates/commands are the
  project's own shell configuration, prompts and model names never reach a
  shell.
- S9 records its quota spend after the synth command succeeds; a synth run
  that fails after spending its one request is not counted, so the next run
  may overspend the daily budget by that request.
- Fingerprint reuse hashes the stage's declared inputs and filled command only;
  renderer source, theme/pack files and other transitive dependencies are not
  hashed. Declare them as stage inputs if they must invalidate the outputs. The
  legacy (no-sidecar) mtime rule is a one-time backfill heuristic, not a
  substitute for a fingerprint.
- S9g gate is file-existence for `dialogue.wav`/`timing.json`; deeper audio QA
  lives in the tools themselves.
- S7r visual review is not a separate stage; S7 passes on its own run record.
- Token counts are `null` unless the selected launcher reports them; cash cost
  is not computed.
- Discovery stages S1–S3r and learning stages are separate CLIs
  (`../learning/`); this runner is per-reel (S4–S12) from a supplied concept.
- The S5 panel runs its four reviewers sequentially for determinism.
