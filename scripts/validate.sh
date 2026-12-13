#!/usr/bin/env bash
# reel-it validation: plugin manifest, skill frontmatter, example-pack
# consistency, leak scan, engine tests, tool tests and template lint/gates.
# Sections whose tool is not installed are skipped with a warning (CI
# installs the full toolchain, so every section runs there).
# Exit code is non-zero if any section fails.
set -u

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

FAILURES=0
note_fail() { FAILURES=$((FAILURES + 1)); echo "FAIL: $*"; }
note_pass() { echo "PASS: $*"; }
note_skip() { echo "SKIP: $*"; }

echo "== reel-it validate (repo: $ROOT)"

# ---------------------------------------------------------------------------
# 1. Claude Code plugin validation (only when claude is on PATH)
# ---------------------------------------------------------------------------
echo
echo "-- claude plugin validate"
if command -v claude >/dev/null 2>&1; then
  if claude plugin validate .; then
    note_pass "claude plugin validate"
  else
    note_fail "claude plugin validate"
  fi
else
  note_skip "claude not on PATH (run locally: claude plugin validate .)"
fi

# Root js-yaml is needed by the frontmatter check and the engine tests.
if [ ! -e node_modules/js-yaml ]; then
  echo
  echo "-- root dependencies (npm ci)"
  npm ci --ignore-scripts --no-audit --no-fund || note_fail "npm ci (root)"
fi

# ---------------------------------------------------------------------------
# 2. Agent Skills frontmatter: every skills/<name>/SKILL.md must parse and
#    carry a name matching its folder plus a description (open spec limits).
# ---------------------------------------------------------------------------
echo
echo "-- skills frontmatter"
FM_SCRIPT="$(mktemp "$ROOT/.validate-frontmatter-XXXXXX.mjs")"
trap 'rm -f "$FM_SCRIPT"' EXIT
cat >"$FM_SCRIPT" <<'MJS'
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import yaml from "js-yaml";

let failures = 0;
const skillsDir = join(process.cwd(), "skills");
const kebab = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const entries = readdirSync(skillsDir).filter((d) => {
  try { return statSync(join(skillsDir, d)).isDirectory(); } catch { return false; }
}).sort();
if (entries.length === 0) { console.error("no skills found"); process.exit(1); }
for (const dir of entries) {
  const path = join(skillsDir, dir, "SKILL.md");
  let text;
  try { text = readFileSync(path, "utf8"); }
  catch { console.error(`FAIL ${dir}: SKILL.md missing`); failures++; continue; }
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) { console.error(`FAIL ${dir}: no YAML frontmatter block`); failures++; continue; }
  let fm;
  try { fm = yaml.load(m[1]); }
  catch (e) { console.error(`FAIL ${dir}: frontmatter YAML: ${e.message}`); failures++; continue; }
  const problems = [];
  if (typeof fm?.name !== "string" || !kebab.test(fm.name)) problems.push(`name must be kebab-case, got ${JSON.stringify(fm.name)}`);
  else if (fm.name !== dir) problems.push(`name "${fm.name}" does not match folder "${dir}"`);
  else if (fm.name.length > 64) problems.push("name exceeds 64 chars");
  if (typeof fm?.description !== "string" || fm.description.trim() === "") problems.push("description missing or empty");
  else if (fm.description.length > 1024) problems.push(`description exceeds 1024 chars (${fm.description.length})`);
  if (problems.length) { console.error(`FAIL ${dir}: ${problems.join("; ")}`); failures++; }
  else console.log(`ok ${dir}`);
}
console.log(`frontmatter: ${entries.length} skill(s) checked, ${failures} failure(s)`);
process.exit(failures ? 1 : 0);
MJS
if node "$FM_SCRIPT"; then
  note_pass "skills frontmatter"
else
  note_fail "skills frontmatter"
fi
rm -f "$FM_SCRIPT"
trap - EXIT

# ---------------------------------------------------------------------------
# 3. Example-pack consistency: pack inventory/lexicon ids must resolve
#    against the renderer template, and the template must carry a comic
#    loudness master target for the sound mix.
# ---------------------------------------------------------------------------
echo
echo "-- example pack consistency"
if python3 - <<'PY'
import json, sys

def load(p):
    with open(p, encoding="utf-8") as f:
        return json.load(f)

problems = []
pack_inv = load("packs/example/theme/inventory.json")
pack_lex = load("packs/example/theme/prop-lexicon.json")
tpl_inv = load("templates/remotion-project/theme/inventory.json")
tpl_theme = load("templates/remotion-project/theme/theme.json")
tpl_sound = load("templates/remotion-project/sound-design.json")

extra_props = set(pack_inv.get("props", [])) - set(tpl_inv.get("props", {}))
if extra_props:
    problems.append(f"pack props not in template inventory: {sorted(extra_props)}")
