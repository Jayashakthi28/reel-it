#!/usr/bin/env python3
"""Narration mix for the serial-narrated path: arm E's proven recipe, driven by the reel's own timing.

    cd tools/tts
    uv run mix.py ../my-project/public/reels/<reel-id> ../../content/<reel-id>/script.json
    uv run mix.py --reel-dir <reel-dir> --script <script.json> --room-tone auto
    uv run mix.py <reel-dir> <script.json> --room-tone auto --qa renders/voice-work/<reel>/qa.json
    #   --audio-dir DIR       the built sound library      (default: <renderer>/public/audio)
    #   --sound-design PATH   the level/duck config        (default: <renderer>/sound-design.json)
    #   --qa PATH   the qa.json room_tone.auto trusts   (or --work <synth work dir> for <work>/qa.json)
    #   without either, auto measures the speech track's 50 ms-frame floor: a stale qa.json elsewhere
    #   never decides anything.

Input : <reel-dir>/dialogue.wav   the mastered speech track (the file timing.json names in `audio`)
        <reel-dir>/timing.json    v2: scenes {sN: {startSec, durationSec}}, totalSec
        <script>                  beat / pause_class / visual.prop / visual.background, meta.emotion, meta.music
        <renderer>/sound-design.json   THE single source of every level, duck time and loudness target
                                 (default templates/remotion-project/sound-design.json; --sound-design or
                                 REEL_IT_SOUND_DESIGN for a project's own copy)
Output: <reel-dir>/narration-mix.wav
        <reel-dir>/mix.plan.json  cue plan (same `cue_plan.cues[{key,cue,at_sec,level_db,kind}]` shape as
                                 renders/narration-ab/E_best_mixed/voice.plan.json) + measured values
        <reel-dir>/stems/         voice, bed (flat + ducked), ambience, room tone, sfx, premix

The mix is as long as the VIDEO, not the speech: `video_layout` reproduces the renderer's own frame maths
(templates/remotion-project src/lib/resolve.ts + timeline.ts) so the end card sits on bed + ambience
instead of digital silence,
and one extra video frame is appended for the AAC muxer's ~20 ms shortfall. `--total-sec` / `--pad-to` are the
escape hatch when those renderer constants move.

`dialogue.wav` and `timing.json` are never rewritten: the renderer still maps its speech by them.

Levels (all read from sound-design.json at runtime, never hard-coded here):
  library_reference_lufs  -16  every library file is measured (ebur128, in this 48 kHz mono mix domain)
                              and normalised to it BEFORE its level_db. The 2026-12-08 bug was applying
                              volume=<level_db> to the raw, un-normalised file: the pour landed 12.3 dB
                              under its design level. A cue therefore lands at ref + level_db.
  music.bed_db            -22  bed looped with a 0.4 s equal-power crossfade, faded by music.fade_*_sec
  music.duck_db           -12  ffmpeg sidechaincompress keyed by the voice, attack/release from
                               music.duck_attack_sec (0.15 s, kept as E measured it) / duck_release_sec.
                               E measured 10.06 dB at the loudest 2 s and 7.43 dB median over speech
                               frames at this attack. That is 4.6 dB short of the -12 dB setting, and the
                               audio-ducking playbook's 12-18 dB "music under speech" guidance is still
                               met because the -22 dB bed already sits 17.5 dB under the flat voice and
                               a further 7.4 dB down at the duck median. Depth is reported, not forced.
  music.swell_db           +4  over the bed, rising into every designed pause of >= swell_min_pause_sec
                               and decaying as speech resumes (research 2026-12-08, recommendation 6)
  ambience.level_db       -30  per visual.background run, equal-power crossfades on a background change
  sfx.*                        one cue per story beat (never per cut), levels per cue key
  roomtone.target_lufs    -48  only when the speech track does not already carry a bed (`--room-tone auto`,
                               which trusts only an explicit `--qa`/`--work` qa.json, else the frame floor)
  formats.<fmt>           -14  loudness_lufs / true_peak_db for the two-pass loudnorm master

Cue plan comes from the story beats, not the cuts: a whoosh at the designed `pause_class: scene` break
(or at the break into a `cliffhanger`), one cliffhanger cue at the cut, the end-card music sting under
the card (the other `sfx.end_card` entry, unlike the chime), and a prop cue only when `visual.prop`
changes on a `build`/`rule` beat. Ordinary line breaks get nothing.

Remotion is still the canonical mixer for published reels: this file exists so the narration stem can
be mastered and auditioned before a render, and so the same design can be measured without a render.
"""
from __future__ import annotations

import argparse
import json
import math
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parents[2]
TTS = ROOT / "tools" / "tts"
sys.path.insert(0, str(TTS))
import ttslib  # noqa: E402

# The bundled renderer's audio dir and sound design. A project that renders from its own checkout
# passes --audio-dir / --sound-design (or sets REEL_IT_AUDIO_DIR / REEL_IT_SOUND_DESIGN).
RENDER_PUBLIC = ttslib.RENDER_ROOT / "public"
AUDIO = Path(os.environ.get("REEL_IT_AUDIO_DIR") or (RENDER_PUBLIC / "audio"))
CFG_PATH = Path(os.environ.get("REEL_IT_SOUND_DESIGN") or (ttslib.RENDER_ROOT / "sound-design.json"))
DESIGN_OVERRIDE: Path | None = None   # --sound-design: a pack's partial config, merged over CFG_PATH

SR = 48000
LOOP_XFADE_SEC = 0.4          # seam crossfade for every looped library bed (sound layer, arm E)
PROP_BEATS = {"build", "rule"}
ROOM_TONE_DETECT_DB = 12.0    # auto: a bed is "present" if the frame floor is within 12 dB of target

# ---- geometry mirrored from the renderer. THE COMPOSITION IS THE SOURCE OF TRUTH; these are copies.
# The renderer theme sets FPS; resolve.ts sets TRANSITION_FRAMES, END_CARD_FRAMES, FIRST_LEAD_FRAMES;
# timeline.ts sets PAUSE_CLASS_MS and layoutTimeline v2.
# If any of them changes, `video_layout` below is the first thing that breaks: the mix then ends early
# (digital silence under the end card) or late (the composition clips it). See tools/tts/README.md.
FPS = 30
TRANSITION_FRAMES = 10
END_CARD_FRAMES = round(2.8 * FPS)          # 84 frames = 2.8 s
FIRST_LEAD_FRAMES = 4                       # v1 layout only (a v2 track already carries its own lead-in)
PAUSE_CLASS_MS = {"comma": 250, "beat": 600, "dramatic": 1200, "scene": 1800}
DEFAULT_PAUSE_MS = 250
# The AAC muxer drops ~20 ms of the wav's tail (measured 2026-12-09: 117.033 s video -> 117.013 s audio
# stream). One extra video frame makes the encoded stream reach the video length; the composition clips it.
AAC_GUARD_SEC = 1.0 / FPS
# The final fade stops here instead of at bit-zero: a wave fading to exact zero quantises to digital zero
# in its last milliseconds, and no run of true silence may appear anywhere, including the last frame.
TAIL_FLOOR_DB = -40.0


class MixError(RuntimeError):
    pass


# ----------------------------------------------------------------------------- config

def _deep_merge(base, over):
    """Merge `over` onto `base`.

    Nested dicts merge key by key; a list of dicts merges ITEM BY ITEM (so a pack can override one
    `sfx.end_card` entry's `at_sec` without losing its `level_db` from the base); anything else (a scalar,
    a list of plain values) replaces. `over` wins wherever it says something."""
    if isinstance(over, dict) and isinstance(base, dict):
        out = dict(base)
        for k, v in over.items():
            out[k] = _deep_merge(out[k], v) if k in out else v
        return out
    if (isinstance(over, list) and isinstance(base, list)
            and all(isinstance(x, dict) for x in over) and all(isinstance(x, dict) for x in base)):
        out = [_deep_merge(base[i], o) if i < len(base) else o for i, o in enumerate(over)]
        out.extend(base[len(over):])
        return out
    return over


