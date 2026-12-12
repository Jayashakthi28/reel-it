# Instagram post-caption limits (verified 2026-12-11)

Platform numbers change without notice. This reference records what was
verified on 2026-12-11 and where, so the checker defaults and pack caps can
be re-checked instead of trusted. Re-verify before raising any pack cap.

## Verified limits

| Limit | Value | Source (read 2026-12-11) |
|---|---|---|
| Caption length | **2,200 characters** maximum | Meta for Developers, IG User Media reference, `caption` parameter: "Maximum 2200 characters, 30 hashtags, and 20 @ tags." <https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media> |
| Hashtags per caption (API reference) | **30** maximum | Same reference and sentence as above. |
| @-tags per caption (API reference) | **20** maximum | Same sentence as above. |
| Hashtags per post (app Help Center) | **5** maximum | Instagram Help Center, "Use hashtags on Instagram": up to 5 tags on a post; more than 5 and the comment won't post. <https://help.instagram.com/351460621611097> (Help Center pages render client-side; the 5-tag figure as of late 2026 is also reported consistently by secondary checks of that page, e.g. the October–December 2026 caption-limit guides.) |

## The 5-versus-30 discrepancy — plan for 5

Two Meta sources disagree: the developer API reference still says 30
hashtags, while the app-facing Help Center says 5 (changed from 30 in
December 2025). Meta has not documented what happens to hashtags 6–30 in
the app. The safe rule, used by the example pack and recommended here:

> **Stay at or under 5 hashtags.** A caption with ≤5 tags satisfies both
> published limits. The skill's default range (3–8) is therefore always
> capped by the pack maximum, and a pack maximum above 5 must cite a
> re-checked platform limit.

`check_caption.py` enforces the pack maximum plus the API's hard 30-tag
ceiling; the pack maximum is where the stricter app figure belongs.

## YouTube Shorts description limits

The YouTube Data API caps `snippet.description` at **5,000 characters**, and
the title at **100 characters**. The video title is not written by this skill
(the publisher takes it from script meta and appends `#Shorts`); the caption
file is the description.

- **First line:** there is no official description fold, but roughly the first
  **100 characters** show before the description is collapsed and are what
  search snippets surface. The skill caps line 1 at 100 characters.
- **Hashtags:** YouTube shows up to three hashtags above the title; more than
  15 hashtags in a description causes YouTube to ignore all of them. This
  skill requires **3–5**, including `#Shorts`, because the description is
  search text first.
- **Links and @-mentions** are allowed; neither is a hashtag substitute.

Sources: YouTube Data API `videos` resource (`snippet.title`,
`snippet.description` limits); YouTube Help, "Using hashtags" (the
three-above-title display and the 15-tag override rule). Re-check both before
raising the pack caps.

## First-line truncation ("…more") — unofficial measurements

Instagram publishes **no** official fold/truncation number: it depends on
surface, screen, and app version. Third-party measurements in 2026
consistently report:

- **Feed:** roughly the first **125 characters** show before "…more".
- **Reels tab:** roughly **55–60 characters** before "See more".

This skill adopts ≤125 characters for line 1 as its own rule (so the hook
renders whole in the feed) and recommends front-loading the punch into
the first ~55 characters for the Reels tab. Neither figure is a platform
guarantee — the checker enforces the 125-char skill rule because a hook
that survives the larger fold also reads well in the smaller one.

## Counting notes

- Everything in the caption counts toward 2,200: letters, spaces, line
  breaks, emoji, hashtags, and @-mentions share one budget.
- Hashtag format: letters, numbers, and underscores; spaces and special
  characters such as `$` or `%` end or break the tag.
- Emoji are multi-codepoint sequences; counters (including this skill's
  checker) count codepoints, so lengths and emoji counts are
  approximations at the margin. Stay comfortably inside every limit.

## Sources

- Meta for Developers — IG User Media reference (`caption` parameter):
  <https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media>
- Instagram Help Center — Use hashtags on Instagram:
  <https://help.instagram.com/351460621611097>
- Truncation measurements (~125 feed / ~55–60 Reels tab): third-party
  caption-preview tools and 2026 measurement write-ups; no official
  Instagram figure exists. Treat as estimates.
