# Lessons (core, generic): voice-director

Generic craft lessons for `S8 voice-director`. Pack-specific lessons live in `packs/<channel>/lessons/voice-director.md`.

- One continuous take per reel, cut only at sentence boundaries (2026-12-09, mid-reel discontinuity bug).
- Dry-run must verify request count before synthesis; unplanned single-line explosion fails the quota plan (2026-12-09, production round).
- Pronunciation fixes belong in `packs/<channel>/language.yaml`, applied before synthesis rather than patched afterwards (2026-12-09, production round).
- Never enable audio speed-up (`atempo`) to hit a target runtime; shorten the script at `S4` instead (2026-12-09, voice review).
- Fill turn gaps with the music/ambience bed rather than leaving digital silence or shrinking natural turn gaps (2026-12-10, retention audio).
