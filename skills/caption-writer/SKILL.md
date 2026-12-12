---
name: caption-writer
description: "Write the two published texts for a finished, reviewed reel from its script.json, fact-check wording, and channel pack: an Instagram caption with a <=125-character scroll-stopping first line, short recap lines carrying the learn-new fact and its why, one caption-only ask, and 3-8 hashtags; and a different YouTube Shorts description whose first ~100 characters carry the hook and search keywords, with a 2-4 line summary, one ask and 3-5 hashtags including #Shorts. The YouTube title stays from script meta. Disclosure lines are pack-configurable. Produces 3 variants for a different-model reviewer to pick. Use after reel review passes (S12), before human review (S13)."
license: MIT
metadata:
  stage: S12c
  reads_from_pack:
    - pack.yaml
    - caption.yaml
    - language.yaml
    - lessons/caption-writer.md
---

# Caption Writer (S12c)

## Purpose

A reviewed reel still needs the text published under it, and the two places it
is published do not read the same way. Written late, from memory, or by
copying the script, post captions repeat the spoken ask, promise what the reel
never shows, use words the pack bans in speech, bury the one fact worth
retelling behind the "…more" fold, and paste the Instagram text into YouTube.
This stage writes **two platform texts from the finished reel's own
artifacts** — `script.json`, the fact-check wording, and the pack — as three
variants, runs a deterministic checker on each platform version, and lets a
**different model** pick the winning pair by rubric. The catchiness is
drafted; the honesty, limits, and word rules are gated.

These are the **post captions** (the text under the published reel), not the
burned-in on-screen caption track, which belongs to the renderer template and
its `check-captions` gate.

Everything channel-specific — hashtag policy, emoji policy, sign-off,
required lines, plain-word lists, caption CTA line, disclosure — comes from
the active pack (`packs/<channel>/`). If `caption.yaml` is missing, stop and
record a blocking defect; never hard-code channel rules into a caption. An AI
or synthetic-media disclosure is **pack-configurable** (`ai_disclosure`) and
is not required when the pack sets it to `false`.

## Inputs