def sound_design(path: Path | None = None) -> dict:
    """The level/duck config this mix must honour.

    The renderer's sound-design.json is the BASE (every level, duck time and master target); a pack's
    `sound/sound-design.json` is an OVERRIDE on top of it (its cue names and per-pack levels), so a pack
    only writes what it changes. A key that neither file sets fails fast in `_num`, naming the key."""
    base: dict = {}
    if Path(CFG_PATH).exists():
        base = json.loads(Path(CFG_PATH).read_text(encoding="utf-8"))
    if path is None:
        return base
    over_path = Path(path)
    if over_path.resolve() == Path(CFG_PATH).resolve():
        return base
    return _deep_merge(base, json.loads(over_path.read_text(encoding="utf-8")))


def _get(cfg: dict, *keys):
    node = cfg
    for k in keys:
        if not isinstance(node, dict):
            return None
        node = node.get(k)
    return node


def _num(cfg: dict, *keys) -> float:
    """A level/time that must come from the config. No silent defaults for design values."""
    v = _get(cfg, *keys)
    if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
        return float(v)
    raise MixError(f"sound-design.json has no numeric `{'.'.join(str(k) for k in keys)}`")


def _first_num(cfg: dict, paths: tuple[tuple[str, ...], ...]) -> tuple[float, str] | None:
    for p in paths:
        v = _get(cfg, *p)
        if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(float(v)):
            return float(v), ".".join(p)
    return None


def format_block(cfg: dict, fmt: str) -> dict:
    return dict(_get(cfg, "formats", fmt) or {})


def loudness_targets(cfg: dict, fmt: str) -> dict:
    """Master targets: formats.<fmt> first, then a top-level key, then music.master_*. Never a constant."""
    i = _first_num(cfg, (("formats", fmt, "loudness_lufs"), ("loudness_lufs",), ("music", "master_lufs")))
    tp = _first_num(cfg, (("formats", fmt, "true_peak_db"), ("true_peak_db",),
                          ("music", "master_true_peak_db")))
    if not i or not tp:
        raise MixError(f"no master target for format '{fmt}': add formats.{fmt}.loudness_lufs and "
                       f"formats.{fmt}.true_peak_db to sound-design.json")
    return {"loudness_lufs": i[0], "true_peak_db": tp[0],
            "loudness_source": i[1], "true_peak_source": tp[1]}


def duck_times(cfg: dict, fmt: str) -> dict:
    """Duck attack/release: the format's row first, else music.* (comic reels keep music.* exactly)."""
    a = _first_num(cfg, (("formats", fmt, "duck_attack_sec"), ("music", "duck_attack_sec")))
    r = _first_num(cfg, (("formats", fmt, "duck_release_sec"), ("music", "duck_release_sec")))
    if not a or not r:
        raise MixError(f"no duck timing for format '{fmt}' (formats.{fmt}.duck_*_sec or music.duck_*_sec)")
    return {"attack_sec": a[0], "release_sec": r[0], "attack_source": a[1], "release_source": r[1]}


# ----------------------------------------------------------------------------- inputs

def reel_hash(s: str) -> int:
    """The sound layer's variant pick (the renderer's `hash` in src/lib/sound.ts): same reel -> same bed variant.
    Python iterates code points, JS UTF-16 code units; identical for the ASCII reel ids we use."""
    h = 0
    for ch in s:
        h = (h * 31 + ord(ch)) & 0xFFFFFFFF
    if h >= 2 ** 31:
        h -= 2 ** 32
    return abs(h)


def cue_file(kind: str, name: str, variant: int = 0) -> Path:
    """`<name>-<variant>.m4a` from <audio dir>/<kind>/, falling back to the sorted file list."""
    d = AUDIO / kind
    p = d / f"{name}-{variant}.m4a"
    if p.exists():
        return p
    files = sorted(d.glob(f"{name}-*.m4a"))
    if not files:
        raise MixError(f"cue '{name}' has no file in {d}/")
    return files[variant % len(files)]


def timing_scenes(timing: dict) -> list[dict]:
    """Scenes in playback order with absolute seconds. v2 carries startSec; v1 is laid sequentially."""
    rows = []
    for sid, row in (timing.get("scenes") or {}).items():
        rows.append({"id": sid, "startSec": (row or {}).get("startSec"),
                     "durationSec": float((row or {}).get("durationSec") or 0.0)})
    if any(r["startSec"] is None for r in rows):
        t = 0.0
        for r in rows:
            r["startSec"] = t
            t += r["durationSec"]
    rows.sort(key=lambda r: r["startSec"])
    return rows


def pause_ms_for(scene: dict) -> int:
    """The pause after a scene, exactly as the renderer's `pauseMsFor`: an explicit
    `pause_after_ms` wins (clamped at -350), then a known `pause_class`, then the v0.3 250 ms default."""
    pm = scene.get("pause_after_ms")
    if isinstance(pm, (int, float)) and not isinstance(pm, bool):
        return max(-350, int(pm))
    pc = scene.get("pause_class")
    return PAUSE_CLASS_MS.get(pc, DEFAULT_PAUSE_MS) if isinstance(pc, str) else DEFAULT_PAUSE_MS


def video_layout(timing: dict, script: dict, fps: int = FPS, total_sec: float | None = None) -> dict:
    """The rendered reel's length in seconds, mirroring the renderer's frame-exact layout.

    Source of truth: the renderer's resolve.ts (`TRANSITION_FRAMES`, `END_CARD_FRAMES = round(2.8 * FPS)`) and
    its timeline.ts (`pauseMsFor`, `layoutTimeline` v2). For a v2 timing.json the renderer computes:

        endCardStart = max( round((totalSec + lastScene.pauseMs/1000) * fps) - TRANSITION_FRAMES,
                            lastSpeechEnd + 2, lastStart + TRANSITION_FRAMES + 2 )
        totalFrames  = endCardStart + END_CARD_FRAMES

    The 10-frame transition is the incoming end-card sequence, which overlaps the last scene, so the video is
    1.8 s (pause) - 0.333 s (transition) + 2.8 s (end card) longer than the speech. Returns seconds; the
    caller decides whether to add the AAC guard. `total_sec` is the `--total-sec` escape hatch: it replaces the
    frame-rounded length with exactly that many seconds (no frame rounding) and leaves `frames` as None.
    """
    scenes = timing_scenes(timing)
    if not scenes:
        raise MixError("timing.json has no scenes: cannot derive the video length")
    by_id = {s.get("id"): s for s in (script.get("scenes") or [])}
    last = scenes[-1]
    last_pause_ms = pause_ms_for(by_id.get(last["id"]) or {})
    if timing.get("version") != 2:
        # v1 (per-scene wavs): scenes back to back, each speech after its incoming transition
        cursor = 0
        for i, r in enumerate(scenes):
            lead = FIRST_LEAD_FRAMES if i == 0 else TRANSITION_FRAMES
            speech = max(1, math.ceil(r["durationSec"] * fps))
            pause = round(max(0.0, pause_ms_for(by_id.get(r["id"]) or {}) / 1000.0) * fps)
            tail = max(pause, TRANSITION_FRAMES + 2)
            cursor += lead + speech + tail - TRANSITION_FRAMES
        return {"fps": fps, "frames": cursor + END_CARD_FRAMES, "video_sec": round((cursor + END_CARD_FRAMES) / fps, 4),
                "end_card_start_sec": round(cursor / fps, 4),
                "speech_sec": round(max(r["startSec"] + r["durationSec"] for r in scenes), 4),
                "last_pause_ms": last_pause_ms, "end_card_frames": END_CARD_FRAMES,
                "transition_frames": TRANSITION_FRAMES, "source": "v1 layout (no timing.totalSec)"}
    speech_starts = [max(0, round(r["startSec"] * fps)) for r in scenes]
    # layoutTimeline v2: scene i's visual starts T frames before its speech, but never within T+2 of the
    # previous scene's start. In this reel no scene is delayed; the loop keeps the length exact if one is.
    starts: list[int] = []
    for i, s in enumerate(scenes):
        if i == 0:
            starts.append(0)
            continue
        a = speech_starts[i] - TRANSITION_FRAMES
        starts.append(max(a, starts[i - 1] + TRANSITION_FRAMES + 2))
    last_speech_end = speech_starts[-1] + max(1, math.ceil(last["durationSec"] * fps))
    track_sec = float(timing.get("totalSec") or 0.0) or max(r["startSec"] + r["durationSec"] for r in scenes)
    unclipped = round((track_sec + last_pause_ms / 1000.0) * fps) - TRANSITION_FRAMES
    end_card_start_frames = max(unclipped, last_speech_end + 2, starts[-1] + TRANSITION_FRAMES + 2)
    if total_sec is not None:
        video_sec = max(0.0, float(total_sec))
        return {"fps": fps, "frames": None, "video_sec": round(video_sec, 4),
                "end_card_start_sec": round(max(video_sec + last_pause_ms / 1000.0 - TRANSITION_FRAMES / fps,
                                                last_speech_end / fps, (starts[-1] + TRANSITION_FRAMES + 2) / fps), 4),
                "speech_sec": round(track_sec, 4), "last_pause_ms": last_pause_ms,
                "end_card_frames": END_CARD_FRAMES, "transition_frames": TRANSITION_FRAMES,
                "source": "--total-sec override"}
    total_frames = end_card_start_frames + END_CARD_FRAMES
    return {"fps": fps, "frames": total_frames, "video_sec": round(total_frames / fps, 4),
            "end_card_start_sec": round(end_card_start_frames / fps, 4),
            "speech_sec": round(track_sec, 4), "last_pause_ms": last_pause_ms,
            "end_card_frames": END_CARD_FRAMES, "transition_frames": TRANSITION_FRAMES,
            "source": "timing.totalSec + pauseMsFor(last scene) - 10 frames + 84 frames"}


