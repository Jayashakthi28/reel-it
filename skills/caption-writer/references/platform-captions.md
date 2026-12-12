# Platform captions: one reel, two published texts

The reel is finished; the two places it is published read differently. Write
both from the same facts — the same reel, the same cleared wording — and let
the platform shape the text, never the other way round. Do not paste one
caption into both boxes.

## Instagram (`caption.instagram.txt`)

The caption is read in the feed and on the Reels tab, where only the first
line or so shows before "…more".

```text
<scroll-stopping first line — under 125 chars>
<2-4 short lines: what the viewer learned, and why>
<the payoff/fact with its why, in the pack's spoken register>
<one ask — the pack's follow/save line>
<sources / disclosure / sign-off, only when the pack requires them>
<3-8 hashtags on one final line>
```

- **First line wins the tap.** Put the surprising fact, the object, or the
  number in the opening line. No greeting, no hashtag, no "wait for it".
- **Short lines.** One thought per line; a reader on a phone should not meet
  a paragraph.
- **The payoff carries its why.** Recap the mechanism in fewer words than the
  reel; never paste transcript lines.
- **One ask.** Exactly one caption CTA, copied from the pack. A question that
  invites a real answer may be added separately, never as a second CTA.
- **Hashtags:** 3-8 by default, capped by the pack and the tighter platform
  figure (plan for 5), each naming the topic or mechanism.

## YouTube Shorts (`caption.youtube.txt`)

The YouTube **title stays from script meta** (the publisher appends
`#Shorts`). This file is the **description**. YouTube search reads the first
~100 characters, and the description is where relevant words belong.

```text
<hook + search keywords in the first ~100 chars>
<2-4 line summary: what it answers, with the why>
<one ask — the same caption CTA policy>
<sources / disclosure / sign-off, only when the pack requires them>
<3-5 hashtags including #Shorts>
```

- **Front-load the query.** Say the object and the outcome in the first
  sentence, in the words a viewer would type. Keyword-stuffed titles are not
  this file's job.
- **Summarise, do not repeat the script.** 2-4 lines; the viewer may have
  watched with sound off.
- **One ask**, same discipline as Instagram.
- **3-5 hashtags, including `#Shorts`.** Fewer than Instagram: the
  description is search text first, a tag list second.
- **No duplicate text.** Write a different opening line from the Instagram
  version; a viewer meeting both should not feel copy-paste.

## What changes between the two

| | Instagram | YouTube Shorts description |
|---|---|---|
| First line | scroll-stopper, <125 chars | hook + searchable keywords, ~100 chars |
| Body | short spoken-register lines, payoff + why | 2-4 line summary, answer-first |
| Hashtags | 3-8, topic tags | 3-5, must include `#Shorts` |
| Title | platform takes the caption's first line | script meta title (publisher adds `#Shorts`) |
| Ask | one pack CTA | one pack CTA |

## Open-source caption skills surveyed (2026-12-12)

A short survey for borrowed structure only. None is installed or called at
run time; nothing here routes content, tokens or analytics to a third party.

| Skill | Licence | What it does well | Borrowed |
|---|---|---|---|
| `social-media-skills/skills` — `caption-writer` | MIT | First line is the whole game; goal-first structure; platform-specific formats | First-line discipline; "win the second line" test |
| `blacktwist/social-media-skills` — `caption-writer-sms` | MIT | Universal anatomy (hook, payoff, CTA), per-platform notes incl. Shorts | YouTube "first 2 lines answer the question" |
| `SkillMedev/skills` — `social-caption-writer` | MIT | Truncation cutoffs per platform; native length bands | 125-char Instagram fold; 138-150 char punchy band |
| `RobinBeraud/hermes-skills` — `caption-multiplatform` | MIT | One message → one caption per platform, then a local stdlib checker; no network | Separate platform outputs with a deterministic checker |
| `rediumvex/social-media-caption-generator-claude` | MIT | Platform-signal table: shares/saves per surface; title vs description split | YouTube title handled separately from description |
| `aydinfarro/Anthropics-Social-Media-Caption-Skill` | MIT | Goal-first protocol, per-platform spec table, pre-publish QA | QA checklist shape |
| `sergebulaev/instagram-skills` — `ig-caption-writer` | MIT | Four caption formulas (number-first, contrarian, cold-open, confession) | Hook-angle variety for the three variants |

Rules applied before borrowing: permissive licence, a `SKILL.md`/script read
in full, no bundled API calls, no relay or hosted generation, and no
telemetry. None of these skills ships a mandatory disclosure line; several
carry disclosure *slots*, which matches this skill's pack-configurable
`ai_disclosure` key.
