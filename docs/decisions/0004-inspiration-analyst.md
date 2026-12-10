# 0004 — Inspiration analyst (S0): any public reel → measured pattern cards

- **Status:** Proposed
- **Date:** 2026-12-10
- **Deciders:** inspiration-analyst agent; project owner to accept

## Context

Channel owners often point to public Instagram Reels, YouTube Shorts, or TikToks as quality bars or craft inspirations. Studying transcripts alone misses the structural metrics that actually drive retention: shot length, speech share, pause distribution, on-screen text size/placement, and CTA budget. At the same time, third-party media must be studied ethically and cleanly: without login credentials, without copying scripts or visual templates, and without committing downloaded media into the repository.

## Decision

1. **A channel-neutral S0 role (`skills/inspiration-analyst/`).** Takes public URLs, measures them with local tools (`ffprobe`, `ffmpeg`, `scenedetect`, local ASR, contact sheets), and outputs (a) a report under `docs/research/` and (b) machine-readable pattern cards under `content/<pack>/knowledge/<batch>/inspiration/`.
2. **Anonymous capture only.** Uses pinned `yt-dlp` via `uvx` with `--write-info-json`, no login, no cookies, no account credentials, and no paid APIs. If anonymous access is blocked, the run stops and asks the user for a local file. Downloaded media and full transcripts stay outside git; the repository receives measurements and quoted fragments of ≤ 15 words only.
3. **Compare like-for-like against our own renders.** Every study measures the pack's own reels with the same toolchain and thresholds so gap analysis rests on numbers rather than taste.
4. **Copy guard and two-card cap.** Every pattern card names what must *not* be copied, and at most two pattern cards may be applied to any single concept/reel so a reference never turns into a template.
5. **Proposals only.** The analyst outputs up to five file-level proposals with evidence; accepting them requires explicit approval under the repository's ADR/learning-loop rules.

## Options considered

- **Option A — Ad-hoc research notes.** Rejected: metrics drift across studies and lack comparability.
- **Option B — Merge into `scout` (S1).** Rejected: `scout` verifies domain knowledge from authoritative sources, whereas `inspiration-analyst` measures audiovisual craft from third-party films under strict copyright/data-handling rules.
- **Option C — Dedicated S0 role with measurement contract and copy guard (chosen).**

## Consequences

- **Easier:** repeatable, comparable craft benchmarks and evidence-backed pipeline improvements.
- **Harder:** each study requires local media analysis and frame-by-frame contact-sheet inspection, plus explicit handling when a platform blocks anonymous download.
