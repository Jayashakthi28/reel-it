# Caption structure: anatomy of the two published texts (S12c)

The reel is published on two surfaces that read differently. Both are written
from the same cleared facts; neither is a copy of the other. Every variant
follows both anatomies; only the hook angle changes.

## Instagram — `caption.instagram.txt`

```text
<hook line — learn-new fact, <= 125 chars>
<recap line 1 — what happens, with why>
<recap line 2 — the mechanism in plain words>
<recap line 3 — what to do instead / the takeaway>        (2-4 recap lines total)
<optional genuine question>                               (at most one)
<one caption CTA line — pack follow/save line>
<Sources: ...>                                            (only if pack requires / numbers stated)
<disclosure line>                                         (verbatim, if pack configures one)
<sign-off>                                                (verbatim, if pack defines one)
<hashtags — own final line, 3-8>
```

Worked example (`examples/onion-tears-caption.txt`, example pack; the example
pack keeps its disclosure on):

```text
Slice an onion and it makes its own tear gas — chill it first to slow it down 🧅
Cutting crushes the cells, so two tucked-away enzymes finally mix.
They release a sulfur gas that floats up and stings the moisture in your eyes.
Your eyes water to wash it out — chilling slows those enzymes, and a sharp knife crushes fewer cells to start.
Do you chill yours first, or just cry through taco night?
Follow for one real kitchen experiment every week.
Sources: Royal Society of Chemistry · Library of Congress
Animated characters · made with AI · Kitchen Science example pack
— Mira & Nana Rose, from the kitchen counter
#KitchenScience #FoodScience #OnionHacks #CookingTips #EverydayScience
```

## YouTube Shorts — `caption.youtube.txt`

The YouTube **title** is not in this file: the publisher takes it from
`script.json` meta and appends `#Shorts`. This file is the description.

```text
<hook + search keywords in the first ~100 chars>
<summary line 1 — what the video answers>
<summary line 2 — the mechanism, with why>                (2-4 summary lines total)
<one caption CTA line — pack follow/save line>
<Sources: ...>                                            (only if pack requires / numbers stated)
<disclosure line>                                         (verbatim, if pack configures one)
<sign-off>                                                (verbatim, if pack defines one)
<hashtags — 3-5, including #Shorts>
```

Worked example (`examples/onion-tears-caption.youtube.txt`, example pack):

```text
Chilling an onion slows its tear gas 🧅
Cut it cold and the two enzymes that mix to sting you work slower.
A sharp knife crushes fewer cells, so less of that gas reaches your eyes.
Follow for one real kitchen experiment every week.
Animated characters · made with AI · Kitchen Science example pack
— Mira & Nana Rose, from the kitchen counter
#KitchenScience #FoodScience #Shorts
```

## Line 1 — the hook

- **Instagram budget:** 125 characters maximum so the whole line shows before
  "…more" in the feed (skill rule; the platform publishes no official fold
  number — see `instagram-limits.md`). Aim to land the punch in the first ~55
  characters: the Reels-tab fold is shorter than the feed fold.
- **YouTube budget:** about 100 characters. YouTube search and the collapsed
  description both read this line, so it carries the hook **and** the words a
  viewer would search: the object, the action, the outcome.
- **Content:** the learn-new fact itself, or the concrete object + number /
  action already in progress that carries it — same craft as the reel's first
  3 seconds, in text.
- **Honesty test:** underline every claim in the hook. Each must be paid off
  by the reel, ideally in its first visible payoff. "Wait for it…", "You won't
  believe #3", and any superlative the reel doesn't prove are blocking
  defects, however catchy.
- **One line, no greeting.** No "Hey everyone!", no emoji-only opener, no
  hashtag in line 1 (it wastes the fold and reads as bait).
- **Different on each platform.** A viewer who meets both posts should not see
  the same sentence twice. Write the Instagram line for the thumb, the YouTube
  line for the search box and the collapsed description.

## Body lines — what the viewer learned, with the WHY (2–4 lines)

- One short spoken-register sentence per line; each carries claim → why (→
  what to do). The viewer who never watched with sound should still leave
  knowing the mechanism.
- Plain words by pack rule: `everyday` words freely; `never_use` words never;
  a `gloss_once` technical term only after its plain gloss ("show, then
  name"), exactly as in the script.
- Numbers only if the fact-check cleared them with an opened source. Spell
  spoken-style numbers the pack way ("twenty minutes", "half a degree") where
  the pack register does.
- Recap, don't transcribe: fewer words than the script, no speaker tags, no
  stage directions, no timestamps.

## The optional question

At most one, and only when it asks about the viewer's own experience or setup
— a question people can actually answer differently. It must not duplicate the
reel's spoken comment ask, and it must not be an imperative in question
costume ("Comment below if…?"). If the reel's spoken ask *was* a comment
question, skip this line entirely. The YouTube description normally skips it:
search text is not a conversation.

## The caption CTA line (exactly one per platform)

The follow/save ask lives here and only here — the script rules already ban
follow asks inside the reel. Copy the pack line verbatim from `caption.yaml`
(`cta.line_from`, typically a `language.yaml` `cta_lines` entry with
`placement: caption`). Rules:

- Never repeat or paraphrase the ask spoken in the reel (comment/save/share).
  The reviewer names the spoken ask in the review record and checks both
  captions hold zero copies of it.
- One CTA line per platform. A "save this" *and* "follow for more" caption is
  two asks and fails the ask gate even if both lines are short.

## Sources, disclosure, sign-off

- **Sources line:** include it when `caption.yaml` requires it, and whenever
  the caption states a number or a named mechanism — short opened-source
  titles from the fact sheet, using the pack template (`Sources:
  {source_titles}`).
- **Disclosure:** pack-configurable. When `caption.yaml` sets `ai_disclosure`
  to a string, paste that line verbatim on each platform. When it is `false`
  (or absent), the pack requires no disclosure line and the caption carries
  none. Rewording a required disclosure is a defect, not a style choice.
- **Sign-off:** the pack's closing identity line, verbatim, after the
  CTA/sources and before the hashtags. It is not an ask; keep it ask-free.

## Hashtags and emoji

- **Instagram count:** 3–8 relevant tags by default, never above the pack
  maximum in `caption.yaml` and never above the stricter platform figure
  (`instagram-limits.md` — currently plan for ≤5). The checker enforces the
  pack numbers.
- **YouTube count:** 3–5 relevant tags, including `#Shorts`. Fewer than
  Instagram, because the description is search text first.
- **Relevance:** each tag names the topic, object, mechanism, or the pack pool
  (`always_include` tags are mandatory, pool tags are suggestions). Generic
  mega-tags and engagement bait (`#followme`, `#like4like`, …) are banned by
  pack policy — the checker enforces the pack ban list.
- **Format:** letters/digits/underscore only, no spaces, no punctuation, no
  duplicates (case-insensitive). One final line of tags; never woven into the
  hook.
- **Emoji:** only within the pack emoji policy (count cap, allowed set). Emoji
  punctuate; they never replace the plain word they picture, and required
  lines stay emoji-free.

## Length budget

Instagram's hard maximum is 2,200 characters; the working budget is far
smaller: hook (≤125) + 2–4 recap lines + optional question + one CTA +
required lines + ≤8 hashtags should normally land well under ~600 characters.
YouTube allows 5,000, but a Shorts description has no reason to run long: the
first ~100 characters carry the hook, and 2–4 summary lines do the rest.
Anything longer is usually a transcript pasted into the box — cut body lines
before cutting the why.
