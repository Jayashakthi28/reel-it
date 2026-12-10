# Generic Sound & Mixing Rules (`S10`)

Channel-specific cue palettes belong in `packs/<channel>/sound/`. Core mixing invariants:

## Reference mix levels

| Stem | Default level / rule |
|---|---|
| Dialogue | `0 dB` reference |
| Room tone | `-48 LUFS` target, `0.5 s` crossfade (mandatory when pauses/holds > 0.6 s exist) |
| Ambience | `-30 dB`, `0.4 s` crossfade, `0.5 s` fade-in / `0.8 s` fade-out |
| Music bed | `-22 dB` nominal, ducked `-12 dB` under speech (`0.15 s` attack, `0.4 s` release), `+4 dB` swell on pauses >= `0.8 s`, `-14 dB` end swell |
| SFX | `-16 dB` default (`whoosh` transition `-22 dB`, burst `-14 dB`, label tick `-20 dB`, prop entrance `-18 dB`) |
| Master output | `-14 LUFS` integrated, `-1.0 dBTP` true peak (two-pass loudnorm in final render) |

## Tool invocation

Resolve `<plugin_root>` (`${CLAUDE_PLUGIN_ROOT}` in Claude Code, or the directory above `skills/sound-designer/`):

```bash
uv run --project <plugin_root>/tools/tts python <plugin_root>/tools/tts/mix.py \
  content/<pack>/reels/<reel-id>/voice \
  content/<pack>/reels/<reel-id>/script.json \
  --sound-design packs/<channel>/sound/sound-design.json
```