- `content/<pack>/reels/<reel-id>/script.json` (title, scenes, spoken ask; legacy `post.caption` / `post.hashtags` stubs, if present, are superseded by this stage's output)
- `content/<pack>/reels/<reel-id>/script.md` (`## Intended understanding`, the learn-new sentence, `## Sources`)
- `content/<pack>/knowledge/<batch>/fact-check.md` (broadcast-safe wording and opened sources for every claim the caption may make)
- `packs/<channel>/caption.yaml`, `packs/<channel>/language.yaml` (`plain_words`, `cta_lines`), `packs/<channel>/pack.yaml` (`ai_disclosure`)

## Outputs

- `content/<pack>/reels/<reel-id>/caption.instagram.txt` (the picked Instagram caption)
- `content/<pack>/reels/<reel-id>/caption.youtube.txt` (the picked YouTube Shorts description)
- `content/<pack>/reels/<reel-id>/caption.txt` (a verbatim copy of the Instagram caption, for backward compatibility with older tooling and publishers)
- `content/<pack>/reels/<reel-id>/reviews/caption-writer.json` (all 3 variants, checker results, reviewer scores, pick)

## References to read first

- `references/platform-captions.md`
- `references/caption-structure.md`
- `references/review-rubric.md`
- `references/contract-caption.md`
- `references/instagram-limits.md` (platform limits with sources; re-checked 2026-12-11)
- `packs/<channel>/lessons/caption-writer.md` (if present)

## Procedure

1. **Extract, do not invent.** From `script.json` take the title, the spoken lines, and the spoken ask (the one post-payoff comment/save/share ask, usually traceable to a `language.yaml` `cta_lines` entry). From `script.md` take the learn-new sentence ("I didn't know that…"). From `fact-check.md` take only broadcast-safe wording and opened-source titles. The caption may state nothing the fact-check did not clear.
2. **Draft 3 variants**, each a **pair** with different hook angles — fact-first, action-first, myth-bust. Each pair uses the same cleared facts but two different texts (`references/platform-captions.md`):
   - **Instagram:** line 1 hook ≤125 chars tied to the learn-new fact; 2–4 short recap lines carrying the payoff and its *why*; at most one genuine comment-driving question; exactly one caption CTA line (the pack follow/save line — never a repeat of the spoken ask); sources/disclosure/sign-off lines when the pack requires them; 3–8 relevant hashtags within the pack cap.
   - **YouTube Shorts description:** the first ~100 characters carry the hook and the words a viewer would search; a 2–4 line summary with the why; one caption CTA line; pack-required lines; 3–5 hashtags including `#Shorts`. The YouTube **title** is not written here — the publisher takes it from script meta.
   - Write a genuinely different opening line for each platform; never paste one into the other.
3. **Run the deterministic checker on every platform file** and fix failures before review — the checker is a gate, not advice:
   ```bash
   python3 <plugin_root>/skills/caption-writer/scripts/check_caption.py \
     <instagram-file> --platform instagram --pack packs/<channel>/caption.yaml \
     --language packs/<channel>/language.yaml --json
   python3 <plugin_root>/skills/caption-writer/scripts/check_caption.py \
     <youtube-file> --platform youtube --pack packs/<channel>/caption.yaml \
     --language packs/<channel>/language.yaml --json
   ```
   It enforces the platform length and hook limit, hashtag count/format/duplicates/ban list (`#Shorts` on YouTube), banned words (`never_use` plus pack additions), pack-required lines, and the emoji cap. A variant whose platform file fails the checker cannot be picked.
4. **Different-model pick.** A reviewer model ≠ the writer model scores the checker-passing variant pairs with `references/review-rubric.md` (hook strength, clarity, honesty vs the reel, plain words, ask discipline, hashtag quality, length fit, platform difference) and picks one. Record every score, the pick, and exact line fixes for any defect in `reviews/caption-writer.json`. If the best variant is below threshold, route the fixes back for a rewrite (max 2 rounds); after that, escalate with the best variant and the open defects noted for human review at S13 — never silently publish an unchecked caption.
5. Write the picked pair verbatim: `caption.instagram.txt`, `caption.youtube.txt`, and `caption.txt` as a byte-for-byte copy of the Instagram file. Files are plain text: no markdown, no surrounding quotes, no variant labels.

## Hard rules

- **Instagram first line ≤125 chars, paid off by the reel.** It must fit before "…more", name the learn-new fact (or the concrete object/action/number that carries it), and promise nothing the reel does not deliver. Front-load the punch into the first ~55 chars where possible (the Reels-tab fold is shorter; see `references/instagram-limits.md`).
- **YouTube first line ~100 chars, searchable.** Lead with the object and the outcome, in words a viewer would type; the rest of the summary carries the why. The title stays from script meta.
- **The two texts differ.** Different opening line and different shape. A pasted Instagram caption is a blocking defect on YouTube, and vice versa.
- **No clickbait the reel doesn't pay off.** If a hook claim needs a fact-check item marked `REJECT`, a number with no opened source, or a payoff the render doesn't contain, the variant is blocking-defective regardless of score.
- **2–4 recap lines with the WHY.** Short spoken-register lines, claim → why → what-to-do, in the pack's plain words. Reuse `plain_words.everyday` freely; `never_use` is banned (the checker enforces it); a `gloss_once` term may appear only with its gloss. Do not paste transcript lines wholesale — recap what was learned, in fewer words.
- **Ask discipline.** Exactly one caption CTA line per platform: the pack's follow/save line from `caption.yaml` / `language.yaml#cta_lines`. Never repeat, paraphrase, or stack the ask already spoken in the reel. At most one additional genuine question inviting real answers; it is not a second CTA and must not duplicate a spoken comment ask.
- **Hashtags by platform.** Instagram: 3–8, pack-capped, relevant, no engagement-bait or duplicates. YouTube: 3–5 including `#Shorts`, relevant. The pack maximum wins over the skill default range, and the stricter platform figure wins over both.
- **Pack-required lines verbatim.** Sources line, disclosure line, and sign-off appear exactly as the pack words them, when the pack requires them. The checker fails the caption if they are missing. The AI-disclosure line is required only when the pack sets `ai_disclosure` to a string; `ai_disclosure: false` means no line.
- **Emoji by pack policy only.** Stay within `caption.yaml` emoji limits; never let emoji replace plain words or carry the hook's meaning.
- **Generator != reviewer.** The picking model must differ from the writing model (`config/agents.yaml` stage `caption-writer`). The writer's own `reviews/caption-writer.json` scores are a run record, never the pick.
- **Worked examples.** `examples/onion-tears-caption.txt` (Instagram) and `examples/onion-tears-caption.youtube.txt` (YouTube) are passing captions for the bundled example fixture and example pack; `./scripts/validate.sh` re-checks both.

## Pre-publish gates (record in `reviews/caption-writer.json`)

1. **Checker gate:** both picked platform files pass `check_caption.py --platform instagram|youtube` with the pack files (exit 0, output recorded).
2. **Honesty gate:** every claim traces to `fact-check.md` broadcast-safe wording; hook payoff exists in the reel.
3. **Ask gate:** spoken ask identified by name/id; each caption contains zero repeats of it and exactly one caption CTA line.
4. **Pick gate:** reviewer model ≠ writer model; rubric scores recorded for all checker-passing variants; pick follows the rubric (highest total; ties break on honesty, then clarity).
5. **Difference gate:** the two first lines and bodies are not copies of each other; `caption.txt` is a byte-for-byte copy of `caption.instagram.txt`.

## Execution rule

- Do the work yourself in this session (no nested delegation). Write both platform files, `caption.txt`, and `reviews/caption-writer.json` before ending your turn. Variant drafting and the pick are two model calls; if your runtime cannot switch models mid-session, prepare the variants + checker results and record the pick as pending a different-model call — do not pick your own variant.