extra_bgs = set(pack_inv.get("backgrounds", [])) - set(tpl_inv.get("backgrounds", {}))
if extra_bgs:
    problems.append(f"pack backgrounds not in template inventory: {sorted(extra_bgs)}")
bad_lex = {k: v for k, v in pack_lex.items() if v not in set(pack_inv.get("props", []))}
if bad_lex:
    problems.append(f"pack lexicon values not in pack inventory: {bad_lex}")
extra_speakers = (set(pack_inv.get("speakers", [])) - {"none"}) - set(tpl_theme.get("characters", {}))
if extra_speakers:
    problems.append(f"pack speakers not in template theme: {sorted(extra_speakers)}")
comic = (tpl_sound.get("formats") or {}).get("comic") or {}
if not isinstance(comic.get("loudness_lufs"), (int, float)) or not isinstance(comic.get("true_peak_db"), (int, float)):
    problems.append("renderer sound-design.json must define formats.comic loudness targets")

for p in problems:
    print(f"FAIL pack consistency: {p}")
print(f"pack consistency: {len(problems)} problem(s)")
sys.exit(1 if problems else 0)
PY
then
  note_pass "example pack consistency"
else
  note_fail "example pack consistency"
fi

# ---------------------------------------------------------------------------
# 4. Leak scan: no project-specific names/content, banned script range, or
#    local home paths in shipped files. Word boundaries are deliberate
#    (e.g. a variable like "lineEm" must not read as a banned word).
#    The optional local launcher adapter and its config/docs are allowlisted
#    for that launcher's own name only; every other hit fails the scan.
#    This script is excluded from its own scan (it holds the pattern literals).
# ---------------------------------------------------------------------------
echo
echo "-- leak scan"
if python3 - <<'PY'
import os, re, sys

SKIP_DIRS = {".git", "node_modules", "renders", "out", ".pytest_cache",
             "__pycache__", ".cache", ".venv", "dist", ".remotion", "graphify-out"}
SKIP_FILES = {"scripts/validate.sh", "package-lock.json", ".git"}
# .claude/settings.json is gitignored (per-machine absolute hook paths), never scanned as repo content
SKIP_IGNORED_LOCAL = {".claude/settings.json", ".claude/settings.local.json"}
BINARY_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".mp4", ".mov",
               ".wav", ".mp3", ".m4a", ".pdf", ".woff", ".woff2", ".ttf", ".zip", ".gz", ".lock"}

HARD = re.compile(r"\b(vdfarms|vd[ -]farms|palani|ponnu|kongu|tamil|turmeric|"
                  r"jeevamirtham|neem|founder|smart[ -]?router)\b|/Users/", re.IGNORECASE)
# Optional-adapter names: banned everywhere except the allowlisted files
# that implement or configure that optional adapter.
TIER2 = re.compile(r"\b(paseo|opencode)\b", re.IGNORECASE)
ALLOW_TIER2_PREFIXES = (
    "engine/pipeline/adapters/paseo.ts",
    "engine/pipeline/config.ts",
    "engine/pipeline/runtime.ts",
    "engine/pipeline/runner.ts",
    "engine/pipeline/cli.ts",
    "engine/pipeline/launcher.ts",
    "engine/pipeline/tests/",
    "engine/config.example.json",
    "docs/models.md",
    "engine/README.md",
    "engine/pipeline/README.md",
    "engine/learning/README.md",
    "README.md",
    "docs/getting-started.md",
    ".opencode/plugins/graphify.js",
    "CLAUDE.md",
)

hard_hits, tier2_hits, script_hits = [], [], []
allowed_tier2 = 0
files_scanned = 0
for root, dirs, files in os.walk("."):
    dirs[:] = [d for d in dirs if d not in SKIP_DIRS]
    for name in files:
        path = os.path.join(root, name).removeprefix("./")
        if path in SKIP_FILES or path in SKIP_IGNORED_LOCAL or name == "package-lock.json":
            continue
        if os.path.splitext(name)[1].lower() in BINARY_EXTS:
            continue
        try:
            text = open(path, encoding="utf-8", errors="ignore").read()
        except OSError:
            continue
        if "\x00" in text:
            continue
        files_scanned += 1
        allowed = path.startswith(ALLOW_TIER2_PREFIXES)
        for lineno, line in enumerate(text.splitlines(), 1):
            m = HARD.search(line)
            if m:
                hard_hits.append(f"{path}:{lineno}: {m.group(0)}")
            for m in TIER2.finditer(line):
                if allowed:
                    allowed_tier2 += 1
                else:
                    tier2_hits.append(f"{path}:{lineno}: {m.group(0)}")
            if any("\u0b80" <= ch <= "\u0bff" for ch in line):
                script_hits.append(f"{path}:{lineno}: banned script range U+0B80-U+0BFF")