def music_cue_name(cfg: dict, script: dict) -> str | None:
    """meta.music, else music.by_emotion[meta.emotion], else music.default ("none" = no bed)."""
    meta = script.get("meta") or {}
    by_emotion = (cfg.get("music") or {}).get("by_emotion") or {}
    cue = meta.get("music") or by_emotion.get(meta.get("emotion") or "") or (cfg.get("music") or {}).get("default")
    if not cue or cue == "none":
        return None
    return str(cue)


def _rel(p: Path | str) -> str:
    """Path relative to the repo when it is inside it (plans must not carry absolute home paths)."""
    p = Path(p)
    return str(p.relative_to(ROOT)) if p.is_relative_to(ROOT) else str(p)


def load_inputs(reel_dir: Path, script_path: Path | None = None) -> dict:
    """Reel dir + script -> the pieces the planner and the mixer need. Raises MixError if incomplete."""
    reel_dir = Path(reel_dir).resolve()
    wav = reel_dir / "dialogue.wav"
    timing_path = reel_dir / "timing.json"
    if not wav.exists():
        raise MixError(f"{wav} missing: the voice stage must run first (timing.json names its `audio`)")
    if not timing_path.exists():
        raise MixError(f"{timing_path} missing: the mix is placed by timing.json, not by guessing cuts")
    script_path = Path(script_path).resolve() if script_path else (reel_dir / "script.json")
    if not script_path.exists():
        raise MixError(f"{script_path} missing: pass --script <content path>/script.json")
    script = json.loads(script_path.read_text(encoding="utf-8"))
    timing = json.loads(timing_path.read_text(encoding="utf-8"))
    scenes = timing_scenes(timing)
    if not scenes:
        raise MixError(f"{timing_path} has no scenes")
    cfg = sound_design(DESIGN_OVERRIDE)
    fmt = str((script.get("meta") or {}).get("format") or "comic")
    audio_name = timing.get("audio") or "dialogue.wav"
    if Path(audio_name).name != wav.name:
        raise MixError(f"{timing_path} maps '{audio_name}', but the mix reads {wav.name}")
    return {"reel_dir": reel_dir, "script_path": script_path, "script": script, "timing": timing,
            "scenes": scenes, "cfg": cfg, "format": fmt, "wav": wav,
            "timing_total_sec": (float(timing["totalSec"]) if timing.get("totalSec") else None)}


# ----------------------------------------------------------------------------- cue plan

def _cue_seconds(path: Path, sr: int) -> float:
    return len(ttslib.decode_audio(path, sr)) / sr


def _end_card_entry(cfg: dict, fmt: str) -> tuple[str, float, str]:
    """The cliffhanger cue: formats.<fmt>.cliffhanger_cue names an sfx.end_card entry; else entry 0."""
    entries = (cfg.get("sfx") or {}).get("end_card") or []
    if not entries:
        raise MixError("sound-design.json has no sfx.end_card entries to pick a cliffhanger cue from")
    want = format_block(cfg, fmt).get("cliffhanger_cue")
    for i, e in enumerate(entries):
        if want and e.get("cue") == want:
            return str(e["cue"]), float(e["level_db"]), f"sfx.end_card[{i}].level_db"
    return str(entries[0]["cue"]), float(entries[0]["level_db"]), "sfx.end_card[0].level_db"


