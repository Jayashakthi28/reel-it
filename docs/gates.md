# Review and mechanical gates

`reel-it` is built around **unskippable gates**. Editorial gates catch weak hooks, jargon, unverified claims, and canon breaks before spending audio or render compute; mechanical gates verify bounds, props, audio continuity, and pacing in code.

## 1. Core gate invariants

1. **Generator != reviewer:** the model that reviews or judges an artifact (`S3r`, `S5`, `S12`, `S7r`) must differ from the model that generated it (`S3`, `S4`, `S6`, `S7`, `S9`). A generator's own `review.json` is a run record, never a pass verdict.
2. **Fact-check-only claims:** writers (`S4`) may state only facts cleared as `VERIFIED`, `FIX` (using the corrected broadcast-safe wording), or `TRADITIONAL` (with its honest evidence line) in `S2 fact-check.md`. `REJECT` items and unsourced numbers are hard blockers.
3. **Read-only reviewers:** `S5` and `S12` reviewers never edit `script.md` or `script.json` directly. They write `reviews/*.json` with exact `line_fixes[]` and `defects[]` routed to `owning_stage`.
4. **Max 3 revision rounds:** an `S5 REVISE` loop runs at most 3 rounds back to `S4`. If blocking defects remain after round 3, the concept is `DROP`ped and the pipeline moves on. A dropped reel keeps a short `dropped-reason.md` (last blocking items) next to it.
5. **Bounded recovery, never silent:** a failed gate, a stage with no outputs, or one malformed reviewer `review.json` triggers an automatic fix round (see the engine README "Recovery" section) instead of ending the run. Every recovery is logged with its attempt, reason and model, so the scorecard counts the rework. A reel only fails after its rounds are spent; `retry` then resumes it without redoing passed stages. Gate fix rounds have their **own cap** per owning stage, separate from the review rounds, so a stage that already used its review rounds can still repair a contract violation the gate named exactly.

## 2. Stage-by-stage gates

| Stage | Gate type | What it checks | On failure |
|---|---|---|---|
| **S2** | Editorial + spot-audit | Every cited URL actually opened; broadcast-safe wording (2–4 plain sentences + caveats); safety & policy flags | `REJECT` drops nugget; `FIX` binds downstream wording |
| **S3r** | Editorial (`concept-judge`) | Hook (≥7/10), novelty vs `catalog.json` (≥6/10), total ≥56/80, no criterion <4, no `REJECT` nuggets | `BACKLOG` or `DROP` before any script is written |
| **S5** | 4-agent panel | **Listener** (blind retelling 5/5 MATCH, plain-word gate, learn-new test, register) · **Fact-compliance** (1:1 claim trace, policy) · **Engagement** (hook, ≤15 s visible payoff, ≤25 words/fact, running phrase, 1 ask after payoff, 3-beat ending) · **Continuity** (canon, novelty, character fit) | `REVISE` (≤3 rounds with exact line fixes) → `S4`; else `DROP` |
| **S6g** | Code gates | `prepare-reel`, `check-bounds`, `check-props` (every named object visible or marked `NEEDS-ASSET`), verbatim text match, no mid-sentence shot split or mid-sentence pause | The gate's exact output goes to `S6` as a fix round (`fix only these`); the gate reruns, up to 3 gate fix rounds **counted apart from S6's review rounds**, before the reel fails. `NEEDS-ASSET` triggers `S7 prop-artist` |
| **S7r** | Vision review | Style match with pack theme and readability at phone size on `asset-sheet.png` | Redraw asset before rendering |
| **S8** | Dry-run code gate | Voice plan dry-run emits **exactly 1 TTS request** per take (`planned_requests === 1`); `reel-natural` pace profile; no speed-up (`atempo = 1.0`) | Fix `voice-plan.json` before spending TTS quota |
| **S9g** | Audio/ASR code gates | Turn-coverage gate (ASR alignment ≥ `coverage_min`), **clip gate** (first/last 20 ms ≤ 0.04 RMS/peak), pause-error bounds, two-sided pacing gate (neither too slow nor rushed), same-speaker seam jitter check | Re-align or re-take (bounded by quota); never pass via speed-up |
| **S10** | Audio mix check | Dialogue 0 dB, bed ducking under speech, no digital silence holes (room tone/bed fills gaps), −14 LUFS / −1 dBTP master | Fix `sound-plan.json` / mix |
| **S11** | Render code gate | `check-continuity`, stream lengths, colour space, contact sheet + speaker-change tiles generated | Fix scene/render defect |
| **S12** | Vision + watch-through (`reel-reviewer`) | Frame-by-frame visual match, audio watch-through, `tools/measure/pacing.py` measurements (`speech_fill_pct ≥ 85%`, no unlisted pause > 1.2 s, ≤ 1 hold ≤ 2 s, new visible element ≤ 5 s, ≥ 4 distinct setups / 60 s), retention audit RA-1..RA-15, CTA timestamp check | Route each blocking defect to `owning_stage` (`S4`/`S6`/`S7`/`S8`–`S11`) |
| **S12a** | Cover gate + vision review (`cover-designer`) | Runs after S12 PASS, before S13. `check-cover` verifies `<= 6` hook words, hook + faces inside 1:1 (`1080×1080`) & 4:5 (`1080×1350`) profile-grid crops, `minGlyphPx`, WCAG contrast `>= 4.5`, zero face/text overlap, and valid `1080×1920` PNG. Independent vision model (`!=` generator) audits 1 s thumbnail clarity, curiosity, honesty, and brand fit | Fix `cover-brief.json` and re-render `cover.png` |
| **S12c** | Caption checker + different-model pick (`caption-writer`) | Runs only after S12 PASS, before S13. Code gate (`skills/caption-writer/scripts/check_caption.py`): total ≤ pack max (platform 2,200), hook line ≤125 chars, hashtag count/format/duplicates/ban list within pack cap, `@`-mentions ≤20, no `never_use`/pack banned words, pack-required lines (sources/disclosure/sign-off) verbatim, emoji cap. Editorial gate: 3 variants scored by a model ≠ writer (hook, clarity, honesty vs reel, plain words, ask discipline, hashtag quality, length); spoken ask never repeated; exactly one caption follow/save CTA | Checker failure blocks the variant; below-threshold pick returns exact `line_fixes[]` (max 2 rounds), then escalates to S13 human review |

