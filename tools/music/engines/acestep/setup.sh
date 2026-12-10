#!/usr/bin/env bash
# One-time setup of the ACE-Step 1.5 engine (MIT code + MIT weights), pinned.
# Review notes: we do not run upstream launch scripts or servers (see ../README.md).
#  - We do NOT use the repo's launch scripts (they `git fetch` for update checks) or the Gradio UI.
#  - Weights are fetched from Hugging Face only (never the ModelScope auto-fallback), at pinned revisions.
#  - Telemetry off: HF_HUB_DISABLE_TELEMETRY, GRADIO_ANALYTICS_ENABLED=False, DO_NOT_TRACK.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CACHE="$HERE/../../.cache"
REPO_DIR="$CACHE/ACE-Step-1.5"
CKPT_DIR="$CACHE/checkpoints"

ACESTEP_COMMIT="ca1e85fe9430179831e6bc6be790c332190a3866"   # main @ 2026-08-29
MAIN_REPO="ACE-Step/Ace-Step1.5"                              # redirects to ACE-Music/Ace-Step1.5
MAIN_REV="19671f406d603126926c1b7e2adc169acbcade22"           # turbo DiT + VAE + Qwen3-Embedding + 5Hz LM 1.7B

export HF_HUB_DISABLE_TELEMETRY=1 GRADIO_ANALYTICS_ENABLED=False DO_NOT_TRACK=1

mkdir -p "$CACHE" "$CKPT_DIR"
if [ ! -d "$REPO_DIR/.git" ]; then
  git clone --quiet https://github.com/ACE-Step/ACE-Step-1.5.git "$REPO_DIR"
fi
git -C "$REPO_DIR" fetch --quiet origin "$ACESTEP_COMMIT" || true
git -C "$REPO_DIR" checkout --quiet "$ACESTEP_COMMIT"
test "$(git -C "$REPO_DIR" rev-parse HEAD)" = "$ACESTEP_COMMIT"

# Upstream lockfile => exact dependency versions (Python 3.12, torch MPS + mlx on darwin-arm64).
(cd "$REPO_DIR" && uv sync --frozen --python 3.12)

# Weights: HF only, pinned revision, into the checkpoints dir layout ACE-Step expects.
uvx --from "huggingface_hub[hf_xet]==0.36.0" hf download "$MAIN_REPO" --revision "$MAIN_REV" --local-dir "$CKPT_DIR"

echo "ACE-Step ready: repo=$REPO_DIR commit=$ACESTEP_COMMIT checkpoints=$CKPT_DIR"
