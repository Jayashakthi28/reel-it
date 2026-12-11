# Gates Summary Checklist

Every gate below is mandatory:

1. **Generator != reviewer (`config/agents.yaml`):** `S3r`, `S4b`, `S5`, `S7r`, and `S12` must run on a different model from the artifact generator.
2. **Fact-check clearance (`S2`):** writers may state only `VERIFIED`, `FIX` (corrected wording), or `TRADITIONAL` (honest framing) claims. Never `REJECT`.
3. **Story & blind comprehension (`S4a`/`S4b`):** the prose story states who is talking, where, what already happened and one turn; a different model retells it blind and must answer who/where/what happened/what is learned and why. Any missing or wrong answer sends the story back.
4. **Plain-word gate (`S4`/`S5`):** pack `language.yaml#plain_words` (`everyday` free, `never_use` banned, `gloss_once` shown before named).
5. **Learn-new test (`S4`/`S5`):** non-obvious one-sentence takeaway with mechanism.
6. **Hook & shape (`S4`/`S5`):** concrete object+number or action in progress at `0–3 s`; visual+spoken+text by `1.5 s`; first visible payoff `<= 15 s`; **one non-obvious mechanism per reel** (the turn) with the routine it implies, `<= 25 words` per fact line; one running phrase; no template endings; **1 post-payoff ask** after `>= 0.5 s` hold (no follow ask in reel); 3-beat ending `>= 8 s`.
7. **Scene contract & continuity (`S6`/`S6g`):** `meta.format` / `meta.pace_profile` equal the pack's `script_defaults`; verbatim text; hard cuts only at speaker change or designed pause; never split a sentence across a shot change; change rate per the pack's `acceptance` numbers; `<= 2` consecutive same-framing beats; bounds & props green.
8. **Audio QA (`S8`/`S9g`/`S10`):** dry-run verified plan; turn-coverage gate; clip gate (`<= 0.04` RMS/peak); natural pace (`atempo = 1.0`, two-sided pacing gate); bed fills gaps; `-14 LUFS` master.
9. **Multimodal render check (`S11`/`S12`):** contact-sheet visual review + `pacing.py` judged against the pack's `acceptance` numbers (rubric fallbacks only when a pack declares none) + `check-continuity`; no render is deliverable without `PASS`.
10. **Learning gate (`S17`):** `allGreen: true` on golden cases across affected packs + explicit human `--approved-by` before promotion.