def plan_cues(script: dict, scenes: list[dict], cfg: dict, fmt: str, duration: float,
              sr: int = SR, end_card_start: float | None = None,
              clip_sec: float | None = None) -> dict:
    """Cues from the story beats, not the cuts. Returns {cues, skipped, boundaries_sec}.

    - one whoosh at the designed `pause_class: scene` break (or into a `cliffhanger` beat), placed so the
      cue straddles the cut (E: 0.35 s before a 0.62 s whoosh = half of it);
    - one cliffhanger cue whose tail ends on the cut, at the named sfx.end_card level;
    - the end-card music sting under the card, at `end_card_start` + its configured `at_sec`;
    - a prop cue only when `visual.prop` changes on a `build`/`rule` beat;
    - nothing on an ordinary line break.

    `duration` is the SPEECH length (the chime is placed against it, unchanged). `clip_sec` is the
    MIX/VIDEO length: cues are clamped to it, not to the speech, or an end-card cue at 114 s would
    be pulled back to the last spoken word at 112.77 s. `end_card_start` comes from the
    renderer-mirroring `video_layout`, so the sting lands where Remotion's sound layer places every
    `sfx.end_card` entry.
    """
    by_id = {s.get("id"): s for s in (script.get("scenes") or [])}
    fmtb = format_block(cfg, fmt)
    # Cue placement is bounded by the delivered mix (video + AAC guard), not by the speech track:
    # the end card starts ~1.5 s after the last spoken word.
    clip_limit = duration if clip_sec is None else clip_sec
    cues: list[dict] = []
    skipped: list[dict] = []
    boundaries: dict[str, float] = {}
    if not fmtb.get("sfx_on_beats", True):
        return {"cues": cues, "skipped": [{"why": f"formats.{fmt}.sfx_on_beats is off"}],
                "boundaries_sec": boundaries}

    def add(key: str, name: str, at: float, level_db: float, scene: str | None, why: str,
            kind: str = "sfx") -> None:
        at = max(0.0, min(float(at), max(0.0, clip_limit - 0.05)))
        path = cue_file(kind, name, 0)
        cues.append({"key": key, "cue": path.stem, "at_sec": round(at, 3), "level_db": round(level_db, 2),
                     "kind": kind, "scene": scene, "why": why, "file": _rel(path)})

    # boundaries: the break after each scene = the next scene's start
    for cur, nxt in zip(scenes, scenes[1:]):
        boundaries[cur["id"]] = round(nxt["startSec"], 3)

    # ---- whoosh: the designed scene-class break, else the break into a cliffhanger
    scene_breaks, cliff_breaks = [], []
    for i, (cur, nxt) in enumerate(zip(scenes, scenes[1:])):
        if (by_id.get(cur["id"]) or {}).get("pause_class") == "scene":
            scene_breaks.append((i, cur, nxt, "pause_class: scene"))
        elif (by_id.get(nxt["id"]) or {}).get("beat") == "cliffhanger":
            cliff_breaks.append((i, cur, nxt, "beat: cliffhanger"))
    picked = (scene_breaks or cliff_breaks)[:1]
    for _i, cur, nxt, why in picked:
        dur = _cue_seconds(cue_file("sfx", "whoosh", 0), sr)
        add("sfx.transition", "whoosh", nxt["startSec"] - dur / 2.0,
            _num(cfg, "sfx", "transition", "level_db"), nxt["id"], f"{why} after {cur['id']}", kind="sfx")
    for _i, cur, nxt, why in (scene_breaks + cliff_breaks)[1:]:
        skipped.append({"cue": "whoosh", "why": f"only one whoosh per part ({why} after {cur['id']} ignored)"})

    # ---- cliffhanger: one cue, its tail on the cut (E: chime ended 0.07 s before the part end)
    name, level_db, level_key = _end_card_entry(cfg, fmt)
    cliff = [r for r in scenes if (by_id.get(r["id"]) or {}).get("beat") == "cliffhanger"]
    if cliff:
        r = cliff[-1]
        dur = _cue_seconds(cue_file("sfx", name, 0), sr)
        end = min(duration, r["startSec"] + r["durationSec"])
        add("sfx.end_card", name, end - dur, level_db, r["id"],
            f"beat: cliffhanger ({level_key})", kind="sfx")
    else:
        skipped.append({"cue": name, "why": "no scene carries beat: cliffhanger"})

    # ---- end-card sting: the OTHER sfx.end_card entry (a music cue, unlike the chime). Remotion
    # places every end_card entry at endCardStart + at_sec; narration-mix.wav skips that layer, so
    # this is the one cue the mix must plan itself. The chime above is deliberately untouched.
    if end_card_start is not None:
        for i, e in enumerate((cfg.get("sfx") or {}).get("end_card") or []):
            cue_name = str(e.get("cue") or "")
            if cue_name != "sting-end":
                continue
            add("music.end_card_sting", cue_name,
                float(end_card_start) + float(e.get("at_sec") or 0.0),
                float(e["level_db"]), None,
                f"sfx.end_card[{i}].level_db at end_card_start + sfx.end_card[{i}].at_sec",
                kind="music")
            break

    # ---- prop entrance: only when the prop changes on a build/rule beat
    prop_cfg = cfg["sfx"]["prop_entrance"]
    by_prop = prop_cfg.get("by_prop") or {}
    prev_prop = None
    for r in scenes:
        sc = by_id.get(r["id"]) or {}
        prop = (sc.get("visual") or {}).get("prop")
        beat = sc.get("beat")
        if prop and prop != prev_prop and beat in PROP_BEATS:
            pname = str(by_prop.get(prop) or prop_cfg.get("default") or "pop")
            add("sfx.prop_entrance", pname, r["startSec"], _num(cfg, "sfx", "prop_entrance", "level_db"),
                r["id"], f"prop {prop} enters on beat {beat}", kind="sfx")
        elif prop and prop != prev_prop:
            skipped.append({"cue": "prop_entrance", "scene": r["id"],
                            "why": f"prop {prop} changed on beat {beat!r}; cues are build/rule only"})
        prev_prop = prop

    cues.sort(key=lambda c: (c["at_sec"], c["key"]))
    return {"cues": cues, "skipped": skipped, "boundaries_sec": boundaries}


# ----------------------------------------------------------------------------- bus builders

def _db(x: float) -> float:
    return 10 ** (x / 20.0)


def _apply_fades(a: np.ndarray, sr: int, fade_in: float, fade_out: float,
                 floor_db: float = 0.0) -> np.ndarray:
    """Equal-power (quarter-wave) fades, as the sound layer's clipVolume uses.

    `floor_db` keeps the fade-out from reaching exact zero: a cosine that ends at 0 quantises to digital zero
    in its last milliseconds, and the mix must contain no run of true silence (mix.py TAIL_FLOOR_DB)."""
    a = a.copy()
    ni, no = min(len(a), int(fade_in * sr)), min(len(a), int(fade_out * sr))
    if ni:
        a[:ni] *= np.sin(np.linspace(0, np.pi / 2, ni, dtype=np.float32))
    if no:
        curve = np.cos(np.linspace(0, np.pi / 2, no, dtype=np.float32))
        if floor_db:
            floor = _db(floor_db)
            curve = floor + (1.0 - floor) * curve
        a[-no:] *= curve
    return a


def _normalise_cue(audio: np.ndarray, sr: int, ref_lufs: float) -> tuple[float, float]:
    """Measure a library cue in the mix domain and return (lufs, gain to the reference)."""
    measured = ttslib.lufs(audio, sr)
    if not math.isfinite(measured):
        raise MixError("a library cue measures -inf LUFS; it cannot be normalised to the library reference")
    return measured, ref_lufs - measured


def swell_envelope(scenes: list[dict], n: int, sr: int, cfg: dict,
                   end_card_start: float | None = None) -> tuple[np.ndarray, dict]:
    """+swell_db over the bed through every designed pause >= swell_min_pause_sec, rising into the pause
    and decaying as speech resumes. The ramp is music.duck_release_sec, the same time the duck uses, so
    the bed breathes with the duck instead of pumping against it.

    `end_card_start` also applies the end-card swell from sound-design.json: music.end_swell_db is an ABSOLUTE
    gain on the library-referenced bed (the renderer's `swell.gainDb`), so its delta over the bed is
    end_swell_db - bed_db (+8 dB at the default -14 / -22). It rises over music.end_swell_sec and holds."""
    music = cfg.get("music") or {}
    swell_db = float(music.get("swell_db") or 0.0)
    min_pause = float(music.get("swell_min_pause_sec") or 0.0)
    report = {"db": swell_db, "min_pause_sec": min_pause, "pauses": [],
              "end_swell_db": None, "end_swell_sec": None, "end_swell_delta_db": None,
              "end_card_start_sec": None if end_card_start is None else round(end_card_start, 3)}
    if swell_db == 0 and min_pause <= 0:
        db_curve = np.zeros(n, dtype=np.float32)
    else:
        db_curve = np.zeros(n, dtype=np.float32)
    ramp = float((cfg.get("music") or {}).get("duck_release_sec") or 0.4)
    for cur, nxt in zip(scenes, scenes[1:]):
        g0 = cur["startSec"] + cur["durationSec"]
        g1 = nxt["startSec"]
        pause = g1 - g0
        if pause < min_pause:
            continue
        r = max(1, int(min(ramp, pause / 2.0) * sr))
        i0, i1 = int(round(g0 * sr)), int(round(g1 * sr))
        curve = np.zeros(n, dtype=np.float32)
        a, b, c, d = max(0, i0 - r), min(n, i0), min(n, max(i0, i1 - r)), min(n, i1)
        if b > a:
            curve[a:b] = np.linspace(0.0, swell_db, b - a)
        if c > b:
            curve[b:c] = swell_db
        if d > c:
            curve[c:d] = np.linspace(swell_db, 0.0, d - c)
        db_curve = np.maximum(db_curve, curve)
        report["pauses"].append({"after": cur["id"], "start_sec": round(g0, 3), "end_sec": round(g1, 3),
                                 "pause_sec": round(pause, 3), "gain_db": swell_db})
    end_db = music.get("end_swell_db")
    end_sec = music.get("end_swell_sec")
    bed_db = music.get("bed_db")
    if (end_card_start is not None and isinstance(end_db, (int, float)) and not isinstance(end_db, bool)
            and isinstance(end_sec, (int, float)) and float(end_sec) > 0
            and isinstance(bed_db, (int, float)) and not isinstance(bed_db, bool)):
        delta = float(end_db) - float(bed_db)
        i0 = max(0, int(round(end_card_start * sr)))
        i1 = min(n, i0 + max(1, int(round(float(end_sec) * sr))))
        if i1 > i0:
            # the renderer eases with 0.5 - 0.5*cos(pi*p); mirror that ramp, then hold to the end
            p = np.linspace(0.0, 1.0, i1 - i0, dtype=np.float32)
            db_curve[i0:i1] = np.maximum(db_curve[i0:i1], delta * (0.5 - 0.5 * np.cos(np.pi * p)))
            if i1 < n:
                db_curve[i1:] = np.maximum(db_curve[i1:], delta)
        report.update({"end_swell_db": float(end_db), "end_swell_sec": float(end_sec),
                       "end_swell_delta_db": round(delta, 2)})
    return (10 ** (db_curve / 20.0)).astype(np.float32), report


