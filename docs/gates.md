# Review and mechanical gates

`reel-it` is built around **unskippable gates**. Editorial gates catch weak hooks, jargon, unverified claims, and canon breaks before spending audio or render compute; mechanical gates verify bounds, props, audio continuity, and pacing in code.

## 1. Core gate invariants

1. **Generator != reviewer:** the model that reviews or judges an artifact (`S3r`, `S4b`, `S5`, `S12`, `S7r`) must differ from the model that generated it (`S3`, `S4a`, `S4`, `S6`, `S7`, `S9`). A generator's own `review.json` is a run record, never a pass verdict.
2. **Fact-check-only claims:** writers (`S4a`, `S4`) may state only facts cleared as `VERIFIED`, `FIX` (using the corrected broadcast-safe wording), or `TRADITIONAL` (with its honest evidence line) in `S2 fact-check.md`. `REJECT` items and unsourced numbers are hard blockers.
3. **Story before script:** `S4b` must retell the story prose blind and answer who is talking, where they are, what already happened, what the viewer learns and why. A wrong or missing answer routes the story back to `S4a`; the script stage may not repair a story defect.
4. **Read-only reviewers:** `S4b`, `S5` and `S12` reviewers never edit `story.md`, `script.md` or `script.json` directly. They write `reviews/*.json` with exact `line_fixes[]` and `defects[]` routed to `owning_stage`.
5. **Max 3 revision rounds:** an `S4b` or `S5` loop runs at most 3 rounds back to its owner. If blocking defects remain after round 3, the concept is `DROP`ped and the pipeline moves on. A dropped reel keeps a short `dropped-reason.md` (last blocking items) next to it.
6. **Bounded recovery, never silent:** a failed gate, a stage with no outputs, or one malformed reviewer `review.json` triggers an automatic fix round (see the engine README "Recovery" section) instead of ending the run. Every recovery is logged with its attempt, reason and model, so the scorecard counts the rework. A reel only fails after its rounds are spent; `retry` then resumes it without redoing passed stages. Gate fix rounds have their **own cap** per owning stage, separate from the review rounds, so a stage that already used its review rounds can still repair a contract violation the gate named exactly.
7. **Holds are not failures:** a command that exits `75` (`EX_TEMPFAIL`) puts the stage in `waiting`; the reel is resumable and nothing is graded as a failure.
8. **Only this attempt's outputs count:** before an agent or panel stage launches, existing expected outputs are moved aside (`<reel>/.stale/…`, or `<file>.prev` outside the reel), and an output is accepted only when the attempt itself wrote it (mtime ≥ attempt start − 2 s); a missing or stale file takes the no-output recovery path, so reviewer `PASS` verdicts or generator artifacts left over from an earlier round or run are never adopted (manual-launcher adoption of a human agent's finished work is unaffected, and tool-stage fingerprint reuse is untouched).

## 2. Stage-by-stage gates

