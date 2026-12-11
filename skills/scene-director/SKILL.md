---
name: scene-director
description: "Package an approved script verbatim into script.json scenes, shots, poses, props, pause classes, and retention beats without splitting sentences across shot changes. Use for stage S6."
license: MIT
metadata:
  stage: S6
  reads_from_pack:
    - pack.yaml
    - language.yaml
    - characters/
    - formats.yaml
    - theme/
    - world-state.md
    - lessons/scene-director.md
---

# Scene Director (S6)

## Purpose

Turn an `S5`-approved `script.md` into a shootable `script.json` scene plan **without changing a word**: scenes follow paragraphs and sentences, the picture matches what is spoken at each moment, every named object is visible or flagged `NEEDS-ASSET` for `S7 prop-artist`, and the plan's `meta` carries the pack's **binding production defaults** (`script_defaults`).

Everything channel-specific comes from the active pack (`packs/<channel>/`).

## Inputs

- `content/<pack>/reels/<reel-id>/script.md` (`S5 PASS`)
- `packs/<channel>/pack.yaml` → `script_defaults` (the binding `meta.format` / `meta.pace_profile`)
- `packs/<channel>/theme/` (`theme.json`, `inventory.json`, `prop-lexicon.json`)
- `packs/<channel>/world-state.md`

## Outputs

- `content/<pack>/reels/<reel-id>/script.json`
- `content/<pack>/reels/<reel-id>/reviews/scene-director.json`

## References to read first

- `references/contract-reel-script.md`
- `references/contract-review.md`
- `references/lessons.md` and `packs/<channel>/lessons/scene-director.md` (if present)

## Procedure

1. Take the `## Story (spoken lines)` verbatim, in order. Split only at sentence boundaries (or clause boundaries strictly under the same-shot rule). Never reword, reorder, add, or drop spoken words; if a word must change, route a defect to `script-writer`.
2. Assign `pause_class` (`comma`, `beat`, `dramatic`, `scene`) or `pause_after_ms` only at sentence/paragraph boundaries (` … ` in `script.md` = a beat).
3. **Write the binding `meta` first:** `meta.format` and `meta.pace_profile` take the values from `packs/<channel>/pack.yaml#script_defaults`, verbatim. They are required fields with no fallback; `S6g` fails the plan when they are missing or different (a wrong format silently disables pacing, pause classes and room tone downstream). If the pack declares no `script_defaults`, write neither field and note it in your review.
4. For each scene, pick `background`, speaker `layout`, character poses, and `props` **only** from `packs/<channel>/theme/inventory.json` and character cards. Stage each taught fact in a fitting location from `world-state.md`.
5. Check the within-sentence continuity rule: a sentence may span two scenes only if the next scene keeps the **exact same shot** (`background`, `layout`, poses, `prop`, `camera`) and has **no designed pause** between them.
6. Check every row of `## On-screen objects` in `script.md`: every named object must be visible at its moment or listed in `needs_asset[]` (owning stage `prop-artist`). The array is the S7 trigger — an empty array means nothing needs drawing.
7. Run the mechanical gates (`S6g`: contract check, `prepare-reel`, `check-bounds`, `check-props`) via the configured renderer template scripts and resolve any failure before hand-off.
8. Run the Retention Audit (`RA-1`–`RA-15`) and record results in `reviews/scene-director.json`.

## Hard rules

- **Field limits (the gate rejects the file, not the scene):** every `script.json` value is validated mechanically by `prepare-reel` (S6g) against the pack theme and this contract — see `references/contract-reel-script.md` → *Validated limits*. The ones that most often bite: `direction`/`direction_en` **≤ 120 characters**; at most **3 props** per scene (`prop` + `props` together); `pause_after_ms` **≥ -350**; scene `id` matches `[A-Za-z0-9_-]+`; captions carry **no** `[tags]`. Meet them while writing, never after the gate complains.
- **Binding meta (required):** `meta.format` and `meta.pace_profile` must equal the pack's `script_defaults`. `S6g` checks both and fails the plan with the exact field when they are missing or different. Never invent a format, and never leave either field out.
- **Verbatim text:** packaging is never rewriting.
- **Cuts only at speaker change or designed pause:** hard cuts (layout, background, panel slide) may land **only** at a speaker change or a designed pause — never mid-thought inside a speaker's line.
- **Never split a sentence across a shot change** and never insert a pause inside a sentence.
- **Change rate:** when the pack declares an `acceptance:` block, its change-rate numbers are the floor. Without one: a new visible element (prop pop or state change) at least every 6 s, no 3 consecutive beats in the same framing, and a real place change for each new taught fact. A pan is not a change of place.
- **Hook by 1.5 s:** visual motion + spoken line + on-screen burst/label all present by 1.5 s.
- **Captions:** use the pack's theme caption style (`theme.json#caption.style`, default `bubble`; optional `chunks` only when the pack selects it).
- **CTA visible:** every spoken ask has a visible label or burst while spoken.
- **Pose & shake discipline:** vary poses; `point` only at a named prop/inset on screen; `shake` at most once per reel.
- **Muted test:** captions and on-screen text alone must carry the hook, each fact headline, and the CTA.

## Retention audit (`RA-1`–`RA-15`, record in `reviews/scene-director.json`)

| # | Check | Pass condition |
|---|---|---|
| RA-1 | Hook | Visual + spoken + on-screen text by 1.5 s; no greeting or establishing shot |
| RA-2 | Max static frame | No frame held > 8 s |
| RA-3 | New visual beat | At least one every <= 6 s (target <= 5 s) |
| RA-4 | Information beat | New beat every <= 6 s; hard fail at 8 s |
| RA-5 | Hard-cut placement | Layout/background/slide changes only at speaker change or designed pause; none inside a line |
| RA-6 | Scenes per line | ~1 scene per spoken line (split only for same-layout prop pop) |
| RA-7 | Prop/burst per fact | Every fact unit has a prop pop or burst without mid-line layout switch |
| RA-8 | CTA visible | Spoken ask carries a label or burst while spoken |
| RA-9 | Pose and shake | Varied poses; `point` only at visible prop/inset; `shake` <= 1 |
| RA-10 | Muted test | On-screen text + captions convey hook, fact headlines, and CTA |
| RA-11 | Distinct setups | Meets the pack's `acceptance:` number when declared; otherwise each new taught fact gets a real place or time change |
| RA-12 | New prop/state per beat | Every beat changes prop or state (pan alone fails) |
| RA-13 | Framing variety | <= 2 consecutive beats in the same framing |
| RA-14 | Place follows fact | Each taught fact staged in a real `world-state.md` location; a whole reel in one place fails |
| RA-15 | Caption style | Matches `theme.json#caption.style` (`bubble` default) |
| RA-16 | Binding meta | `meta.format` and `meta.pace_profile` equal the pack's `script_defaults` |