def build_bed(cfg: dict, script: dict, reel_dir: Path, duration: float, n: int, sr: int,
              scenes: list[dict], end_card_start: float | None = None) -> dict | None:
    """The music bed: one cue, looped, normalised to the reference, then bed_db, with fades and swell."""
    ref = _num(cfg, "library_reference_lufs")
    bed_db = _num(cfg, "music", "bed_db")
    cue = music_cue_name(cfg, script)
    if cue is None:
        return None
    path = cue_file("music", cue, reel_hash(reel_dir.name))
    raw = ttslib.decode_audio(path, sr)
    looped = ttslib.loop_to_length(raw, sr, duration, xfade=LOOP_XFADE_SEC)[:n]
    measured, norm_gain = _normalise_cue(looped, sr, ref)
    gain_db = norm_gain + bed_db
    bed = looped * _db(gain_db)
    env, swell = swell_envelope(scenes, n, sr, cfg, end_card_start)
    bed = bed * env
    bed = _apply_fades(bed, sr, float((cfg.get("music") or {}).get("fade_in_sec") or 0.0),
                       float((cfg.get("music") or {}).get("fade_out_sec") or 0.0), floor_db=TAIL_FLOOR_DB)
    return {"cue": cue, "file": path, "variant_seed": reel_hash(reel_dir.name),
            "audio": bed.astype(np.float32),
            "measured_lufs": measured, "ref_lufs": ref, "bed_db": bed_db, "gain_db": gain_db,
            "landed_lufs": ref + bed_db, "loop_xfade_sec": LOOP_XFADE_SEC,
            "fade_in_sec": float((cfg.get("music") or {}).get("fade_in_sec") or 0.0),
            "fade_out_sec": float((cfg.get("music") or {}).get("fade_out_sec") or 0.0),
            "swell": swell}