| Stage | Gate type | What it checks | On failure |
|---|---|---|---|
| **S2** | Editorial + spot-audit | Every cited URL actually opened; broadcast-safe wording (2–4 plain sentences + caveats); safety & policy flags | `REJECT` drops nugget; `FIX` binds downstream wording |
| **S3r** | Editorial (`concept-judge`) | Hook (≥7/10), novelty vs `catalog.json` (≥6/10), **one turn** (≥7/10), total ≥63/90, no criterion <4, no `REJECT` nuggets | `BACKLOG` or `DROP` before any script is written |
| **S4b** | Blind comprehension (`comprehension-check`) | Reads the story prose only (different model) and answers who is talking, where, what already happened, what the viewer learns and why; confusion points quoted with severity | `REVISE` (≤3 rounds with exact story-line fixes) → `S4a`; no situation and no turn → `DROP` |
| **S5** | 4-agent panel | **Listener** (blind retelling 5/5 MATCH, plain-word gate, learn-new test, register) · **Fact-compliance** (1:1 claim trace, policy) · **Engagement** (hook, ≤15 s visible payoff, one turn, ≤25 words per fact line, running phrase, 1 ask after payoff, 3-beat ending) · **Continuity** (canon, novelty, character fit) | `REVISE` (≤3 rounds with exact line fixes) → `S4`; a blocking defect whose `owning_stage` is an earlier stage routes to the earliest one instead; else `DROP` |
| **S6g** | Code gates | `script_defaults` contract (`meta.format`/`meta.pace_profile` equal to the pack's), `prepare-reel`, `check-bounds`, `check-props` (every named object visible or in `needs_asset[]`), `check-explainer` (cut-in wording copied from the host line, placement, card geometry, real-font text fit), verbatim text match, no mid-sentence shot split or mid-sentence pause | The gate's exact output goes to `S6` as a fix round (`fix only these`); the gate reruns, up to 3 gate fix rounds **counted apart from S6's review rounds**, before the reel fails. A non-empty `needs_asset[]` (or a scene-director defect owned by the prop artist) triggers `S7 prop-artist` |
| **S7r** | Vision review | Style match with pack theme and readability at phone size on `asset-sheet.png` | Redraw asset before rendering |
| **S8** | Dry-run code gate | Voice plan dry-run emits **exactly 1 TTS request** per take (`planned_requests === 1`); `reel-natural` pace profile; no speed-up (`atempo = 1.0`) | Fix `voice-plan.json` before spending TTS quota |
| **S9g** | Audio/ASR code gates | Turn-coverage gate (ASR alignment ≥ `coverage_min`), **clip gate** (first/last 20 ms ≤ 0.04 RMS/peak), pause-error bounds, two-sided pacing gate (neither too slow nor rushed), same-speaker seam jitter check | Re-align or re-take (bounded by quota); never pass via speed-up |
| **S10** | Audio mix check | Dialogue 0 dB, bed ducking under speech, no digital silence holes (room tone/bed fills gaps), −14 LUFS / −1 dBTP master | Fix `sound-plan.json` / mix |
| **S11** | Render code gate | `check-continuity`, stream lengths, colour space, contact sheet + speaker-change tiles generated | Fix scene/render defect |
| **S12** | Vision + watch-through (`reel-reviewer`) | Frame-by-frame visual match, audio watch-through, `tools/measure/pacing.py` measurements judged against the pack's `acceptance:` block (when declared; otherwise the rubric's fallback bands), retention audit RA-1..RA-16, CTA timestamp check | Route each blocking defect to `owning_stage` (`S4`/`S6`/`S7`/`S8`–`S11`); a render is never reported deliverable without `PASS` |
| **S12a** | Cover gate + vision review (`cover-designer`) | Runs after S12 PASS, before S13. `check-cover` verifies `<= 6` hook words, hook + faces inside 1:1 (`1080×1080`) & 4:5 (`1080×1350`) profile-grid crops, `minGlyphPx`, WCAG contrast `>= 4.5`, zero face/text overlap, and valid `1080×1920` PNG. Independent vision model (`!=` generator) audits 1 s thumbnail clarity, curiosity, honesty, and brand fit | Fix `cover-brief.json` and re-render `cover.png` |
| **S12c** | Caption checker + different-model pick (`caption-writer`) | Runs only after S12 PASS, before S13. Code gate (`skills/caption-writer/scripts/check_caption.py`): Instagram total ≤ pack max (2,200), first line ≤125 chars, 3–8 hashtags; YouTube description ≤5,000, first line ≤100 chars, 3–5 hashtags including `#Shorts`; hashtag format/duplicates/ban list, `@`-mentions ≤20, no `never_use`/pack banned words, pack-required lines (sources/sign-off, and a disclosure only when the pack sets `ai_disclosure`) verbatim, emoji cap. Editorial gate: 3 variant pairs scored by a model ≠ writer (hook, clarity, honesty vs reel, plain words, ask discipline, hashtag quality, length, platform fit); spoken ask never repeated; exactly one caption follow/save CTA per platform; the two texts differ | Checker failure blocks the variant; below-threshold pick returns exact `line_fixes[]` (max 2 rounds), then escalates to S13 human review |

## 3. Generic script craft gates (enforced at S4a, S4 & S5)

These rules apply across every pack; pack files supply the concrete word lists, register rules, and format mappings:

