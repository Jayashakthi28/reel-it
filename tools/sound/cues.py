"""Cue vocabulary + CLAP prompts + mastering limits for the generic sound library.

What ships by default is the *comic* starter set: eight one-shot SFX a comic
reel needs, plus three procedural ambience beds that need no third-party
recording. A channel pack adds its own cues (farm, kitchen, street, whatever)
by extending this file, `make_candidates.py`'s `amb()` and `sources.yaml` — see
README.md, "Adding or changing a cue".

Keep a cue name identical to the name scripts use: a cue must exist in the
built `manifest.sfx.json` before a script may reference it.
"""

# Ambience beds. Default cues are composites of procedural layers only, so the
# shipped library needs no downloaded ambience material.
AMBIENCE = {
    "kitchen": ["a quiet kitchen with a low fire and a pot simmering on a stove",
                "still indoor kitchen ambience, soft fire, no voices"],
    "room": ["quiet indoor room tone, a soft continuous hum of a small room",
             "still interior ambience with no events"],
    "outdoor": ["gentle wind in trees and leaves rustling in a garden",
                "outdoor daytime air with a light breeze and distant insects"],
    "night": ["quiet night air with crickets chirping, no traffic",
              "still evening countryside ambience with insects"],
}

# SFX: cue -> (CLAP prompts, max seconds).
SFX = {
    "pop": (["a short cartoon pop sound", "a bubble popping"], 0.3),
    "boing": (["a cartoon boing spring sound", "a comical bouncing spring boing"], 1.0),
    "whoosh": (["a fast whoosh swoosh sound effect", "air whooshing past quickly"], 0.9),
    "thud": (["a heavy dull thud impact", "something heavy landing with a thump"], 0.6),
    "tick": (["a short clock tick", "a single wooden click tick"], 0.15),
    "chime": (["a bright bell chime notification", "a gentle chime of bells"], 2.6),
    "sparkle": (["a magical sparkle twinkle sound effect", "a shimmering glittering chime"], 1.6),
    "ding": (["a single bell ding", "a small bell ringing once"], 1.5),
}

AMBIENCE_SEC = 24.0     # loop length
AMBIENCE_XFADE = 2.5    # loop crossfade
AMBIENCE_LUFS = -23.0
SFX_PEAK_DB = -3.0
KEEP = 2                # variants kept per cue
CREATED = "2026-12-11"