def build_ambience(cfg: dict, script: dict, scenes: list[dict], duration: float, n: int, sr: int) -> dict:
    """One clip per run of scenes with the same visual.background, equal-power crossfades on the change."""
    ref = _num(cfg, "library_reference_lufs")
    level_db = _num(cfg, "ambience", "level_db")
    cross = float(_get(cfg, "ambience", "crossfade_sec") or LOOP_XFADE_SEC)
    fade_in = float(_get(cfg, "ambience", "fade_in_sec") or 0.0)
    fade_out = float(_get(cfg, "ambience", "fade_out_sec") or 0.0)
    by_bg = (cfg.get("ambience") or {}).get("by_background") or {}
    by_id = {s.get("id"): s for s in (script.get("scenes") or [])}

    runs: list[dict] = []
    for r in scenes:
        sc = by_id.get(r["id"]) or {}
        bg = (sc.get("visual") or {}).get("background")
        cue = by_bg.get(bg) if bg else None
        start = 0.0 if not runs else r["startSec"]
        if runs and runs[-1]["cue"] == cue:
            continue
        if runs:
            runs[-1]["end"] = start
        runs.append({"cue": cue, "background": bg, "from": r["id"], "start": start, "variant": len(runs)})
    if runs:
        runs[-1]["end"] = duration

    out = np.zeros(n, dtype=np.float32)
    xf = max(1, int(round(cross * sr)))
    cache: dict[str, np.ndarray] = {}
    measured: dict[str, float] = {}
    for k, run in enumerate(runs):
        if not run["cue"]:
            continue
        path = cue_file("ambience", str(run["cue"]), run["variant"])
        if str(path) not in cache:
            cache[str(path)] = ttslib.decode_audio(path, sr)
        s, e = int(round(run["start"] * sr)), int(round(run["end"] * sr))
        lo, hi = (s - xf // 2 if k > 0 else 0), (e + xf // 2 if k < len(runs) - 1 else n)
        lo, hi = max(0, lo), min(n, hi)
        if hi <= lo:
            continue
        # Measure the segment as it will play (looped, in the mix domain), never the raw file: a
        # library loop with faded edges measures quieter than its steady state.
        seg = ttslib.loop_to_length(cache[str(path)], sr, (hi - lo) / sr, xfade=LOOP_XFADE_SEC)[: hi - lo]
        lufs = ttslib.lufs(seg, sr)
        if not math.isfinite(lufs):
            raise MixError(f"ambience cue {path.name} measures -inf LUFS")
        seg = seg * _db((ref - lufs) + level_db)
        measured.setdefault(path.name, round(lufs, 2))
        if k == 0 and fade_in > 0:
            seg = _apply_fades(seg, sr, fade_in, 0.0)
        elif k > 0 and len(seg) > xf:
            seg[:xf] *= np.sin(np.linspace(0, np.pi / 2, xf, dtype=np.float32))
        if k == len(runs) - 1 and fade_out > 0:
            no = min(len(seg), int(fade_out * sr))
            curve = np.cos(np.linspace(0, np.pi / 2, no, dtype=np.float32))
            floor = _db(TAIL_FLOOR_DB)
            seg[-no:] *= floor + (1.0 - floor) * curve
        elif k < len(runs) - 1 and len(seg) > xf:
            seg[-xf:] *= np.cos(np.linspace(0, np.pi / 2, xf, dtype=np.float32))
        out[lo:hi] += seg
    report_runs = [{"cue": r["cue"], "background": r["background"], "from": r["from"],
                    "start_sec": round(r["start"], 3), "end_sec": round(r["end"], 3)} for r in runs]
    lufs_now = ttslib.lufs(out, sr)
    return {"audio": out, "level_db": level_db, "ref_lufs": ref, "landed_lufs": ref + level_db,
            "measured_lufs": round(lufs_now, 2), "crossfade_sec": cross,
            "fade_in_sec": fade_in, "fade_out_sec": fade_out, "runs": report_runs,
            "cue_measured_lufs": measured}


def build_sfx(cfg: dict, cues: list[dict], n: int, sr: int) -> tuple[np.ndarray, list[dict]]:
    """Each cue: measured, normalised to the library reference, its config level applied, then placed."""
    ref = _num(cfg, "library_reference_lufs")
    bus = np.zeros(n, dtype=np.float32)
    meta: list[dict] = []
    for c in cues:
        path = ROOT / c["file"]
        audio = ttslib.decode_audio(path, sr)
        measured, norm_gain = _normalise_cue(audio, sr, ref)
        gain = norm_gain + float(c["level_db"])
        at = int(round(float(c["at_sec"]) * sr))
        seg = audio * _db(gain)
        take = max(0, n - at)
        if take > 0:
            bus[at: at + min(len(seg), take)] += seg[:take]
        meta.append({**{k: c[k] for k in ("key", "cue", "at_sec", "level_db", "kind", "scene", "why", "file")},
                     "measured_lufs": round(measured, 2), "ref_lufs": ref,
                     "gain_db": round(gain, 2), "lands_lufs": round(ref + float(c["level_db"]), 2),
                     "duration_sec": round(len(audio) / sr, 3)})
    return bus, meta


def room_tone(cfg: dict, fmt: str, voice: np.ndarray, sr: int, mode: str,
              qa_path: Path | None = None, duration: float | None = None) -> dict:
    """The room-tone bed from `roomtone.target_lufs`, faded by roomtone.fade_*_sec but never faster than
    roomtone.crossfade_sec. In `auto`, a track that already carries one never gets a second: the check
    is recorded instead (no 50 ms frame may be digital zero).

    `qa_path` is the ONLY qa.json `auto` trusts (`--qa PATH`, or `<--work>/qa.json`). Without it the decision
    is measured on the track's 50 ms-frame floor, so a stale qa.json from another run can never flip it."""
    rt = dict(_get(cfg, "roomtone") or {})
    enabled_for = [str(x) for x in (rt.get("enabled_for") or [])]
    applies = (not enabled_for) or fmt in enabled_for
    hop = int(0.05 * sr)
    nfr = max(1, len(voice) // hop)
    frames = voice[: nfr * hop].reshape(nfr, hop)
    floor_db = float(np.percentile(20 * np.log10(np.sqrt((frames ** 2).mean(axis=1)) + 1e-12), 5))
    zeros = ttslib.count_zero_frames(voice, sr)
    target = _first_num(cfg, (("roomtone", "target_lufs"),))
    if target is None and applies and mode != "off":
        raise MixError("sound-design.json has no numeric `roomtone.target_lufs`")
    target_db = target[0] if target else None
    report = {"mode": mode, "format": fmt, "applies": applies, "added": False, "why": None,
              "target_lufs": target_db, "crossfade_sec": rt.get("crossfade_sec"),
              "qa": None, "dialogue": {"frames_50ms": nfr, "digital_zero_frames": zeros,
                                       "floor_dbfs": round(floor_db, 2)}}
    if qa_path is not None and not Path(qa_path).exists():
        raise MixError(f"--qa {qa_path} does not exist")
    qa_has = None
    if qa_path is not None:
        qa = json.loads(Path(qa_path).read_text(encoding="utf-8"))
        report["qa"] = _rel(qa_path)
        block = qa.get("room_tone") or {}
        if "enabled" in block:
            qa_has = bool(block["enabled"])
        report["qa_enabled"] = qa_has

    if not applies:
        report["why"] = f"formats: room tone is not enabled_for '{fmt}'"
    elif mode == "off":
        report["why"] = "--room-tone off"
    elif mode == "on":
        report["added"] = True
        report["why"] = "--room-tone on"
    elif qa_has is True:
        report["why"] = f"qa.json says room_tone.enabled ({report['qa']}); not adding a second bed"
    elif qa_has is False:
        report["added"] = True
        report["why"] = "qa.json says room_tone.enabled false"
    else:
        assert target_db is not None
        report["added"] = zeros > 0 or floor_db < target_db - ROOM_TONE_DETECT_DB
        limit = target_db - ROOM_TONE_DETECT_DB
        if zeros > 0:
            report["why"] = "no qa given (--qa); the track has all-zero 50 ms frames"
        elif report["added"]:
            report["why"] = f"no qa given (--qa); floor {floor_db:.1f} dBFS is below {limit:.0f} dBFS"
        else:
            report["why"] = (f"no qa given (--qa); the track already carries a bed "
                             f"(floor {floor_db:.1f} dBFS, no all-zero frame)")
    if qa_has is True and zeros > 0:
        report["why"] += f"; WARNING {zeros} all-zero 50 ms frame(s) despite the QA flag"
    if report["added"]:
        cross = float(rt.get("crossfade_sec") or 0.0)
        bed_cfg = dict(rt)
        # crossfade_sec is the shortest safe transition for this layer: no edge fade may be shorter
        bed_cfg["fade_in_sec"] = max(float(rt.get("fade_in_sec") or 0.0), cross)
        bed_cfg["fade_out_sec"] = max(float(rt.get("fade_out_sec") or 0.0), cross)
        tone, bed_report = ttslib.room_tone_bed(duration or len(voice) / sr, sr, bed_cfg)
        report.update(bed_report)
        report["audio"] = tone[: int(round((duration or len(voice) / sr) * sr))]
    return report


# ----------------------------------------------------------------------------- mix + master

def _rms_db(a: np.ndarray) -> float:
    return float(20 * np.log10(np.sqrt(np.mean(a.astype(np.float64) ** 2)) + 1e-12))


def _tail_report(wav: Path, sr: int) -> dict:
    """The end card's floor, measured on the mastered mix: no run of true silence may sit under it."""
    a = ttslib.read_mono(wav)[0]
    if a.ndim > 1:
        a = a.mean(axis=1)

    def stats(x: np.ndarray) -> dict:
        if not x.size:
            return {"peak_dbfs": None, "rms_dbfs": None}
        return {"peak_dbfs": round(float(20 * np.log10(float(np.max(np.abs(x))) + 1e-12)), 2),
                "rms_dbfs": round(_rms_db(x), 2)}

    last_1s = a[-min(len(a), sr):]
    last_0_1s = a[-min(len(a), max(1, int(0.1 * sr))):]
    tail_3s = a[-min(len(a), int(3 * sr)):]
    return {"seconds": round(len(a) / sr, 4), "samples": int(len(a)),
            "digital_zero_frames": ttslib.count_zero_frames(a, sr),
            "digital_zero_frames_last_3s": ttslib.count_zero_frames(tail_3s, sr),
            "last_sample": round(float(a[-1]), 6) if a.size else None,
            "last_1s": stats(last_1s), "last_0_1s": stats(last_0_1s)}


def measure_duck(voice: np.ndarray, flat: np.ndarray, ducked: np.ndarray, sr: int) -> dict:
    """Depth of the sidechain duck: peak over the loudest 2 s of speech and median over speech frames."""
    hop = int(0.05 * sr)
    n = min(len(voice), len(flat), len(ducked)) // hop
    if n == 0:
        return {"peak_2s_db": 0.0, "median_speech_db": None, "speech_frames": 0}
    v = voice[: n * hop].reshape(n, hop).astype(np.float64)
    f = flat[: n * hop].reshape(n, hop).astype(np.float64)
    d = ducked[: n * hop].reshape(n, hop).astype(np.float64)
    rms = lambda x: np.sqrt((x ** 2).mean(axis=1))  # noqa: E731
    rv, rf, rd = rms(v), rms(f), rms(d)
    w = max(1, int(2.0 / 0.05))
    smooth = np.convolve(rv, np.ones(w) / w, mode="valid")
    start = int(smooth.argmax()) if smooth.size else 0
    peak = _rms_db(rf[start:start + w]) - _rms_db(rd[start:start + w])
    speech = 20 * np.log10(rv + 1e-12) > -45
    diffs = 20 * np.log10(rf[speech] + 1e-12) - 20 * np.log10(rd[speech] + 1e-12)
    return {"peak_2s_db": round(float(peak), 2),
            "median_speech_db": round(float(np.median(diffs)), 2) if diffs.size else None,
            "peak_2s_at_sec": round(start * 0.05, 2), "speech_frames": int(speech.sum()),
            "frames": n}


def _ducked_bed(voice_path: Path, bed_path: Path, out_path: Path, attack_ms: int, release_ms: int,
                n_samples: int, sr: int = SR, threshold: float = 0.045, ratio: float = 8.0,
                pad_len: int | None = None) -> None:
    """One sidechain compressor pass, in its own ffmpeg run.

    sidechaincompress stops at the END OF THE SHORTER INPUT as well as dropping a partial buffer, so both
    the voice (the sidechain key) and the bed are padded before the compressor and the output is trimmed to
    the delivered length. `pad_len` must cover the silent tail after the last speech sample (the end card),
    otherwise the ducked stem ends with the voice and takes the bed's end-card tail with it."""
    pad = int(0.5 * sr) if pad_len is None else max(int(0.5 * sr), int(pad_len))
    graph = ("[0:a]aformat=sample_fmts=fltp:channel_layouts=mono,"
             f"apad=pad_len={pad}[sc];"
             "[1:a]aformat=sample_fmts=fltp:channel_layouts=mono,"
             f"apad=pad_len={pad}[duckin];"
             f"[duckin][sc]sidechaincompress=threshold={threshold}:ratio={ratio}:"
             f"attack={attack_ms}:release={release_ms}:makeup=1,"
             f"atrim=end_sample={n_samples}[duck]")
    p = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-y", "-i", str(voice_path), "-i", str(bed_path),
                        "-filter_complex", graph, "-map", "[duck]", "-c:a", "pcm_f32le", str(out_path)],
                       capture_output=True, text=True)
    if p.returncode != 0:
        raise MixError("ffmpeg sidechain failed: " + p.stderr[-1200:])


