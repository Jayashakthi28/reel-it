# 0006 — Caption writer (S12c): a gated post-caption stage after reel review

- **Status:** Proposed
- **Date:** 2026-12-11
- **Deciders:** caption-writer agent; project owner to accept

## Context

A reel can pass every gate — fact-check, script panel, scene, voice, render, reel review — and still ship with a post caption written from memory at publish time: the spoken ask repeated under the video, a hook promising what the reel never shows, pack-banned words in the first line a scrolling viewer reads, and hashtags past the platform limit. That late, ungated text is a recurring source of back-and-forth rework between agents and the project owner, and none of the existing stages own it (`script.json` carries only unchecked `post.caption` / `post.hashtags` stubs). The project owner's motive for the packaging stages is to cut exactly this rework loop with a model-grading step plus deterministic gates.

Instagram's published limits also needed checking before encoding any rule: as of 2026-12-11 the Meta developer API reference still states "Maximum 2200 characters, 30 hashtags, and 20 @ tags" for a caption, while the app-facing Help Center says up to 5 hashtags per post (changed from 30 in December 2025). The first-line "…more" fold has no official figure; third-party measurements put it near 125 characters in the feed and 55–60 on the Reels tab. Details and source links live in `skills/caption-writer/references/instagram-limits.md`.

## Decision

1. **A dedicated post-S12 packaging stage, `caption-writer` (S12c).** Runs after reel review passes (S12) and before human review (S13), writing the Instagram *post* caption (not the on-screen caption track) from `script.json`, `script.md`'s learn-new sentence, and `fact-check.md` broadcast-safe wording. The letter suffix keeps S13–S17 numbering stable.
2. **Structure:** line 1 is a ≤125-character hook tied to the learn-new fact and paid off by the reel; 2–4 short lines recap what the viewer learned with the why; at most one genuine comment-driving question; exactly one caption CTA (the pack follow/save line) and never a repeat of the ask spoken in the reel; sources/disclosure/sign-off lines verbatim when the pack requires them; 3–8 relevant hashtags by default, capped by the pack and by the stricter platform figure (example pack: 5).
3. **Three variants + different-model pick.** The writer drafts 3 variants (different hook angles), the deterministic checker gates each, and a reviewer model ≠ writer model picks by rubric (hook strength, clarity, honesty vs the reel, plain words, ask discipline, hashtag quality, length fit; max 2 rewrite rounds, then escalate to human review). All scores and checker output are recorded in `reviews/caption-writer.json`.
4. **Deterministic checker in the validation gate.** `skills/caption-writer/scripts/check_caption.py` enforces total/hook length, hashtag count/format/duplicates/ban list, `@`-mention cap, banned words (pack `never_use` plus pack additions), pack-required lines, and the emoji cap. `scripts/validate.sh` runs it against the bundled example caption and a negative fixture. The script stays stdlib-only (PyYAML used when present, targeted fallback otherwise) so any agent host can run it.
5. **Pack policy, not skill constants.** Limits, emoji policy, sign-off, required lines, and the caption CTA live in `packs/<channel>/caption.yaml` (example pack added), reusing `language.yaml` plain-word lists and `cta_lines`. The skill holds only the generic anatomy and rules.

## Options considered

- **Option A — A caption paragraph inside `make-reel`.** Rejected: it would duplicate the structure/rubric across hosts, escape the deterministic checker and validation, and keep the late-written, unreviewed caption problem.
- **Option B — Treat the `script.json` `post.caption` stub as the caption.** Rejected: stubs are written before the reel exists (no honesty check against the render or fact-check), carry no variants, pick, or checker evidence, and invite hashtag/length drift.
- **Option C — Dedicated S12c skill + pack policy + checker gate (chosen).** Matches how every other stage owns its artifact, keeps channel specifics in the pack, and removes the rework loop by catching limit/word/ask violations in code before a human ever sees the caption.

## Consequences

- **Easier:** one owned, checked caption artifact (`caption.txt`) ready for human review and the planned publisher; limit/word/ask defects fail in seconds instead of in publish-day review; variant scores give the learning loop signal on caption craft.
- **Harder:** one extra model call (the pick) and checker run per reel; pack authors must maintain `caption.yaml` (including keeping required lines in sync with `pack.yaml` disclosures); platform limits must be re-verified before any pack raises its hashtag cap above 5, since Meta's own pages currently disagree (30 API vs 5 app).