for label, hits in [("hard leak", hard_hits), ("adapter-name leak", tier2_hits), ("script leak", script_hits)]:
    for h in hits[:50]:
        print(f"FAIL leak scan ({label}): {h}")
    if len(hits) > 50:
        print(f"FAIL leak scan ({label}): ... and {len(hits) - 50} more")
print(f"leak scan: {files_scanned} file(s) scanned, {len(hard_hits)} hard hit(s), "
      f"{len(tier2_hits)} adapter-name hit(s) outside allowlist ({allowed_tier2} allowed), "
      f"{len(script_hits)} script-range hit(s)")
sys.exit(1 if (hard_hits or tier2_hits or script_hits) else 0)
PY
then
  note_pass "leak scan"
else
  note_fail "leak scan"
fi

# ---------------------------------------------------------------------------
# 5. Engine tests (Node, no network, no API keys)
# ---------------------------------------------------------------------------
echo
echo "-- engine tests"
if node --test engine/; then
  note_pass "engine tests"
else
  note_fail "engine tests"
fi

# ---------------------------------------------------------------------------
# 6. Tool tests (uv; stub engines, offline, no keys)
# ---------------------------------------------------------------------------
echo
echo "-- tool tests (uv)"
run_tools() {
  local rc=0
  echo "tools/tts: example pack voices load"
  uv run --project tools/tts python -c "
import sys; sys.path.insert(0, 'tools/tts')
import ttslib
cfg = ttslib.load_config('packs/example/voices.yaml')
assert sorted(cfg['voices']) == ['speaker_a', 'speaker_b'], cfg['voices'].keys()
print('pack voices ok:', sorted(cfg['voices']))
" || rc=1
  echo "tools/tts: test_pipeline.py"
  (cd tools/tts && uv run python tests/test_pipeline.py) || rc=1
  echo "tools/measure: pytest"
  (cd tools/measure && uv run --with pytest python -m pytest test_pacing.py -q) || rc=1
  echo "tools/sound: test_sound.py"
  (cd tools/sound && uv run python test_sound.py) || rc=1
  echo "tools/music: py_compile"
  (cd tools/music && uv run python -m py_compile make_music.py musiclib.py engines/acestep/worker.py) || rc=1
  return $rc
}
if command -v uv >/dev/null 2>&1; then
  if run_tools; then
    note_pass "tool tests"
  else
    note_fail "tool tests"
  fi
else
  note_skip "uv not on PATH (tool tests need uv)"
fi

# ---------------------------------------------------------------------------
# 7. Renderer template lint + example gates (needs template dependencies;
#    CI installs them with npm ci before running this script)
# ---------------------------------------------------------------------------
echo
echo "-- renderer template lint + example gates"
if [ -x templates/remotion-project/node_modules/.bin/eslint ]; then
  TIP_RC=0
  npm --prefix templates/remotion-project run lint || TIP_RC=1
  npm --prefix templates/remotion-project run -s check-props -- example || TIP_RC=1
  npm --prefix templates/remotion-project run -s prepare-reel -- example || TIP_RC=1
  npm --prefix templates/remotion-project run -s check-explainer -- example || TIP_RC=1
  npm --prefix templates/remotion-project run -s check-bounds -- example || TIP_RC=1
  npm --prefix templates/remotion-project run -s check-overlap -- example || TIP_RC=1
  npm --prefix templates/remotion-project run -s check-captions -- example || TIP_RC=1
  # check-overlap must pass on the fixed placement and must FAIL on the raw one: the negative
  # fixture is the layout that shipped hidden props (a long note card over a 2-prop duo row).
  NEG=templates/remotion-project/public/reels/overlap-negative
  mkdir -p "$NEG"
  cat >"$NEG/script.json" <<'JSON'
{
  "id": "overlap-negative",
  "version": 1,
  "meta": { "title": "Overlap fixture", "format": "comic" },
  "scenes": [
    {
      "id": "s1",
      "speaker": "mira",
      "text_ta": "A long spoken line that fills the caption bubble for this fixture scene.",
      "visual": {
        "background": "kitchen",
        "layout": "duo",
        "prop": "onion",
        "props": ["bread-loaf"],
        "label_ta": "A deliberately long note label that wraps over more than one line in the card",
        "camera": "push-in"
      }
    }
  ]
}
JSON
  if npm --prefix templates/remotion-project run -s check-overlap -- overlap-negative >/dev/null 2>&1; then
    echo "ok: check-overlap passes the separated layout"
  else
    echo "FAIL: check-overlap rejects the separated layout"
    TIP_RC=1
  fi
  if npm --prefix templates/remotion-project run -s check-overlap -- overlap-negative --legacy >/dev/null 2>&1; then
    echo "FAIL: check-overlap accepted a note card over a prop on the raw placement"
    TIP_RC=1
  else
    echo "ok: check-overlap rejects the raw placement (note over prop)"
  fi
  rm -rf "$NEG"
  if [ "$TIP_RC" -eq 0 ]; then
    note_pass "renderer template lint + example gates"
  else
    note_fail "renderer template lint + example gates"
  fi