## 3. Generic script craft gates (enforced at S4 & S5)

These rules apply across every pack; pack files supply the concrete word lists, register rules, and format mappings:

- **Plain-word gate:** every content word outside the pack's `plain_words.everyday` list must have a plain replacement (`never_use` is banned) or a same-line gloss (`gloss_once`). Technical terms are named only *after* a plain explanation ("show, then name").
- **Learn-new test:** the writer and reviewer state the single sentence a viewer would tell a friend (*"I didn't know that …"*). It fails if it is common knowledge or lacks its mechanism.
- **Hook:** first 1–3 s opens on a concrete object with a number or an action already in progress, carrying visual + spoken line + on-screen text by 1.5 s. No greeting, logo, or claim-only opener.
- **First visible payoff ≤ 15 s:** something visibly happens on screen within 15 s that partially answers the hook (a denial does not count).
- **≤ 25 words per fact:** each fact (`claim -> why -> what to do`) fits in ≤ 25 words; reaction-only filler lines are cut; each teaching point is stated once.
- **One running phrase, no template endings:** plant one character phrase early and pay it off once at the end; ban generic credit-grab endings and consecutive-reel device repeats.
- **Exactly one ask after the payoff:** one in-character ask (comment question, save for a named use, or share to a named person) spoken after the payoff and a ≥ 0.5 s hold. No second ask, no ask before the payoff, and no follow ask inside the reel (follow belongs in the post caption).
- **Natural pace, cuts only at speaker change:** no speed-up (`atempo = 1.0`); shorten the script rather than speeding up audio; hard visual cuts (layout/background/slide) land only at speaker changes or designed pauses, never mid-sentence.

## 4. Caption gate (S12c, post-caption only)

The post caption is gated like any other artifact (`skills/caption-writer/`; limits reference `references/instagram-limits.md` in that skill):

- **Checker first:** no variant reaches the reviewer until `check_caption.py` passes it against the pack's `caption.yaml` + `language.yaml`. Length, hashtag, banned-word, required-line, and emoji failures are code facts, not opinions.
- **Honesty:** every caption claim traces to `fact-check.md` broadcast-safe wording; the hook's payoff must exist in the reel. Clickbait is a blocking defect at any rubric score.
- **Ask discipline:** the ask spoken in the reel is named in the review record and never repeated or paraphrased in the caption; the caption carries exactly one CTA — the pack follow/save line. At most one additional genuine comment question, never duplicating a spoken comment ask.
- **Generator ≠ reviewer:** the picking model differs from the writing model; scores for all checker-passing variants are recorded in `reviews/caption-writer.json`.

## 5. Cover gate (S12a, `check-cover` + vision review)

The reel cover (`templates/remotion-project` `Cover` composition + `skills/cover-designer/`) is gated before human review:

- **Mechanical gate (`npm run check-cover -- <reel-id>`):** verifies `<= 6` hook words, hook card + all character faces inside the `1:1` (`1080×1080`) and `4:5` (`1080×1350`) centre crops, minimum glyph height (`>= minGlyphPx`), WCAG 2.1 contrast ratio `>= 4.5` for text vs backing, zero overlap of text with faces or prop disc, and valid `1080×1920` PNG within size limits.
- **Independent vision review (`reviews/cover-review.json`):** a different vision-capable model audits 1-second thumbnail readability, honesty vs the reel's learn-new payoff, and profile-grid crops.
