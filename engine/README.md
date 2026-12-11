# reel-it engine — pipeline runner + learning loop

The engine is a deterministic Node/TypeScript CLI (no build step; Node runs the
`.ts` files directly via type stripping) that drives one reel through stages
S4–S12c (including the post-review S12a cover and S12c caption stages) and a
learning loop (distill → regress → promote) that turns review signals into
approved lesson edits. It is agent-agnostic: stage logic lives in
`skills/`, channel specifics live in a pack, model choices live in config, and
the way agent stages are executed lives behind one launcher interface.

## Two roots

| Root | Holds | Default |
|---|---|---|
| **Plugin root** (`--plugin-root`) | this engine, `skills/`, `packs/example`, `tools/`, renderer template | the reel-it installation this code belongs to |
| **Project root** (`--project-root`) | your `packs/<pack>/`, `content/`, `config/` | current working directory |

Skills are always read from `<plugin-root>/skills/`. Packs are read from
`<project-root>/packs/<pack>` first, falling back to `<plugin-root>/packs/<pack>`
(so the bundled `packs/example` works with no project pack at all). Reel state
lives under `--content-root` (default `<project-root>/content`); learning
outputs live under `<content-root>/learning`.

## Requirements

- Node ≥ 22 (developed and tested on Node 26). `js-yaml` is the only runtime
  dependency (`npm install` at the repo root, or `npm install` in your project
  if you vendor the engine).
- For tool stages: `uv` (TTS tools) and `npm` (renderer template) on PATH.

## Quick smoke test (dry run, no agents launched)

From a reel-it checkout:

```bash
node --experimental-strip-types engine/pipeline/cli.ts new example onion-tears \
  --concept packs/example/golden/inputs/kg-onion-tears.md \
  --content-root /tmp/reel-it-smoke/content
node --experimental-strip-types engine/pipeline/cli.ts run onion-tears --dry-run \
  --content-root /tmp/reel-it-smoke/content
node --experimental-strip-types engine/pipeline/cli.ts status onion-tears \
  --content-root /tmp/reel-it-smoke/content
```

This prints the full stage plan. Models show as `(none)` until you configure
real model ids (next section) — that is expected with the placeholder example
config.

## Configure models

Copy `<plugin-root>/config/agents.example.yaml` to
`<project-root>/config/agents.yaml` and replace the `<your-...>` placeholders
with model ids your agent runtime understands. Lookup order:

1. `--agents-config <path>` / explicit roots
2. `<project-root>/config/agents.yaml`
3. `<project-root>/config/agents.example.yaml`
4. `<plugin-root>/config/agents.yaml`, then `.../config/agents.example.yaml`
5. `<plugin-root>/engine/agents.example.yaml` (bundled concrete example models)

Hard rule: **a reviewer never equals its generator.** The runner filters any
review candidate canonically equal to the generator's model (across providers
and version suffixes) and fails loudly if nothing survives. Model names live
only in this config — never in skills, prompts, or engine code.

Resolution is config-only by default. Setting `routerCli` in the engine config
(or `REEL_IT_ROUTER_CLI`) enables an optional external router CLI adapter
(`pick` / `feedback` / `health down` commands); reel-it ships no router and
needs none. The adapter forwards `--explore` (and `--require-vision` for
`needs_vision` stages) and preserves the router's `paseoProvider`, `variant`,
`score` and capability fields on the pick, so launchers use them verbatim
instead of re-deriving provider strings; the raw pick is kept on the stage
state for audit.

Vision stages (`needs_vision: true` — S7, S12, S12a by default) only run on
vision-capable models: list them in `defaults.vision_models` and the runner
filters every other candidate out. When no vision-capable model is available
the stage fails with a clear `no vision model available` error instead of
running a text model — or pauses for a human review when
`vision_fallback: manual` is set. Dry runs (`--dry-run`) resolve through the
configured resolver just like a real run (router picks are read-only), so the
plan shows the real models and never a generator as its own reviewer;
`--no-resolve` forces config-only resolution.

## Model scorecard and automatic choice