def render(cfg: dict, inputs: dict, voice: np.ndarray, beds: dict, out_wav: Path) -> dict:
    """ffmpeg: voice | bed(sidechain-ducked) | ambience | room tone | sfx -> premix -> two-pass loudnorm.

    Every non-voice bus is as long as the video (plus the AAC guard); the voice is only as long as the
    speech, so the premix runs to the longest input and the end card keeps its bed / ambience."""
    sr = SR
    stems = out_wav.parent / "stems"
    stems.mkdir(parents=True, exist_ok=True)
    voice_path = stems / "voice_48k_mono.wav"
    sf.write(str(voice_path), voice, sr, subtype="FLOAT")
    bed, amb = beds["bed"], beds["ambience"]["audio"]
    tone, sfx = beds["room_tone"].get("audio"), beds["sfx"]
    n = len(amb)
    if beds["sfx"].shape[0] != n:
        raise MixError(f"buses disagree on length: ambience {n}, sfx {beds['sfx'].shape[0]}")

    duck = duck_times(cfg, inputs["format"])
    attack_ms = int(round(duck["attack_sec"] * 1000))
    release_ms = int(round(duck["release_sec"] * 1000))
    threshold, ratio = 0.045, 8.0   # sidechain setters, not levels: the -12 dB depth is music.duck_db

    inputs_paths, labels = [voice_path], ["[voice]"]
    if bed is not None:
        bed_path = stems / "music_bed.wav"
        sf.write(str(bed_path), bed["audio"], sr, subtype="FLOAT")
        _ducked_bed(voice_path, bed_path, stems / "music_ducked.wav",
                    attack_ms, release_ms, n, sr, threshold, ratio, pad_len=n - len(voice) + int(0.5 * sr))
        inputs_paths.append(stems / "music_ducked.wav")
        labels.append("[duck]")
    p = stems / "ambience.wav"
    sf.write(str(p), amb, sr, subtype="FLOAT")
    inputs_paths.append(p)
    labels.append("[amb]")
    if tone is not None:
        p = stems / "roomtone.wav"
        sf.write(str(p), tone, sr, subtype="FLOAT")
        inputs_paths.append(p)
        labels.append("[rt]")
    p = stems / "sfx.wav"
    sf.write(str(p), sfx, sr, subtype="FLOAT")
    inputs_paths.append(p)
    labels.append("[sfx]")
    premix_path = stems / "premix.wav"

    fmt_mono = "aformat=sample_fmts=fltp:channel_layouts=mono"
    parts = [f"[{i}:a]{fmt_mono}{lab}" for i, lab in enumerate(labels)]
    parts.append(f"{''.join(labels)}amix=inputs={len(labels)}:normalize=0:duration=longest,"
                 "alimiter=limit=0.98:level=false[premix]")

    cmd = ["ffmpeg", "-hide_banner", "-nostdin", "-y"]
    for p in inputs_paths:
        cmd += ["-i", str(p)]
    cmd += ["-filter_complex", ";".join(parts), "-map", "[premix]", "-c:a", "pcm_f32le", str(premix_path)]
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise MixError("ffmpeg mix failed: " + p.stderr[-1500:])

    if bed is not None:
        ducked = ttslib.read_mono(stems / "music_ducked.wav")[0]
        if len(ducked) != n:
            raise MixError(f"sidechain stem is {len(ducked)} samples, the mix is {n}")
        m = measure_duck(voice, bed["audio"], ducked, sr)
    else:
        m = {"peak_2s_db": None, "median_speech_db": None, "speech_frames": 0, "frames": 0}
    premix = ttslib.read_mono(premix_path)[0]
    peaks = {"premix_peak_dbfs": round(20 * np.log10(float(np.max(np.abs(premix))) + 1e-12), 2)}
    targets = loudness_targets(cfg, inputs["format"])
    master = ttslib.normalise_track(premix_path, out_wav, {
        "loudness_lufs": targets["loudness_lufs"], "true_peak_db": targets["true_peak_db"],
        "sample_rate": sr, "lra": 11})
    return {"duck": {**m, "bed": bed is not None, "target_db": _num(cfg, "music", "duck_db"),
                     "threshold": threshold, "ratio": ratio, "attack_ms": attack_ms,
                     "release_ms": release_ms, "attack_source": duck["attack_source"],
                     "release_source": duck["release_source"]},
            "premix": {**ttslib.ebur128(premix_path), **peaks},
            "master": ttslib.ebur128(out_wav), "targets": targets, "normalise": master,
            "outputs": {"mix": _rel(out_wav), "premix": _rel(premix_path), "stems": _rel(stems)}}


# ----------------------------------------------------------------------------- CLI