- **One turn:** the reel carries exactly one non-obvious mechanism (the turn), with its why. Every other teaching line is the routine that mechanism implies. A second independent mechanism is a blocking defect, not extra value.
- **Situation before substance:** the story's first lines name who is talking, where they are and what already happened; the story gate (`S4b`) fails a reel that starts mid-procedure.
- **Learn-new sentence:** ≤ 15 words, one fact, in the pack's spoken language, with its mechanism. It fails if it is common knowledge, carries a second fact, or lacks the why.
- **Plain-word gate:** every content word outside the pack's `plain_words.everyday` list must have a plain replacement (`never_use` is banned) or a same-line gloss (`gloss_once`). Technical terms are named only *after* a plain explanation ("show, then name").
- **Hook:** first 1–3 s opens on a concrete object with a number or an action already in progress, carrying visual + spoken line + on-screen text by 1.5 s. No greeting, logo, or claim-only opener.
- **First visible payoff ≤ 15 s:** something visibly happens on screen within 15 s that partially answers the hook (a denial does not count).
- **≤ 25 words per fact line:** a line-length rule, not a fact count. Reaction-only filler lines are cut; each teaching point is stated once.
- **One running phrase, no template endings:** plant one character phrase early and pay it off once at the end; ban generic credit-grab endings and consecutive-reel device repeats.
- **Exactly one ask after the payoff:** one in-character ask (comment question, save for a named use, or share to a named person) spoken after the payoff and a ≥ 0.5 s hold. No second ask, no ask before the payoff, and no follow ask inside the reel (follow belongs in the post caption).
- **Natural pace, cuts only at speaker change:** no speed-up (`atempo = 1.0`); shorten the script rather than speeding up audio; hard visual cuts (layout/background/slide) land only at speaker changes or designed pauses, never mid-sentence.
- **Binding meta:** `meta.format` and `meta.pace_profile` are the pack's `script_defaults`, checked mechanically by `S6g`. A wrong format silently disables designed pauses, room tone and the pacing gate, which is why it is a contract and not a prompt suggestion.

## 4. Caption gate (S12c, post-caption only)

The two post captions (Instagram and YouTube) are gated like any other artifact (`skills/caption-writer/`; limits reference `references/instagram-limits.md` in that skill):

- **Checker first:** no variant reaches the reviewer until `check_caption.py` passes each platform file against the pack's `caption.yaml` + `language.yaml` (`--platform instagram|youtube`). Length, hook, hashtag (including `#Shorts`), banned-word, required-line, and emoji failures are code facts, not opinions.
- **Honesty:** every caption claim traces to `fact-check.md` broadcast-safe wording; the hook's payoff must exist in the reel. Clickbait is a blocking defect at any rubric score.
- **Ask discipline:** the ask spoken in the reel is named in the review record and never repeated or paraphrased in the caption; each caption carries exactly one CTA — the pack follow/save line. At most one additional genuine comment question, never duplicating a spoken comment ask.
- **Generator ≠ reviewer:** the picking model differs from the writing model; scores for all checker-passing variants are recorded in `reviews/caption-writer.json`.
- **Platform difference:** `caption.instagram.txt` and `caption.youtube.txt` are written separately (different opening line and shape); `caption.txt` is a copy of the Instagram file for backward compatibility.

## 5. Cover gate (S12a, `check-cover` + vision review)

The reel cover (`templates/remotion-project` `Cover` composition + `skills/cover-designer/`) is gated before human review:

- **Mechanical gate (`npm run check-cover -- <reel-id>`):** verifies `<= 6` hook words, hook card + all character faces inside the `1:1` (`1080×1080`) and `4:5` (`1080×1350`) centre crops, minimum glyph height (`>= minGlyphPx`), WCAG 2.1 contrast ratio `>= 4.5` for text vs backing, zero overlap of text with faces or prop disc, and valid `1080×1920` PNG within size limits.
- **Independent vision review (`reviews/cover-review.json`):** a different vision-capable model audits 1-second thumbnail readability, honesty vs the reel's learn-new payoff, and profile-grid crops.