else
  note_skip "template node_modules missing (npm ci --prefix templates/remotion-project)"
fi

# ---------------------------------------------------------------------------
# 8. Caption checker (skills/caption-writer): the bundled example captions
#    must pass against the example pack (Instagram and YouTube profiles), and
#    a caption with an overlong hook, a banned word/tag, and missing
#    pack-required lines must fail.
# ---------------------------------------------------------------------------
echo
echo "-- caption check (skills/caption-writer)"
CAPTION_RC=0
python3 skills/caption-writer/scripts/check_caption.py \
  skills/caption-writer/examples/onion-tears-caption.txt \
  --platform instagram \
  --pack packs/example/caption.yaml \
  --language packs/example/language.yaml || CAPTION_RC=1
python3 skills/caption-writer/scripts/check_caption.py \
  skills/caption-writer/examples/onion-tears-caption.youtube.txt \
  --platform youtube \
  --pack packs/example/caption.yaml \
  --language packs/example/language.yaml || CAPTION_RC=1
BAD_CAPTION="$(mktemp "$ROOT/.validate-caption-XXXXXX.txt")"
printf 'short hook line\nsubsequently do the thing #followme\n' >"$BAD_CAPTION"
if python3 skills/caption-writer/scripts/check_caption.py "$BAD_CAPTION" \
    --pack packs/example/caption.yaml \
    --language packs/example/language.yaml >/dev/null 2>&1; then
  echo "FAIL: caption checker accepted a caption with a banned word/tag and missing required lines"
  CAPTION_RC=1
else
  echo "ok: caption checker rejects the negative fixture"
fi
printf 'hook line\nsummary line\nAnimated characters · made with AI · Kitchen Science example pack\n— Mira & Nana Rose, from the kitchen counter\n#KitchenScience #FoodScience #CookingTips\n' >"$BAD_CAPTION"
if python3 skills/caption-writer/scripts/check_caption.py "$BAD_CAPTION" \
    --platform youtube \
    --pack packs/example/caption.yaml \
    --language packs/example/language.yaml >/dev/null 2>&1; then
  echo "FAIL: caption checker accepted a YouTube description without #Shorts"
  CAPTION_RC=1
else
  echo "ok: caption checker requires #Shorts on YouTube"
fi
rm -f "$BAD_CAPTION"
if [ "$CAPTION_RC" -eq 0 ]; then
  note_pass "caption check"
else
  note_fail "caption check"
fi

# ---------------------------------------------------------------------------
# 9. Cover gate (templates/remotion-project check-cover): the example cover
#    brief (fixtures/example/cover-brief.json, prepared into public/) must
#    pass the geometry/contrast/overlap gate, a 7-word hook must fail, and
#    a rendered out/cover.png (when present) must pass the PNG checks.
#    Geometry-only runs use --skip-image so CI need not render a still.
# ---------------------------------------------------------------------------
echo
echo "-- cover check (templates/remotion-project check-cover)"
COVER_RC=0
COVER_RAN=0
if [ -x templates/remotion-project/node_modules/.bin/eslint ]; then
  COVER_RAN=1
  npm --prefix templates/remotion-project run -s check-cover -- example --cover-theme=packs/example/theme/cover.json --skip-image || COVER_RC=1
  BAD_BRIEF="$(mktemp "$ROOT/.validate-cover-XXXXXX.json")"
  printf '{"version":1,"reelId":"example","hookText":"One Two Three Four Five Six Seven"}\n' >"$BAD_BRIEF"
  if npm --prefix templates/remotion-project run -s check-cover -- example --brief="$BAD_BRIEF" --skip-image >/dev/null 2>&1; then
    echo "FAIL: check-cover accepted a 7-word hook"
    COVER_RC=1
  else
    echo "ok: check-cover rejects the 7-word hook fixture"
  fi
  rm -f "$BAD_BRIEF"
  if [ -f templates/remotion-project/out/cover.png ]; then
    npm --prefix templates/remotion-project run -s check-cover -- example --cover-theme=packs/example/theme/cover.json --image=out/cover.png || COVER_RC=1
  fi
fi
if [ "$COVER_RAN" -eq 0 ]; then
  note_skip "template node_modules missing (cover check)"
elif [ "$COVER_RC" -eq 0 ]; then
  note_pass "cover check"
else
  note_fail "cover check"
fi

echo
if [ "$FAILURES" -ne 0 ]; then
  echo "validate: $FAILURES section(s) FAILED"
  exit 1
fi
echo "validate: all sections passed (skips shown above, if any)"
