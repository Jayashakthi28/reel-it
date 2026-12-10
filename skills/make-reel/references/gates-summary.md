# Gates Summary Checklist

Every gate below is mandatory:

1. **Generator != reviewer (`config/agents.yaml`):** `S3r`, `S5`, `S7r`, and `S12` must run on a different model from the artifact generator.
2. **Fact-check clearance (`S2`):** writers may state only `VERIFIED`, `FIX` (corrected wording), or `TRADITIONAL` (honest framing) claims. Never `REJECT`.
3. **Plain-word gate (`S4`/`S5`):** pack `language.yaml#plain_words` (`everyday` free, `never_use` banned, `gloss_once` shown before named).
4. **Learn-new test (`S4`/`S5`):** non-obvious one-sentence takeaway with mechanism.
5. **Hook & pacing shape (`S4`/`S5`):** concrete object+number or action in progress at `0–3 s`; visual+spoken+text by `1.5 s`; first visible payoff `<= 15 s`; `<= 25 words` per fact; 3–5 facts/60 s; one running phrase; no template endings; **1 post-payoff ask** after `>= 0.5 s` hold (no follow ask in reel); 3-beat ending `>= 8 s`.
6. **Scene continuity & visual rate (`S6`/`S6g`):** verbatim text; hard cuts only at speaker change or designed pause; never split a sentence across a shot change; `>= 4` setups/60 s; `<= 2` consecutive same-framing beats; new element `<= 5 s`; bounds & props green.
7. **Audio QA (`S8`/`S9g`/`S10`):** dry-run verified plan; turn-coverage gate; clip gate (`<= 0.04` RMS/peak); natural pace (`atempo = 1.0`, two-sided pacing gate); bed fills gaps; `-14 LUFS` master.
8. **Multimodal render check (`S11`/`S12`):** contact-sheet visual review + `pacing.py` (`>= 85%` fill, no unlisted pause `> 1.2 s`, `<= 1` hold `<= 2 s`, `<= 5 s` visual change, `>= 4` setups/60 s) + `check-continuity`.
9. **Learning gate (`S17`):** `allGreen: true` on golden cases across affected packs + explicit human `--approved-by` before promotion.