Every finished stage attempt is appended to `<content-root>/ledger/runs.jsonl`
(stage, role, difficulty, model, provider, launcher, attempt, gate verdict, reviewer
score, rework rounds, tokens, cost, wall time, errors). The runner then ranks that
stage's candidates with `engine/scorecard/`:

- `config/model-selection.yaml` (copy the `.example`) — weights, Bayesian prior and
  trust threshold, recency half-life, spend tier (`free_only` |
  `free_first_paid_fallback` | `any`), seeded exploration, pins, per-role gates.
- `config/model-prices.yaml` (copy the `.example`) — USD per 1M tokens; `free` is
  allowed; unlisted models are unknown, never zero.

Ranking: pin → trusted candidate with the best quality/cost/time/failure utility →
config order while untrusted. Free/unlisted models outrank paid ones, paid being the
tail of the fallback chain; quota or rate-limit errors move down that chain. Only
low/standard-risk stages may explore under-sampled models, and the seeded roll is
reproducible. With `routerCli` set the router owns the pick and receives every
grade; the ledger and scorecard still record what happened.

```bash
CLI="node --experimental-strip-types engine/scorecard/cli.ts"
$CLI scorecard                       # docs/model-scorecard.md + content/scorecard.json
$CLI pick --role write --stage S4    # one decision, with its reason
$CLI pick --role review --stage S5 --agent review-listener --reel my-reel
```

Full explanation and configuration reference: [`docs/model-selection.md`](../docs/model-selection.md).

## Configure the launcher

Copy `engine/config.example.json` to `<project-root>/reel-it.config.json`
(or `<plugin-root>/engine/config.json`) and choose `launcher`:

| Kind | Behaviour |
|---|---|
| `manual` (default) | Writes `prompts/<stage>-<agent>-r<round>.md` next to the reel, prints the exact prompt + input/output files, and stops. Your own coding agent does the stage work; the next pipeline run adopts the finished outputs and moves on. Works in any agent host. |
| `command` | Runs your configured agent CLI. `command` is an argv template, e.g. `["my-agent", "run", "{prompt_file}", "--model", "{model}", "--title", "{title}"]`. Placeholders: `{prompt_file}` `{model}` `{provider}` `{variant}` `{title}` `{prompt}` `{stage}` `{agent}` `{cwd}` `{reel_dir}` `{round}`. Executed with `execFile` argv arrays — **never a shell string** — so prompt text and titles cannot execute code. Your CLI must write the output files listed in the prompt. |
| `paseo` | Optional adapter (`pipeline/adapters/paseo.ts`) for a locally installed `paseo` binary (`paseoBin`, default `"paseo"`; reel-it has no other dependency on it). The router's provider string/variant are passed verbatim (`--provider`, `--model`, `--thinking`); `paseoWorkspace` adds `--workspace`, modes are per-provider (`paseoModes`, e.g. `{"opencode": "build", "antigravity": "full-access"}`), and `paseoProviders` maps exact model ids to provider strings. Flat keys, a nested `"paseo": {...}` object, `--paseo-workspace`/`--paseo-mode` flags, and `REEL_IT_PASEO_WORKSPACE`/`REEL_IT_PASEO_MODE` env vars all work. |
| `fake` | Canned outputs for tests/dry runs. No external process. |

Environment overrides: `REEL_IT_LAUNCHER`, `REEL_IT_ROUTER_CLI`,
`REEL_IT_PASEO_BIN`, `REEL_IT_PASEO_WORKSPACE`, `REEL_IT_PASEO_MODE`,
`REEL_IT_COMMAND_JSON` (JSON argv array),
`REEL_IT_COMMAND` (template string, split into argv tokens respecting quotes —
still never shell-executed), `REEL_IT_CONFIG` (config file path),
`REEL_IT_PIPELINE_DIR`, `REEL_IT_TTS_DIR`, `REEL_IT_VIDEO_DIR`.

`ttsDailyLimit` is the daily voice-request budget enforced before the TTS tool
stage; usage lives in `<content-root>/.state/quota.json`. `0` means unlimited.

## Run a reel

