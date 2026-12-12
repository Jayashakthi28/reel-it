# Packaging vs content

A reel's numbers mix two kinds of choices. Keep them apart, or the next reels change the wrong
thing.

| Side | Choices | Mostly moves | Read it from |
|---|---|---|---|
| Packaging | posting time (hour, weekday, time bucket), title style and length, caption first-line style, caption length, the caption ask, emoji, hashtags, cover hook | views and reach: whether a viewer starts the reel | the `packaging:` line per reel; `report --by <feature>` tables |
| Content | hook line, story, turn position, the teaching fact, pacing, length | view%, skip rate, saves, shares, comment questions: whether they stay and act | `script.md`, `story.md`, `script.json`, the `content:` line |

## Attributing one reel

- Views or reach far from the median, but view% and per-view rates near it: **packaging**.
- Views near the median, but view%, skip rate, saves or shares far from it: **content**.
- Both moved, or the reel differs from its neighbours in several ways: **unclear**. Say so.
- Comments asking what something is, or what the number was: **content** (clarity).

## Reading the feature report

- `n` is the number of reels in a bucket. A bucket under 3 reels is **too few**: report it, never
  compare it.
- `^` / `v` mean the bucket median is above / below the platform's overall median. With fewer than
  `min_n_for_lift` matched reels there are no percentages; never invent one.
- Buckets differ in more than one feature. "Evening reels had more views" means the evening
  reels coincided with more views; the topic, the hook or the week may explain it.
- A real packaging learning needs a controlled comparison: the same kind of reel posted at
  different values of ONE variable. That is what `posting_plan` sets up.

## The posting plan

- One `variable` from: `time_bucket`, `hour`, `weekday`, `title_style`, `title_length`,
  `caption_style`, `caption_length`, `ask_type`, `hashtag_set`, `hashtag_count`, `cover_hook`.
- `hold_constant` names the packaging choices kept identical across the slots (e.g. the same
  hashtag set, the same caption style).
- 2-10 slots, each a different value, in order. `at` is optional, ISO 8601 with an offset; the
  owner schedules with `publish --at` after approving each reel.
- Prefer cheap, reversible variables first: posting time, then hashtags, then caption first-line
  style, then title style.
