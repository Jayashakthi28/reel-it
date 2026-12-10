# Contract: reel script (`script.json` & `timing.json`)

Every downstream stage (`S6`–`S12`) reads and writes this contract so any agent, TTS engine, or renderer can be swapped cleanly.

## Files

```text
content/<pack>/reels/<reel-id>/script.json        # written by S6 scene-director
content/<pack>/reels/<reel-id>/voice/<scene>.wav  # per-scene debug audio
content/<pack>/reels/<reel-id>/voice/dialogue.wav # continuous dialogue track
content/<pack>/reels/<reel-id>/voice/timing.json  # speech spans + optional word onsets
renders/<reel-id>.mp4                             # rendered video (gitignored)
```

## `script.json` schema

```jsonc
{
  "id": "example-reel-01",
  "version": 1,
  "meta": {
    "title": "...",
    "format": "comic",               // "comic" | "serial-narrated"
    "emotion": "curiosity",          // drives default music bed via pack sound-design.json
    "hook_type": "problem-to-hack",
    "target_sec": 55,
    "pace_profile": "reel-natural",  // selects pacing profile in voice config
    "sources": [{ "title": "...", "url": "...", "note": "..." }]
  },
  "scenes": [
    {
      "id": "s1",
      "speaker": "speaker_a",        // character id from pack inventory, or "none"
      "mode": "dialogue",            // "dialogue" | "narration"
      "beat": "hook",                // hook | framing | stake | build | rule | turn | callback | cliffhanger
      "pause_class": "beat",         // comma | beat | dramatic | scene (only at sentence ends)
      "breath_before": false,
      "text": "Spoken line in the pack's language and register.",
      "caption": "Optional shorter on-screen caption (defaults to text).",
      "delivery": {
        "emotion": "curious",
        "pace": "normal",
        "direction": "bright, mid-action"
      },
      "visual": {
        "background": "<id from pack theme/inventory.json>",
        "layout": "duo",             // duo | <speaker_id> | prop-focus
        "poses": { "speaker_a": "point", "speaker_b": "idle" },
        "prop": "<id from pack theme/inventory.json or null>",
        "burst": "Optional short comic burst",
        "label": "Optional info/step label",
        "camera": "push-in"          // static | push-in | pan-left | pan-right | shake
      },
      "pause_after_ms": 250
    }
  ],
  "needs_asset": [],
  "post": {
    "cta": "Single post-caption follow or community prompt",
    "caption": "...",
    "hashtags": ["#..."]
  }
}
```

*Compatibility note:* readers may also accept pack-configured legacy language-suffixed keys (`text_<lang>`, `caption_<lang>`, `burst_<lang>`, `label_<lang>`, `title_<lang>`), with plain keys (`text`, `caption`, `burst`, `label`, `title`) preferred.

## Inline non-verbal tags

- Closed list inside `text`: `[laughs]`, `[chuckles]`, `[sighs]`, `[gasps]`, `[whispers]`, `[clears throat]`, `[hmm]`.
- Captions, ASR checks, and word counts always strip `\[[^\]]*\]`. `caption` must never contain tags.

## `timing.json` v2 (written by S9)

```jsonc
{
  "version": 2,
  "audio": "dialogue.wav",
  "totalSec": 52.4,
  "wordsVersion": 1,
  "scenes": {
    "s1": {
      "startSec": 0.35,
      "durationSec": 2.85,
      "words": [{ "t": 0.35, "w": "Watch" }, { "t": 0.62, "w": "this" }]
    }
  }
}
```

- `speaker: "none"` scenes receive a `startSec` and silence `durationSec`.
- `words` (additive `wordsVersion: 1`) carries absolute word onset seconds on `dialogue.wav`.

## Within-sentence continuity rule

A sentence may span two consecutive scenes **only** if both hold:
1. The next scene keeps the **exact same shot** (`background`, `layout`, poses, `prop`, `camera`); and
2. The earlier scene has **no designed pause** (`pause_class` unset, no positive `pause_after_ms`).

Sentence-ending punctuation: `.`, `?`, `!`, `…`, `;` (and `।`). Anything else continues the sentence; hard cuts or designed pauses mid-sentence fail `prepare-reel` and `check-continuity`.