```bash
CLI="node --experimental-strip-types engine/pipeline/cli.ts"

$CLI new <pack> <reel-id> --concept <path>        # create content/reels/<reel-id>/pipeline.json
$CLI run <reel-id> --dry-run                      # plan with resolved models, executes nothing
$CLI prepare <reel-id>                            # manual workflow: print the next stage prompt(s)
$CLI next <reel-id>                               # run exactly one stage (or adopt manual outputs)
$CLI run <reel-id> [--until S12c] [--no-grade] [--force-tools]    # run to completion
$CLI retry <reel-id> [--from <stage>]             # reset failed stages (or from <stage> onward) to pending
$CLI status <reel-id>
$CLI ledger <reel-id>
```

Common flags: `--content-root`, `--project-root`, `--plugin-root`,
`--skills-dir`, `--packs-dir`, `--agents-config`, `--config`, `--launcher`,
`--pipeline-dir`, `--tts-dir`, `--video-dir`, `--force-tools`, `--enable-stage`.
Exit codes: `0` ok, `1` a stage failed, `2` usage, `3` waiting for voice quota,
`4` held by a tool (`EX_TEMPFAIL`), resumable.

Manual loop: `prepare` prints the next agent/panel prompt and leaves the stage
pending (`awaiting manual agent run: <prompt file>` in `status`). Do the work
with your agent, then run `prepare`/`next` again: finished outputs are adopted
(gates and post-processing still run), and the following stage is prepared.
Tool/gate stages are never run by `prepare`; `next`/`run` execute their
`stages.yaml` shell commands with plugin-relative tool paths
(`{videoDir}` = `<plugin-root>/templates/remotion-project`,
`{ttsDir}` = `<plugin-root>/tools/tts`, `{packDir}` = the resolved pack dir).

### Tool-stage reuse (fingerprints)

Tool stages (`kind: tool` in `stages.yaml` — S9 TTS, S10 mix and S11 render in
the bundled graph) are expensive or quota-limited, so a later run does not
repeat one when nothing it depends on changed. This reusable set is exactly the
`kind: tool` stages; gate commands (including S12a's `render:cover`) always run
because a gate re-validates the current artifact. After a passing tool run the
runner writes a sidecar next to the reel:

```json
<reel>/.fingerprints/<stage>.json
{ "version": 1, "stage": "S9", "fingerprint": "<sha256>",
  "commands": ["<the filled stages.yaml command>"],
  "inputs": [{ "path": "script.json", "sha256": "<sha256>" }],
  "recordedAt": "<ISO timestamp>" }
```

The fingerprint is sha256 over the stage id, the filled command string and every
**declared** input (`inputs:` in the stage definition), each with a
reel-relative path and its content hash, sorted by path so a rename changes the
result. On a run, a tool stage is marked `passed` with verdict `REUSED` — and its
command is not executed — when all declared outputs exist and the current
fingerprint matches the sidecar. The pipeline ledger gets an entry with
`reused: true` and `ttsRequests: 0` (`status` shows `verdict=REUSED`, `ledger`
notes the reuse), nothing is appended to the model scorecard, and a reused S9 is
decided **before** the quota gate, so it spends no voice request.

If the sidecar is missing (a stage that passed before fingerprints existed) or
unreadable, the legacy rule applies: reuse only when every output and input
exists and the oldest output is strictly newer than the newest input. A legacy
reuse backfills the sidecar, so the next run takes the hash path. A missing
input makes the fingerprint uncomputable, so the command runs normally; so does
a different fingerprint (changed input content, a renamed input, or a changed
command), and a passing run then refreshes the sidecar.

`--force-tools` (on `run` and `next`) bypasses reuse, executes every tool stage
and refreshes its fingerprint. `--dry-run` writes nothing (the plan reports
`reuse=yes|no` per tool stage, or `reuse=forced` with `--force-tools`), and
`prepare` never executes tool stages. The fingerprint covers the declared inputs
and the command only: transitive dependencies (renderer code, pack theme files)
are not hashed, so list them as stage inputs when they must invalidate the
outputs.

## Recovery

A real run must not die on a problem that a bounded retry can fix. The runner
recovers automatically, and every attempt is logged in the run ledger:

| Failure | Recovery | Round cap |
|---|---|---|
| A gate stage fails (e.g. `S6g` → `check-props` reports `MISSING-IN-SCENE`) | Its **exact stdout/stderr** is fed to the owning agent stage (`fix_owner`, or the nearest preceding agent whose `review_stage` is this gate — `S6` for `S6g`) as a fix round ("fix only these"), then the gate runs again | 3 gate fix rounds per owner, **counted apart from its review rounds** |
| An agent stage's own gates fail (e.g. `S8`'s 1-request check) | One fix round for that same agent with the gate output in the prompt; the model keeps its assignment | 3 rounds |
| A reviewer writes a missing/invalid `review.json` (panel reviewer, `S12` reel review) | Retry that reviewer **once with the same model** and the schema error, then walk the next fallback models. A malformed review never drops the reel on its own | 4 attempts per round |
| A gating review returns `REVISE`/`FAIL` for the stage it reviews (e.g. `S4b` comprehension on the `S4a` story) | The owner is reset and rewritten with the review's `line_fixes[]`/`defects[]` as feedback, then the review runs again. `needsRework` stops a manual run from adopting the old artifact as done | 3 review rounds, then `DROP` |
| An agent stage produces **no outputs** | The model is graded `2` ("no outputs"), recorded as a scorecard failure, and never used again in this run; the stage retries with the next candidate from the router/fallback chain, with exploration turned off for that stage | 3 rounds |
| A tool or gate command exits `75` (`EX_TEMPFAIL`) | The stage is set to `waiting` and the reel to `waiting`: nothing failed, no round was spent, and `run`/`retry` resumes it later | — |
| A reel drops out of the review loop (`S5 REVISE` ×3, `S12` blocking defects ×3, a reviewer `DROP`) | Stays dropped, and a short `dropped-reason.md` (stage, rounds, reason, last blocking items) is written next to the reel and noted in the scorecard | — |

