# engine/pipeline — per-reel stage runner

A deterministic Node/TypeScript CLI that drives one reel through stages
S4 → S5 → S6 → S6g → S7 (only when S6g reports `NEEDS-ASSET`) → S8 → S9 → S9g → S10 → S11 → S12.
It is channel-neutral: no channel-specific names, languages or domains appear
here. Everything per-channel comes from a pack; stage logic comes from
`skills/` in the plugin root. See `../README.md` for roots, launcher and model
configuration.

## How to run

```bash
node --experimental-strip-types engine/pipeline/cli.ts new <pack> <reel-id> --concept <path>
node --experimental-strip-types engine/pipeline/cli.ts run <reel-id> --dry-run
node --experimental-strip-types engine/pipeline/cli.ts prepare <reel-id>   # manual: print next prompt
node --experimental-strip-types engine/pipeline/cli.ts next <reel-id>
node --experimental-strip-types engine/pipeline/cli.ts run <reel-id> [--until S12] [--no-grade]
node --experimental-strip-types engine/pipeline/cli.ts status <reel-id>
node --experimental-strip-types engine/pipeline/cli.ts ledger <reel-id>
```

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
| `cli.ts` | argument parsing, wiring, exit codes |
| `runner.ts` | the state machine: transitions, REVISE loop, S12 routing, quota refusal |
| `state.ts` | `pipeline.json` schema, load/save, resume helpers |
| `stages.ts` + `stages.yaml` | stage definitions (data, not code) |
| `prompt.ts` | prompt composition + auditable prompt files |
| `launcher.ts` | `Launcher` interface, manual/command/fake adapters |
| `adapters/paseo.ts` | optional adapter for a locally installed binary |
| `runtime.ts` | launcher/resolver/grader factories from engine config |
| `models.ts` | model resolution from agents config + optional external router, grading |
| `paths.ts` | plugin/project/content root and pack resolution |
| `config.ts` | engine config (`launcher`, `command`, `routerCli`, `ttsDailyLimit`) |
| `quota.ts` | daily voice-request quota |
| `ledger.ts` | per-stage cost ledger + totals |

## State machine

- Each stage records: `status` (`pending|running|passed|failed|revise|dropped|skipped|waiting-quota`),
  `round`, `model`, `agentId`, `startedAt`/`finishedAt`, artifact paths, `reviewPath`, `verdict`.
- Resumable: re-running continues where it stopped; a stage left `running` by a crash is re-run.
- S5 panel verdicts aggregate the four reviewer agents: any `DROP` drops the reel;
  any `REVISE` sends the script-writer (S4) back with the collected `line_fixes[]`
  (injected into the next S4 prompt), max 3 rounds, then the reel is dropped.
- S12 `REVISE` with a blocking defect resets from the defect's `owning_stage` onward
  (rounds bumped) and re-runs to S12.
- S6g scans `script.json` after the mechanical gates; `NEEDS-ASSET` there un-skips S7.
- S9 checks the quota before spending; when spent, the stage is `waiting-quota` and the run stops.
- Manual launcher: an agent/panel stage whose outputs are all present on disk is
  adopted (gates + post-processing run) instead of being launched; missing outputs
  prepare a prompt and stop with the stage left pending.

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
`{skillsDir}` `{concept}`. `{videoDir}` is
`<plugin-root>/templates/remotion-project`; `{ttsDir}` is
`<plugin-root>/tools/tts` — tool paths never depend on the project root.
S5 is a `panel`: four reviewer agents, each must differ from the S4 model, and
their verdicts aggregate as above. S6g/S9g are `gate` stages (shell only).
S9/S10/S11 are `tool` stages (shell only, model recorded from config).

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
  binary, nothing else in the engine does.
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
`model`). If nothing survives, the stage fails loudly instead of self-reviewing.
Dry-runs always use config-only resolution.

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
  installed (`uv` environments, renderer `node_modules`); missing tools fail
  the stage loudly rather than silently.
- S9g gate is file-existence for `dialogue.wav`/`timing.json`; deeper audio QA
  lives in the tools themselves.
- S7r visual review is not a separate stage; S7 passes on its own run record.
- Token counts are `null` unless the selected launcher reports them; cash cost
  is not computed.
- Discovery stages S1–S3r and learning stages are separate CLIs
  (`../learning/`); this runner is per-reel (S4–S12) from a supplied concept.
- The S5 panel runs its four reviewers sequentially for determinism.