def run(reel_dir: Path, script_path: Path | None = None, out_wav: Path | None = None,
        room_tone_mode: str = "auto", plan_path: Path | None = None,
        qa_path: Path | None = None, total_sec: float | None = None,
        pad_to: float | None = None) -> dict:
    inputs = load_inputs(reel_dir, script_path)
    cfg, fmt = inputs["cfg"], inputs["format"]
    loudness_targets(cfg, fmt)   # fail fast on a format with no master targets, before decoding a cue
    duck_times(cfg, fmt)
    voice, sr = ttslib.read_mono(inputs["wav"])
    if sr != SR or voice.ndim > 1:
        voice = ttslib.decode_audio(inputs["wav"], SR)
        sr = SR
    n_voice = len(voice)
    duration = n_voice / sr
    if inputs["timing_total_sec"] and abs(inputs["timing_total_sec"] - duration) > 0.25:
        print(f"warning: timing.json totalSec {inputs['timing_total_sec']:.2f}s vs dialogue.wav "
              f"{duration:.2f}s; using the audio length", file=sys.stderr)

    layout = video_layout(inputs["timing"], inputs["script"], FPS, total_sec)
    mix_sec = float(pad_to) if pad_to is not None else layout["video_sec"] + AAC_GUARD_SEC
    if mix_sec < duration:
        raise MixError(f"the mix would be {mix_sec:.2f}s, shorter than dialogue.wav ({duration:.2f}s)")
    n = max(n_voice, int(round(mix_sec * sr)))
    mix_sec = n / sr

    plan = plan_cues(inputs["script"], inputs["scenes"], cfg, fmt, duration, sr,
                     end_card_start=layout["end_card_start_sec"], clip_sec=mix_sec)
    sfx_bus, sfx_meta = build_sfx(cfg, plan["cues"], n, sr)
    beds = {"bed": build_bed(cfg, inputs["script"], inputs["reel_dir"], mix_sec, n, sr, inputs["scenes"],
                             layout["end_card_start_sec"]),
            "ambience": build_ambience(cfg, inputs["script"], inputs["scenes"], mix_sec, n, sr),
            "room_tone": room_tone(cfg, fmt, voice, sr, room_tone_mode, qa_path, duration=mix_sec),
            "sfx": sfx_bus}
    out = out_wav or (inputs["reel_dir"] / "narration-mix.wav")
    out.parent.mkdir(parents=True, exist_ok=True)
    mixed = render(cfg, inputs, voice, beds, out)

    tail = _tail_report(out, sr)
    bed, amb = beds["bed"], beds["ambience"]
    report = {
        "reel": inputs["reel_dir"].name, "format": fmt, "generated": "2026-12-09",
        "duration_sec": round(mix_sec, 3), "speech_sec": round(duration, 3), "sample_rate": sr,
        "layout": {**layout, "aac_guard_sec": 0.0 if pad_to is not None else round(AAC_GUARD_SEC, 4),
                   "mix_sec": round(mix_sec, 3), "tail_floor_db": TAIL_FLOOR_DB},
        "tail": tail,
        "sources": {"dialogue": _rel(inputs["wav"]), "timing": _rel(inputs["reel_dir"] / "timing.json"),
                    "script": _rel(inputs["script_path"]), "sound_design": _rel(CFG_PATH)},
        "cue_plan": {"duration_sec": round(duration, 3), "boundaries_sec": plan["boundaries_sec"],
                     "cues": [{k: c[k] for k in ("key", "cue", "at_sec", "level_db", "kind")} for c in sfx_meta],
                     "skipped": plan["skipped"]},
        "sfx": sfx_meta,
        "music": None if bed is None else {
            "cue": bed["cue"], "file": _rel(bed["file"]), "variant_seed": bed["variant_seed"],
            "measured_lufs": round(bed["measured_lufs"], 2), "ref_lufs": bed["ref_lufs"],
            "bed_db": bed["bed_db"], "gain_db": round(bed["gain_db"], 2), "landed_lufs": bed["landed_lufs"],
            "loop_xfade_sec": bed["loop_xfade_sec"], "fade_in_sec": bed["fade_in_sec"],
            "fade_out_sec": bed["fade_out_sec"], "swell": bed["swell"]},
        "ambience": {"level_db": amb["level_db"], "ref_lufs": amb["ref_lufs"],
                     "landed_lufs": amb["landed_lufs"], "crossfade_sec": amb["crossfade_sec"],
                     "fade_in_sec": amb["fade_in_sec"], "fade_out_sec": amb["fade_out_sec"],
                     "runs": amb["runs"], "cue_measured_lufs": amb["cue_measured_lufs"]},
        "room_tone": {k: v for k, v in beds["room_tone"].items() if k != "audio"},
        "duck": mixed["duck"], "premix": mixed["premix"], "master": mixed["master"],
        "loudnorm": {"target_lufs": mixed["targets"]["loudness_lufs"],
                     "target_tp": mixed["targets"]["true_peak_db"], **mixed["normalise"]},
        "targets": mixed["targets"], "outputs": mixed["outputs"],
    }
    p = plan_path or (inputs["reel_dir"] / "mix.plan.json")
    p.write_text(json.dumps(report, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    return report


def _summary(r: dict) -> str:
    m, d = r["music"], r["duck"]
    lay, t = r["layout"], r["tail"]
    lines = [f"{r['reel']}: {r['duration_sec']:.2f}s mix for {r['speech_sec']:.2f}s speech, format {r['format']}"]
    if lay["frames"] is not None:
        head = f"  length   {lay['video_sec']:.3f}s video ({lay['frames']} frames @ {lay['fps']})"
    else:
        head = f"  length   {lay['video_sec']:.3f}s video (--total-sec override)"
    lines.append(head + f", end card at {lay['end_card_start_sec']:.3f}s, mix {lay['mix_sec']:.3f}s "
                        f"(+{lay['aac_guard_sec']:.3f}s AAC guard)")
    lines.append(f"  tail     digital-zero 50 ms frames {t['digital_zero_frames']}; last 0.1 s peak "
                 f"{t['last_0_1s']['peak_dbfs']} dBFS / RMS {t['last_0_1s']['rms_dbfs']} dBFS")
    if m:
        lines.append(f"  bed      {m['cue']} {m['measured_lufs']:+.1f} -> gain {m['gain_db']:+.1f} dB "
                     f"= {m['landed_lufs']:+.1f} LUFS (level {m['bed_db']:+.0f}); swell "
                     f"{m['swell']['db']:+.0f} dB on {len(m['swell']['pauses'])} pause(s)")
    a = r["ambience"]
    lines.append(f"  ambience {a['landed_lufs']:+.1f} LUFS (level {a['level_db']:+.0f}); "
                 f"{len(a['runs'])} run(s)")
    rt = r["room_tone"]
    target_txt = f"{rt['target_lufs']:+.0f} LUFS" if rt["target_lufs"] is not None else "no target"
    lines.append(f"  roomtone {'added' if rt['added'] else 'not added'} at {target_txt} — "
                 f"{rt['why']}; 50 ms digital-zero frames in dialogue: {rt['dialogue']['digital_zero_frames']}")
    for s in r["sfx"]:
        lines.append(f"  sfx      {s['cue']:9s} {s['measured_lufs']:+6.1f} LUFS -> gain {s['gain_db']:+6.1f} dB "
                     f"= {s['lands_lufs']:+.1f} LUFS at {s['at_sec']:.2f}s ({s['why']})")
    if d.get("peak_2s_db") is not None:
        lines.append(f"  duck     {d['peak_2s_db']:.2f} dB peak 2 s / {d['median_speech_db']} dB median over "
                     f"speech (target {d['target_db']:+.0f}, attack {d['attack_ms']} ms)")
    mt = r["master"]
    lines.append(f"  master   {mt['I']} LUFS, {mt['TP']} dBTP, LRA {mt['LRA']} "
                 f"(target {r['targets']['loudness_lufs']}/{r['targets']['true_peak_db']}, "
                 f"{r['loudnorm']['normalization_type']})")
    lines.append(f"  out      {r['outputs']['mix']}")
    return "\n".join(lines)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("reel", nargs="?", type=Path, help="reel dir (the voice stage's --out dir)")
    ap.add_argument("script", nargs="?", type=Path, help="script path (content/<reel>/script.json)")
    ap.add_argument("--reel-dir", type=Path, help="reel dir, if not given positionally")
    ap.add_argument("--script", dest="script_flag", type=Path, help="script path, if not given positionally")
    ap.add_argument("--room-tone", choices=["auto", "on", "off"], default="auto",
                    help="auto: trust --qa / --work qa.json, else measure the speech track (default)")
    ap.add_argument("--qa", type=Path, help="qa.json from the voice stage (synth.py --work <dir>/qa.json); "
                                            "the only QA file --room-tone auto trusts")
    ap.add_argument("--work", type=Path, help="voice-stage work dir; with --room-tone auto and no --qa, "
                                             "<work>/qa.json is used when it exists")
    ap.add_argument("--out", type=Path, help="default: <reel-dir>/narration-mix.wav")
    ap.add_argument("--plan-out", type=Path, help="default: <reel-dir>/mix.plan.json")
    ap.add_argument("--total-sec", type=float,
                    help="override the video length derived from timing.json + the last scene's pause class "
                         "(escape hatch when the renderer constants move)")
    ap.add_argument("--pad-to", type=float,
                    help="force the output wav length in seconds; no AAC guard is added (testing/escape hatch)")
    ap.add_argument("--audio-dir", type=Path,
                    help="built sound library (default: <renderer>/public/audio or REEL_IT_AUDIO_DIR)")
    ap.add_argument("--sound-design", type=Path,
                    help="level/duck override merged over the renderer's sound-design.json (a pack's "
                         "sound/sound-design.json). Set REEL_IT_SOUND_DESIGN to change the base itself.")
    args = ap.parse_args(argv)
    global AUDIO, DESIGN_OVERRIDE
    if args.audio_dir:
        AUDIO = args.audio_dir.resolve()
    if args.sound_design:
        DESIGN_OVERRIDE = args.sound_design.resolve()
    reel = args.reel_dir or args.reel
    if not reel:
        ap.error("give a reel dir (positional or --reel-dir)")
    qa = args.qa
    if qa is None and args.work:
        cand = args.work / "qa.json"
        qa = cand if cand.exists() else None
    try:
        report = run(reel, args.script_flag or args.script, out_wav=args.out,
                     room_tone_mode=args.room_tone, plan_path=args.plan_out, qa_path=qa,
                     total_sec=args.total_sec, pad_to=args.pad_to)
    except MixError as e:
        print(f"mix: {e}", file=sys.stderr)
        return 2
    print(_summary(report))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