In `manual` mode the "retry" is a corrective prompt: the runner writes a fix
prompt (containing the gate output or schema error) and leaves the stage
pending for your own agent (`awaiting manual agent run: <fix prompt>`).

Stopped for a reason no retry can fix (missing tool, no vision model, quota)?
Fix the cause, then resume without redoing passed work:

```bash
CLI="node --experimental-strip-types engine/pipeline/cli.ts"
$CLI retry <reel-id>                 # reset failed/running stages to pending
$CLI retry <reel-id> --from S6       # reset S6 and every later stage; earlier work is kept
$CLI run <reel-id>                   # resume; preserved tool outputs are reused
```

`retry --from` never touches upstream stages (passed, failed or dropped): it
resets exactly the named stage and everything after it, so earlier work is
preserved and tool stages among it are reused on the next run. A reset tool
stage is itself reused when its fingerprint still matches; add `--force-tools`
to the following `run`/`next` when it must execute again. Plain `retry`
works whenever a stage is failed — including when `overall` is still `running` —
and reports a no-op without rewriting state when nothing failed. A dropped reel
still needs `retry <reel-id> --from <stage>` so the dropped stage is redone
deliberately.

`run` on a failed reel prints the matching `retry` hint. `pipeline.json`
keeps one ledger entry per attempt with a `recoveries[]` list (attempt, reason,
model); the scorecard (`content/ledger/runs.jsonl`) records each recovery as a
failure record, so reworks are counted instead of hidden.

## Extending for your own tools

A project with its own renderer/TTS toolchain overrides the stage graph
instead of wrapping the engine: ship `config/reel-it/stages.yaml` in the
project (auto-detected), or set `--pipeline-dir` / engine-config
`"pipelineDir"`. Point `{ttsDir}`/`{videoDir}` (or any arbitrary named dir)
at your tools with the engine-config `dirs` map, e.g.
`"dirs": {"ttsDir": "my-tools/tts", "videoDir": "{projectRoot}/my-renderer"}`.
Stage outputs may live anywhere inside the project root (e.g.
`"{projectRoot}/renders/{reel}.mp4"`); paths escaping the reel/project roots
are rejected. Full format: `pipeline/README.md` → "Extending for your own tools".

Three stage-definition fields are worth knowing before you write your own graph:

- `contract: script-defaults` on a gate makes the runner check `script.json`
  `meta.format` / `meta.pace_profile` against the pack's `script_defaults`
  before any shell gate runs, and route the exact mismatch to the gate's fix
  owner (`contracts.ts`).
- `include_golden: true` / `acceptance_from_pack` quote the pack's
  `golden_reels:` / `acceptance:` blocks in that stage's prompt.
- `optional: true` keeps a stage out of the graph until the project enables it
  (engine-config `optionalStages`, `REEL_IT_OPTIONAL_STAGES`, or
  `--enable-stage <id>`); `S2b deeper-fact` ships this way.

A reel's `overall` only becomes `passed` when the final review file
(`reel-review.json`) says `PASS`; `status` prints `deliverable=yes|no` with that
verdict, so a hand-repaired render cannot be mistaken for a finished one.

## Learning loop

```bash
node --experimental-strip-types engine/learning/distill.ts [--pack <name>] [--dry-run] [--launcher <kind>]
node --experimental-strip-types engine/learning/regress.ts <proposal-id|--baseline> [--pack <name>] [--launcher <kind>]
node --experimental-strip-types engine/learning/promote.ts <proposal-id> --approved-by "<name>"
```

- `distill` collects human feedback (`feedback/` or `docs/feedback/` in the
  project, plus `<pack>/feedback/`), every `reviews/*.json` and
  `comprehension*.md` under the content root, and all current lessons, then
  launches one `distiller` stage that writes
  `<content-root>/learning/<date>-proposed-lessons.md`. `--dry-run` only
  writes/prints the composed prompt.
- `regress` runs the pack's golden set (path from the pack: `pack.yaml`
  `golden_cases`/`golden_path`, default `<pack>/golden/cases.yaml`; case inputs
  resolve pack-relative first) against current lessons (`--baseline`) or a
  proposal applied to a temp copy. A known-bad case that starts passing, a
  known-good case that loses PASS, or a score drop > 1 vs baseline blocks
  promotion. Regression needs a non-manual launcher (`command`/`paseo`, or
  `fake` via the library API in tests).
- `promote` refuses unless the regress report is all-green **and**
  `--approved-by` names the project owner; it then applies the one-line edit
  (`skills/<stage>/references/lessons.md` or `packs/<pack>/lessons/<stage>.md`)
  and appends to `promotions.md`. It never runs git.

## Tests

```bash
npm test                    # node --test engine/
node --test engine/         # 108 tests: pipeline state machine, story/comprehension gates, pack contracts, recovery, launchers, tool reuse, learning loop, scorecard
```

Tests use the fake launcher and temp directories only — no network, no external
agent binary.

## Layout

```
engine/
  config.example.json        copy to reel-it.config.json
  agents.example.yaml        bundled fallback model map
  pipeline/
    cli.ts                   new/status/next/run/prepare/ledger
    runner.ts                resumable per-reel state machine
    stages.ts + stages.yaml  stage definitions (data, not code)
    prompt.ts                prompt composition from skills/ + pack (+ golden/acceptance)
    contracts.ts             pack-declared checks: script defaults, needs_asset, prompt blocks
    launcher.ts              manual + command + fake adapters, shared types
    adapters/paseo.ts        optional paseo adapter
    runtime.ts               launcher/resolver/grader factories
    models.ts                model resolution (config + optional router), grading
    paths.ts                 plugin/project/content root resolution
    config.ts                engine config loading + argv-template splitting
    state.ts ledger.ts quota.ts
    fingerprint.ts           tool-stage reuse: fingerprint sidecars + legacy mtime rule
    tests/                   pipeline tests (fake/manual/command launchers, tool reuse)
  scorecard/
    cli.ts                   scorecard + pick commands
    ledger.ts                JSONL run ledger under the content root
    metrics.ts               per (model, role) metrics, recency + Bayesian smoothing
    policy.ts                pin, trust, cost tier, seeded exploration, fallback chain
    selection-config.ts      config/model-selection.yaml loading + defaults
    prices.ts                config/model-prices.yaml loading + cost math
    router-import.ts         optional external router grades as priors
    report.ts                docs/model-scorecard.md + content/scorecard.json
    tests/                   scorecard tests
  learning/
    distill.ts regress.ts promote.ts proposals.ts golden.ts signals.ts util.ts
    tests/                   learning-loop tests
```
