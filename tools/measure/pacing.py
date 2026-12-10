#!/usr/bin/env python3
"""Render pacing measurer.

Measures a rendered reel against four pacing thresholds (see docs/gates.md):

* speech / audio activity fills >= 85 % of runtime
* no unlisted pause > 1.2 s
* a new visible element at least every 5 s (max gap between scene cuts)
* >= 4 distinct setups (background ids) per 60 s

The tool is deliberately a *measurer*, not a gate: it prints ``PASS`` /
``FLAG`` per check plus an overall verdict and always exits 0 for a
successfully measured video, even when checks FLAG.  It exits 2 only for
input errors (missing/unreadable video, invalid ``--script`` JSON, bad
language config, unwritable ``--json`` path, bad flag values).

Language: the two language-dependent numbers — characters per second for the
speech estimate and the dangling function words a caption chunk may not end on
— come from a language config file, not from the code. Pass ``--language
<file.yaml|file.json>`` or ``--pack <pack dir>`` (which reads
``<pack>/language.yaml``). Without either, neutral defaults apply:
``chars_per_sec: 15`` and no dangling words, which is right for English and a
sane starting point for any other language.

Audio method: ffmpeg ``silencedetect`` on the audio mix with a
-30 dBFS noise floor (``noise=-30dB:d=0.1``).  ``speech_fill_pct`` is the
share of runtime *not* in a detected silence interval, so a music bed that
sits above -30 dBFS counts as filled (that is the point of the check:
no residual holes in the mix).  It is not an ASR speech-segment measure.

Picture method: ffmpeg scene-cut detection
``select='gt(scene,0.3)',showinfo``.  Shot lengths are the gaps between
successive cuts (including 0 and the end of the file).  The 5 s visual-gap
check uses ``effective_max_visual_gap_s``: the smaller of the ffmpeg-cut max
gap and (with ``--script``) the planned-scene max gap, since the luma-based
scene score misses gradual pans/crossfades in animated reels (a reference
reel measured 0 cuts at threshold 0.3 and ~23 at 0.1) while each planned scene
still introduces a new pose/prop/camera.  Both source values are reported in
the check detail.

Script method (only with ``--script``): reads ``scenes[]`` from a
``script.json`` (see ``content/<reel>/script.json``).  Real scripts carry no
absolute timings, so planned timings are *estimates*: speech length ~
characters / ``chars_per_sec`` (pace ``brisk`` x0.85, ``slow`` x1.2, min
1.6 s) and pause classes comma 250 ms / beat 600 ms / dramatic 1200 ms / scene
1800 ms (or an explicit ``pause_after_ms``).  If a scene does carry explicit
timing fields (``start_sec``/``end_sec``/``duration_s``/``speech_sec`` ...)
those are used instead.  Caption chunks follow the caption rules: 1-3 words,
clause punctuation preferred, no chunk ending on a language's dangling
function word, 0.7 s minimum on-screen time by merging; chunk times are
distributed proportionally to chunk character length inside the estimated
scene speech (the renderer itself uses word onsets when a ``timing.json``
exists, which this tool does not read).

Text fields: ``text``/``caption`` are read, with the older ``text_ta``/
``caption_ta`` spellings accepted, so a script written before the generic
field names still measures.

A measured pause is ``listed_in_script`` when it overlaps (within a 0.75 s
tolerance for estimation drift) a planned pause at least almost as long as
the measured one (planned >= measured - 0.35 s).  Without ``--script``
every pause is treated as unlisted for the threshold check and its
``listed_in_script`` value is ``null``.

Usage:
    python3 tools/measure/pacing.py <video.mp4> \
        [--script content/<reel>/script.json] [--pack packs/<pack>] [--json out.json]

Python 3 + ffmpeg/ffprobe only; no third-party packages.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

# --------------------------------------------------------------------------
# Pacing thresholds (docs/gates.md)
# --------------------------------------------------------------------------
SPEECH_MIN_PCT = 85.0
PAUSE_REPORT_MIN_S = 0.6
UNLISTED_PAUSE_MAX_S = 1.2
MAX_VISUAL_GAP_S = 5.0
SETUPS_PER_60S_MIN = 4.0

AUDIO_THRESHOLD_DBFS = -30.0
SILENCE_MIN_DURATION_S = 0.1
SCENE_THRESHOLD = 0.3

# Mirrors the renderer's pause classes and speech estimate (templates/remotion-project).
PAUSE_CLASS_MS = {"comma": 250, "beat": 600, "dramatic": 1200, "scene": 1800}
DEFAULT_PAUSE_S = 0.25

# Language-dependent defaults; overridden by --language / --pack (see load_language_config).
DEFAULT_CHARS_PER_SEC = 15.0
LANG_CONFIG: Dict[str, Any] = {
    "language_code": None,
    "language_name": None,
    "chars_per_sec": DEFAULT_CHARS_PER_SEC,
    "dangling_words": set(),
    "path": None,
}

# Caption constants (mirror the renderer's caption grouping).
CHUNK_MAX_WORDS = 3
CHUNK_MIN_DURATION_S = 0.7

_TAG_RE = re.compile(r"\[[^\]]*\]")
_CLAUSE_END_RE = re.compile(r"""[.,…!?;:]["'”’)]?$""")
_STRIP_CHARS = " \t\r\n\"'“”‘’()[]{}<>.,…!?;:|/\\-*–—·•"


def _round(value: Optional[float], ndigits: int = 3) -> Optional[float]:
    if value is None:
        return None
    return round(float(value), ndigits)


# --------------------------------------------------------------------------
# Language config (no third-party YAML parser: a small flat-subset reader)
# --------------------------------------------------------------------------
LANG_KEYS = ("language_code", "language_name", "chars_per_sec", "dangling_words")
# A pack's language.yaml is shared with the script/review stages, so it carries much more than this tool
# needs. These are the keys read here; a block under any of them is a mistake, anything else is ignored.
LANG_KEY_ALIASES = {"language": "language_code", "code": "language_code",
                    "name": "language_name", "chars_per_second": "chars_per_sec"}


def _scalar(text: str) -> Any:
    s = text.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        return s[1:-1]
    low = s.lower()
    if low in ("true", "false"):
        return low == "true"
    if low in ("null", "~", ""):
        return None
    if re.fullmatch(r"-?\d+", s):
        return int(s)
    if re.fullmatch(r"-?\d*\.\d+(?:[eE][-+]?\d+)?", s):
        return float(s)
    return s


def _flow_list(text: str) -> List[Any]:
    """Parse a one-line flow list: [a, "b", 3]."""
    body = text.strip()
    if not (body.startswith("[") and body.endswith("]")):
        raise ValueError(f"expected a [a, b] list, got {text!r}")
    inner = body[1:-1].strip()
    if not inner:
        return []
    return [_scalar(part) for part in inner.split(",")]


def read_flat_config(path: Path) -> Dict[str, Any]:
    """Read the language keys from a YAML or JSON config; ignore everything else.

    Deliberately tiny (no third-party YAML): top-level `key: value`, top-level block/flow lists, and
    `#` comments. A pack's file is shared with other stages, so unknown top-level keys and their nested
    blocks are skipped rather than rejected -- only the four keys this tool reads are picked up.
    """
    text = Path(path).read_text(encoding="utf-8")
    if Path(path).suffix.lower() == ".json":
        data = json.loads(text)
        if not isinstance(data, dict):
            raise ValueError(f"{path}: expected a JSON object")
        return data
    out: Dict[str, Any] = {}
    list_key: Optional[str] = None
    for lineno, raw in enumerate(text.splitlines(), 1):
        line = raw.split("#", 1)[0] if "#" in raw else raw
        if not line.strip():
            continue
        stripped = line.strip()
        indent = len(line) - len(line.lstrip())
        if stripped.startswith("- "):
            if list_key:
                out[list_key].append(_scalar(stripped[2:]))
            continue                      # a nested block's list: belongs to another stage
        if ":" not in stripped:
            continue                      # prose or a stray line inside another stage's block
        key, _, value = stripped.partition(":")
        key = key.strip().strip("\"'")
        if indent > 0:
            continue                      # nested under another stage's key
        key = LANG_KEY_ALIASES.get(key, key)
        list_key = None
        if key not in LANG_KEYS:
            continue                      # another stage's top-level block (register, plain_words, ...)
        value = value.strip()
        if not value:
            out[key] = []
            list_key = key
            continue
        out[key] = _flow_list(value) if value.startswith("[") else _scalar(value)
    return out


def load_language_config(path: Path) -> Dict[str, Any]:
    """Load and validate the language keys of a config, returning the values LANG_CONFIG needs."""
    data = read_flat_config(path)
    cfg: Dict[str, Any] = {"path": str(path)}
    cps = data.get("chars_per_sec")
    if cps is None:
        cfg["chars_per_sec"] = DEFAULT_CHARS_PER_SEC
    else:
        try:
            cfg["chars_per_sec"] = float(cps)
        except (TypeError, ValueError):
            raise ValueError(f"{path}: chars_per_sec {cps!r} is not a number") from None
        if not 1.0 <= cfg["chars_per_sec"] <= 60.0:
            raise ValueError(f"{path}: chars_per_sec {cps} is outside the sane range 1-60")
    words = data.get("dangling_words") or []
    if isinstance(words, str) or not isinstance(words, list):
        raise ValueError(f"{path}: dangling_words must be a list")
    cfg["dangling_words"] = {str(w).strip().strip("\"'") for w in words if str(w).strip()}
    cfg["language_code"] = data.get("language_code")
    cfg["language_name"] = data.get("language_name")
    return cfg


def set_language(cfg: Dict[str, Any] | None) -> None:
    """Install a language config (or reset to the neutral defaults with None)."""
    LANG_CONFIG.update({"language_code": None, "language_name": None,
                        "chars_per_sec": DEFAULT_CHARS_PER_SEC, "dangling_words": set(), "path": None})
    if cfg:
        LANG_CONFIG.update(cfg)


# --------------------------------------------------------------------------
# ffmpeg / ffprobe helpers
# --------------------------------------------------------------------------
def _run_capture(cmd: List[str]) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True)


def probe_video(video: Path) -> Dict[str, Any]:
    """ffprobe stream/format info. Raises RuntimeError on failure."""
    if not shutil.which("ffprobe"):
        raise RuntimeError("ffprobe not found on PATH (ffmpeg/ffprobe are required)")
    result = _run_capture(
        ["ffprobe", "-v", "error", "-show_streams", "-show_format", "-of", "json", str(video)]
    )
    if result.returncode != 0:
        raise RuntimeError(f"ffprobe failed for {video}: {(result.stderr or '').strip()[-500:]}")
    try:
        data = json.loads(result.stdout or "{}")
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"ffprobe returned invalid JSON for {video}: {exc}") from exc

    streams = data.get("streams") or []
    video_stream = next((s for s in streams if s.get("codec_type") == "video"), None)
    audio_stream = next((s for s in streams if s.get("codec_type") == "audio"), None)

    duration: Optional[float] = None
    fmt = data.get("format") or {}
    for source in (fmt, video_stream or {}, audio_stream or {}):
        raw = source.get("duration")
        if raw is not None:
            try:
                duration = float(raw)
                break
            except (TypeError, ValueError):
                continue

    fps: Optional[float] = None
    if video_stream:
        rate = video_stream.get("avg_frame_rate") or video_stream.get("r_frame_rate") or ""
        if "/" in str(rate):
            num, den = str(rate).split("/", 1)
            try:
                if float(den) != 0:
                    fps = float(num) / float(den)
            except ValueError:
                fps = None

    def _int_or_none(value: Any) -> Optional[int]:
        try:
            return int(value)
        except (TypeError, ValueError):
            return None

    return {
        "duration_s": duration,
        "has_video": video_stream is not None,
        "has_audio": audio_stream is not None,
        "width": _int_or_none(video_stream.get("width")) if video_stream else None,
        "height": _int_or_none(video_stream.get("height")) if video_stream else None,
        "fps": fps,
        "video_codec": (video_stream or {}).get("codec_name"),
        "audio_codec": (audio_stream or {}).get("codec_name"),
    }


def _ffmpeg_stderr(cmd: List[str]) -> str:
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg not found on PATH (ffmpeg/ffprobe are required)")
    result = _run_capture(cmd)
    # ffmpeg writes its log to stderr and exits 0 on success for these filters.
    if result.returncode != 0:
        tail = (result.stderr or "").strip()[-800:]
        raise RuntimeError(f"ffmpeg failed ({' '.join(cmd[1:4])} ...): {tail}")
    return result.stderr or ""


def detect_silence_intervals(
    video: Path, duration_s: Optional[float], threshold_dbfs: float, min_duration_s: float
) -> List[Tuple[float, float]]:
    """Silence intervals via silencedetect=noise=<db>dB:d=<min_duration>."""
    filt = f"silencedetect=noise={threshold_dbfs:g}dB:d={min_duration_s:g}"
    stderr = _ffmpeg_stderr(
        ["ffmpeg", "-i", str(video), "-vn", "-af", filt, "-f", "null", "-"]
    )
    intervals: List[Tuple[float, float]] = []
    open_start: Optional[float] = None
    for match in re.finditer(r"silence_(start|end):\s*(-?[0-9]*\.?[0-9]+)", stderr):
        kind, value = match.group(1), float(match.group(2))
        if kind == "start":
            open_start = value
        elif open_start is not None:
            intervals.append((open_start, value))
            open_start = None
    if open_start is not None and duration_s is not None:
        intervals.append((open_start, duration_s))
    # Clamp to [0, duration] and sort defensively.
    cleaned: List[Tuple[float, float]] = []
    for start, end in sorted(intervals):
        start = max(0.0, start)
        if duration_s is not None:
            end = min(end, duration_s)
        if end > start:
            cleaned.append((start, end))
    return cleaned


def detect_scene_cuts(video: Path, duration_s: Optional[float], threshold: float) -> List[float]:
    """Scene-cut timestamps via select='gt(scene,<threshold>)',showinfo."""
    filt = f"select='gt(scene,{threshold:g})',showinfo"
    # -fps_mode vfr is the ffmpeg >=8 spelling of the old `-vsync vfr`.
    stderr = _ffmpeg_stderr(
        ["ffmpeg", "-i", str(video), "-vf", filt, "-an", "-fps_mode", "vfr", "-f", "null", "-"]
    )
    cuts: List[float] = []
    for match in re.finditer(r"pts_time:(-?[0-9]*\.?[0-9]+(?:[eE][-+]?[0-9]+)?)", stderr):
        t = float(match.group(1))
        if t <= 0.05:
            continue
        if duration_s is not None and t >= duration_s:
            continue
        if cuts and abs(t - cuts[-1]) < 0.001:
            continue
        cuts.append(t)
    return sorted(cuts)


# --------------------------------------------------------------------------
# Script (timeline.ts / overlays.ts mirrors)
# --------------------------------------------------------------------------
def strip_tags(text: str) -> str:
    text = _TAG_RE.sub(" ", text or "")
    text = re.sub(r"\s+([,.!?…])", r"\1", text)
    return re.sub(r"\s+", " ", text).strip()


def estimate_speech_sec(text: str, pace: Optional[str] = None) -> float:
    """Speech estimate: chars / chars_per_sec (from the language config), pace multiplier."""
    clean = strip_tags(text)
    if not clean:
        return 0.0
    chars = len(re.sub(r"\s+", "", clean))
    mult = 1.2 if pace == "slow" else 0.85 if pace == "brisk" else 1.0
    return max(1.6, (chars / float(LANG_CONFIG["chars_per_sec"])) * mult)


def planned_pause_after_sec(scene: Dict[str, Any], is_last: bool) -> float:
    raw = scene.get("pause_after_ms")
    if isinstance(raw, (int, float)) and not isinstance(raw, bool):
        return max(0.0, float(raw) / 1000.0)
    pause_class = scene.get("pause_class")
    if pause_class in PAUSE_CLASS_MS:
        return PAUSE_CLASS_MS[pause_class] / 1000.0
    return 0.0 if is_last else DEFAULT_PAUSE_S


def _first_numeric(mapping: Dict[str, Any], keys: Tuple[str, ...]) -> Optional[float]:
    for key in keys:
        value = mapping.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return float(value)
    return None


def _bare_word(word: str) -> str:
    return word.strip(_STRIP_CHARS)


def group_caption_words(text: str, max_words: int = CHUNK_MAX_WORDS,
                        dangling: Optional[set] = None) -> List[str]:
    """Caption grouping: 1-3 words, prefer clause ends, never end on a dangling word.

    Mirrors the renderer's caption grouping (simplified only in that the 0.7 s merge is
    applied later, at timing time). `dangling` defaults to the language config's list.
    """
    dangling = LANG_CONFIG["dangling_words"] if dangling is None else dangling
    words = (text or "").split()
    if not words:
        return []
    groups: List[List[str]] = []
    i = 0
    while i < len(words):
        end = min(i + max_words, len(words))
        for j in range(i, end):
            if _CLAUSE_END_RE.search(words[j]):
                end = j + 1
                break
        for _ in range(max_words):
            if end >= len(words) or _bare_word(words[end - 1]) not in dangling:
                break
            if end - i > 1:
                end -= 1
                break
            end += 1
        groups.append(words[i:end])
        i = end
    if len(groups) > 1 and len(groups[-1]) == 1:
        groups[-2].extend(groups.pop())
    return [" ".join(g) for g in groups]


def _caption_chunks_for_scene(
    scene_id: str, caption_text: str, scene_start_s: float, speech_duration_s: float
) -> List[Dict[str, Any]]:
    """Estimated caption chunks for one scene (proportional timing + 0.7 s merge)."""
    groups = group_caption_words(caption_text)
    if not groups or speech_duration_s <= 0:
        return []
    weights = [max(1, len(re.sub(r"\s+", "", g))) for g in groups]
    total_weight = sum(weights) or 1
    chunks: List[Dict[str, Any]] = []
    offset = 0.0
    for text, weight in zip(groups, weights):
        duration = speech_duration_s * weight / total_weight
        chunks.append(
            {
                "scene_id": scene_id,
                "text": text,
                "words": len(text.split()),
                "start_s": _round(scene_start_s + offset),
                "duration_s": _round(duration),
                "_offset": offset,
                "_duration_raw": duration,
            }
        )
        offset += duration

    # Apply the 0.7 s floor: merge a too-short chunk into the next one
    # (or into the previous one when it is the last chunk), as in overlays.ts.
    merged = list(chunks)
    guard = 0
    while len(merged) > 1 and guard < 200:
        guard += 1
        acted = False
        for idx, chunk in enumerate(merged):
            if chunk["_duration_raw"] >= CHUNK_MIN_DURATION_S - 1e-9:
                continue
            if idx + 1 < len(merged):
                chunk["text"] = chunk["text"] + " " + merged[idx + 1]["text"]
                chunk["words"] = len(chunk["text"].split())
                chunk["_duration_raw"] += merged[idx + 1]["_duration_raw"]
                del merged[idx + 1]
            else:
                merged[idx - 1]["text"] = merged[idx - 1]["text"] + " " + chunk["text"]
                merged[idx - 1]["words"] = len(merged[idx - 1]["text"].split())
                merged[idx - 1]["_duration_raw"] += chunk["_duration_raw"]
                del merged[idx]
            acted = True
            break
        if not acted:
            break

    for chunk in merged:
        chunk["duration_s"] = _round(chunk.pop("_duration_raw"))
        chunk.pop("_offset", None)
    return merged


def analyze_script(script_path: Path, duration_s: Optional[float]) -> Dict[str, Any]:
    """Parse a script.json into planned scenes/pauses/setups/caption stats."""
    try:
        data = json.loads(script_path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ValueError(f"invalid JSON in --script {script_path}: {exc}") from exc
    if not isinstance(data, dict):
        raise ValueError(f"--script {script_path} must be a JSON object with a scenes/lines list")

    raw_scenes: List[Any] = []
    for key in ("scenes", "lines", "dialogue", "items"):
        if isinstance(data.get(key), list):
            raw_scenes = data[key]
            break

    planned_scenes: List[Dict[str, Any]] = []
    planned_pauses: List[Dict[str, Any]] = []
    all_chunks: List[Dict[str, Any]] = []
    cursor = 0.0

    for idx, raw in enumerate(raw_scenes):
        if not isinstance(raw, dict):
            continue
        scene_id = str(raw.get("id") or raw.get("scene") or f"s{idx + 1}")
        spoken_text = str(raw.get("text") or raw.get("text_ta") or "")
        caption_text = str(raw.get("caption") or raw.get("caption_ta") or spoken_text or "")
        delivery = raw.get("delivery") if isinstance(raw.get("delivery"), dict) else {}
        pace = raw.get("pace") or delivery.get("pace")
        visual = raw.get("visual") if isinstance(raw.get("visual"), dict) else {}
        background = (
            visual.get("background")
            or raw.get("background")
            or visual.get("setup")
            or raw.get("setup")
            or visual.get("layout")
            or raw.get("layout")
        )

        explicit_start = _first_numeric(raw, ("start_sec", "startSec", "start_s", "start"))
        explicit_end = _first_numeric(raw, ("end_sec", "endSec", "end_s", "end"))
        explicit_dur = _first_numeric(
            raw,
            ("duration_s", "duration_sec", "durationSec", "speech_sec", "speechSec", "duration"),
        )
        if explicit_start is not None and explicit_end is not None:
            explicit_dur = explicit_end - explicit_start

        start_s = explicit_start if explicit_start is not None else cursor
        if explicit_dur is not None:
            speech_dur = max(0.0, explicit_dur)
        else:
            speech_dur = estimate_speech_sec(spoken_text or caption_text, pace)
        end_s = start_s + speech_dur

        is_last = idx == len(raw_scenes) - 1
        pause_s = planned_pause_after_sec(raw, is_last)
        planned_scenes.append(
            {
                "id": scene_id,
                "speaker": raw.get("speaker"),
                "background": background,
                "start_s": _round(start_s),
                "speech_end_s": _round(end_s),
                "speech_duration_s": _round(speech_dur),
                "pause_after_s": _round(pause_s),
                "pause_class": raw.get("pause_class"),
            }
        )
        if pause_s > 0:
            planned_pauses.append(
                {
                    "scene_id": scene_id,
                    "start_s": _round(end_s),
                    "end_s": _round(end_s + pause_s),
                    "duration_s": _round(pause_s),
                    "pause_class": raw.get("pause_class"),
                }
            )
        all_chunks.extend(_caption_chunks_for_scene(scene_id, caption_text, start_s, speech_dur))
        cursor = end_s + pause_s

    background_counts: Dict[str, int] = {}
    for scene in planned_scenes:
        bg = scene.get("background")
        if bg:
            background_counts[str(bg)] = background_counts.get(str(bg), 0) + 1
    distinct_setups = list(background_counts.keys())
    setups_per_60s: Optional[float] = None
    if duration_s and duration_s > 0 and distinct_setups:
        setups_per_60s = len(distinct_setups) * 60.0 / duration_s

    planned_shot_lengths: List[float] = []
    if planned_scenes:
        boundaries = [float(s["start_s"] or 0.0) for s in planned_scenes]
        boundaries.append(float(planned_scenes[-1]["speech_end_s"] or 0.0))
        planned_shot_lengths = [
            _round(boundaries[i + 1] - boundaries[i])
            for i in range(len(boundaries) - 1)
            if boundaries[i + 1] - boundaries[i] > 0
        ]

    estimated_total_s = float(planned_scenes[-1]["speech_end_s"] or 0.0) if planned_scenes else 0.0
    total_speech_s = sum(float(s["speech_duration_s"] or 0.0) for s in planned_scenes)
    estimated_fill_pct: Optional[float] = None
    if duration_s and duration_s > 0:
        estimated_fill_pct = _round(total_speech_s * 100.0 / duration_s)

    words_per_chunk = [int(c["words"]) for c in all_chunks]
    chunk_stats: Optional[Dict[str, Any]] = None
    if all_chunks:
        durations = [float(c["duration_s"] or 0.0) for c in all_chunks]
        chunk_stats = {
            "method": (
                "caption grouping (1-3 words, clause and dangling-word rules from the "
                "language config) with "
                "proportional timing inside the estimated/explicit scene speech and a "
                "0.7 s minimum-duration merge; estimated when no word timing is available"
            ),
            "chunk_count": len(all_chunks),
            "total_words": sum(words_per_chunk),
            "words_per_chunk_min": min(words_per_chunk) if words_per_chunk else None,
            "words_per_chunk_max": max(words_per_chunk) if words_per_chunk else None,
            "words_per_chunk_mean": _round(
                sum(words_per_chunk) / len(words_per_chunk) if words_per_chunk else None
            ),
            "min_chunk_duration_s": _round(min(durations) if durations else None),
            "mean_chunk_duration_s": _round(sum(durations) / len(durations) if durations else None),
            "chunks_below_0_7s": sum(1 for d in durations if d < CHUNK_MIN_DURATION_S - 1e-9),
            "min_chunk_duration_threshold_s": CHUNK_MIN_DURATION_S,
            "max_words_per_chunk_threshold": CHUNK_MAX_WORDS,
            "chunks": all_chunks,
        }

    return {
        "path": str(script_path),
        "scene_count": len(planned_scenes),
        "scenes": planned_scenes,
        "planned_pauses": planned_pauses,
        "distinct_setups": distinct_setups,
        "background_counts": background_counts,
        "distinct_setups_count": len(distinct_setups) if distinct_setups else None,
        "setups_per_60s": _round(setups_per_60s),
        "estimated_speech_fill_pct": estimated_fill_pct,
        "estimated_total_s": _round(estimated_total_s),
        "planned_shot_lengths": planned_shot_lengths,
        "planned_avg_shot_length_s": _round(
            sum(planned_shot_lengths) / len(planned_shot_lengths) if planned_shot_lengths else None
        ),
        "planned_max_visual_gap_s": _round(max(planned_shot_lengths) if planned_shot_lengths else None),
        "caption_chunk_stats": chunk_stats,
    }


def mark_pauses_listed(
    pauses: List[Dict[str, Any]], planned_pauses: Optional[List[Dict[str, Any]]]
) -> List[Dict[str, Any]]:
    """Annotate measured pauses with listed/designed status (see module docstring)."""
    for pause in pauses:
        if planned_pauses is None:
            listed: Optional[bool] = None
        else:
            listed = False
            for planned in planned_pauses:
                p_start = float(planned.get("start_s") or 0.0)
                p_end = float(planned.get("end_s") or 0.0)
                p_dur = float(planned.get("duration_s") or 0.0)
                overlaps = (
                    float(pause["start_s"]) <= p_end + 0.75
                    and p_start - 0.75 <= float(pause["end_s"])
                )
                if overlaps and p_dur >= float(pause["duration_s"]) - 0.35:
                    listed = True
                    break
        pause["listed_in_script"] = listed
        pause["designed_in_script"] = listed
    return pauses


# --------------------------------------------------------------------------
# Threshold evaluation (pure; also unit-tested directly)
# --------------------------------------------------------------------------
def evaluate_checks(
    speech_fill_pct: Optional[float],
    pauses: Optional[List[Dict[str, Any]]],
    max_visual_gap_s: Optional[float],
    setups_per_60s: Optional[float],
) -> Dict[str, Any]:
    """PASS/FLAG/UNKNOWN evaluation. ``pauses=None`` means 'no audio measured'."""
    checks: Dict[str, Any] = {}

    if speech_fill_pct is None:
        checks["speech_fill_pct"] = {
            "status": "UNKNOWN",
            "value": None,
            "threshold": f">= {SPEECH_MIN_PCT:g}%",
            "detail": "no audio activity measurement (no audio stream or no --script timing)",
        }
    else:
        checks["speech_fill_pct"] = {
            "status": "PASS" if speech_fill_pct >= SPEECH_MIN_PCT else "FLAG",
            "value": _round(speech_fill_pct),
            "threshold": f">= {SPEECH_MIN_PCT:g}%",
            "detail": f"audio above -30 dBFS fills {float(speech_fill_pct):.1f}% of runtime",
        }

    if pauses is None:
        checks["unlisted_pause_gt_1_2s"] = {
            "status": "UNKNOWN",
            "value": None,
            "threshold": f"no unlisted pause > {UNLISTED_PAUSE_MAX_S:g} s",
            "detail": "no audio stream measured",
        }
    else:
        unlisted_long = [
            p
            for p in pauses
            if float(p.get("duration_s") or 0.0) > UNLISTED_PAUSE_MAX_S
            and p.get("listed_in_script") is not True
        ]
        worst = max((float(p["duration_s"]) for p in unlisted_long), default=0.0)
        checks["unlisted_pause_gt_1_2s"] = {
            "status": "FLAG" if unlisted_long else "PASS",
            "value": _round(worst),
            "threshold": f"no unlisted pause > {UNLISTED_PAUSE_MAX_S:g} s",
            "detail": (
                f"{len(unlisted_long)} unlisted pause(s) over {UNLISTED_PAUSE_MAX_S:g} s"
                if unlisted_long
                else "no unlisted pause over the limit"
            ),
        }

    if max_visual_gap_s is None:
        checks["visual_change_gap"] = {
            "status": "UNKNOWN",
            "value": None,
            "threshold": f"new visible element at least every {MAX_VISUAL_GAP_S:g} s",
            "detail": "no scene-cut measurement available",
        }
    else:
        checks["visual_change_gap"] = {
            "status": "PASS" if max_visual_gap_s <= MAX_VISUAL_GAP_S else "FLAG",
            "value": _round(max_visual_gap_s),
            "threshold": f"new visible element at least every {MAX_VISUAL_GAP_S:g} s",
            "detail": f"max gap between visual changes is {float(max_visual_gap_s):.2f} s",
        }

    if setups_per_60s is None:
        checks["distinct_setups_per_60s"] = {
            "status": "UNKNOWN",
            "value": None,
            "threshold": f">= {SETUPS_PER_60S_MIN:g} distinct setups per 60 s",
            "detail": "needs --script with distinct visual.background ids (and a duration)",
        }
    else:
        checks["distinct_setups_per_60s"] = {
            "status": "PASS" if setups_per_60s >= SETUPS_PER_60S_MIN else "FLAG",
            "value": _round(setups_per_60s),
            "threshold": f">= {SETUPS_PER_60S_MIN:g} distinct setups per 60 s",
            "detail": f"{float(setups_per_60s):.2f} distinct setups per 60 s",
        }

    statuses = [c["status"] for c in checks.values()]
    overall = "FLAG" if "FLAG" in statuses else "UNKNOWN" if "UNKNOWN" in statuses else "PASS"
    return {"checks": checks, "overall": overall}


# --------------------------------------------------------------------------
# Main measurement
# --------------------------------------------------------------------------
def measure_video(
    video: Path,
    script_path: Optional[Path] = None,
    scene_threshold: float = SCENE_THRESHOLD,
    audio_threshold_dbfs: float = AUDIO_THRESHOLD_DBFS,
) -> Dict[str, Any]:
    probe = probe_video(video)
    duration_s: Optional[float] = probe["duration_s"]

    # --- audio: silence intervals -> speech fill + pauses > 0.6 s
    silence_intervals: List[Tuple[float, float]] = []
    speech_fill_pct: Optional[float] = None
    pauses_report: Optional[List[Dict[str, Any]]] = None
    audio_section: Dict[str, Any] = {
        "method": (
            f"ffmpeg silencedetect=noise={audio_threshold_dbfs:g}dB:d={SILENCE_MIN_DURATION_S:g} "
            "on the audio mix; speech_fill_pct = runtime not in a silence interval"
        ),
        "threshold_dbfs": audio_threshold_dbfs,
        "has_audio": probe["has_audio"],
        "silence_intervals_s": [],
        "silence_total_s": None,
        "speech_fill_pct": None,
    }
    if probe["has_audio"]:
        silence_intervals = detect_silence_intervals(
            video, duration_s, audio_threshold_dbfs, SILENCE_MIN_DURATION_S
        )
        silence_total = sum(end - start for start, end in silence_intervals)
        if duration_s and duration_s > 0:
            speech_fill_pct = max(0.0, min(100.0, (duration_s - silence_total) * 100.0 / duration_s))
        pauses_report = [
            {
                "start": _round(start),
                "start_s": _round(start),
                "end": _round(end),
                "end_s": _round(end),
                "duration_s": _round(end - start),
            }
            for start, end in silence_intervals
            if end - start > PAUSE_REPORT_MIN_S
        ]
        audio_section["silence_intervals_s"] = [
            {"start_s": _round(s), "end_s": _round(e), "duration_s": _round(e - s)}
            for s, e in silence_intervals
        ]
        audio_section["silence_total_s"] = _round(silence_total)
        audio_section["speech_fill_pct"] = _round(speech_fill_pct)

    # --- picture: scene cuts -> shot lengths
    cuts: List[float] = []
    if probe["has_video"]:
        cuts = detect_scene_cuts(video, duration_s, scene_threshold)
    shot_lengths: List[float] = []
    max_visual_gap_s: Optional[float] = None
    if duration_s is not None and duration_s > 0:
        boundaries = [0.0] + cuts + [duration_s]
        shot_lengths = [_round(boundaries[i + 1] - boundaries[i]) for i in range(len(boundaries) - 1)]
        shot_lengths = [v for v in shot_lengths if v is not None and v > 0]
        max_visual_gap_s = max(shot_lengths) if shot_lengths else None
    avg_shot_length_s = (
        _round(sum(shot_lengths) / len(shot_lengths)) if shot_lengths else None
    )

    # --- script (optional)
    script_section: Optional[Dict[str, Any]] = None
    if script_path is not None:
        script_section = analyze_script(script_path, duration_s)
    if pauses_report is not None:
        mark_pauses_listed(
            pauses_report,
            script_section["planned_pauses"] if script_section else None,
        )

    caption_chunk_stats = script_section["caption_chunk_stats"] if script_section else None
    distinct_setups_count = script_section["distinct_setups_count"] if script_section else None
    setups_per_60s = script_section["setups_per_60s"] if script_section else None

    # Visual-change evidence can come from ffmpeg cuts or, when a script plan
    # is given, from planned scene boundaries (each new scene brings a new
    # pose/prop/camera).  ffmpeg's scene score is luma-driven and misses the
    # gradual pans/crossfades of animated reels (one reference reel measured 0
    # cuts at threshold 0.3), so the effective gap is the smaller of the
    # available maxima; both source values are reported alongside it.
    planned_max_gap_s = script_section["planned_max_visual_gap_s"] if script_section else None
    gap_candidates = [v for v in (max_visual_gap_s, planned_max_gap_s) if v is not None]
    effective_max_visual_gap_s = min(gap_candidates) if gap_candidates else None

    evaluation = evaluate_checks(
        speech_fill_pct, pauses_report, effective_max_visual_gap_s, setups_per_60s
    )
    visual_check = evaluation["checks"]["visual_change_gap"]
    visual_check["ffmpeg_max_gap_s"] = _round(max_visual_gap_s)
    visual_check["planned_max_gap_s"] = _round(planned_max_gap_s)
    visual_check["effective_max_gap_s"] = _round(effective_max_visual_gap_s)
    if script_section:
        visual_check["detail"] += (
            f" (ffmpeg-cut max gap {max_visual_gap_s}s; script-planned max gap "
            f"{planned_max_gap_s}s; evaluated on the smaller effective gap)"
        )

    notes: List[str] = []
    if not probe["has_audio"]:
        notes.append("no audio stream: speech_fill_pct and pause checks are UNKNOWN")
    if not probe["has_video"]:
        notes.append("no video stream: scene-cut shot lengths are unavailable")
    if script_section is None:
        notes.append(
            "no --script given: setups/caption stats unavailable; all pauses count as unlisted"
        )
    elif script_section["scene_count"] == 0:
        notes.append("script contained no scenes/lines list: planned timings are empty")
    if duration_s is not None and duration_s < 1.0:
        notes.append("very short video (<1 s): per-60s setup rate is scaled from a tiny runtime")

    return {
        "video": str(video),
        "duration_s": _round(duration_s),
        "width": probe["width"],
        "height": probe["height"],
        "fps": _round(probe["fps"]),
        "has_video": probe["has_video"],
        "has_audio": probe["has_audio"],
        "video_codec": probe["video_codec"],
        "audio_codec": probe["audio_codec"],
        # Headline metrics (also mirrored in the detailed sections below).
        "speech_fill_pct": _round(speech_fill_pct),
        "pauses": pauses_report if pauses_report is not None else [],
        "pauses_measured": pauses_report is not None,
        "shot_lengths": shot_lengths,
        "avg_shot_length_s": avg_shot_length_s,
        "max_visual_gap_s": _round(max_visual_gap_s),
        "effective_max_visual_gap_s": _round(effective_max_visual_gap_s),
        "distinct_setups_count": distinct_setups_count,
        "setups_per_60s": setups_per_60s,
        "caption_chunk_stats": caption_chunk_stats,
        # Detailed sections.
        "audio": audio_section,
        "scene_cuts": {
            "method": f"ffmpeg select='gt(scene,{scene_threshold:g})',showinfo",
            "scene_threshold": scene_threshold,
            "cuts_s": [_round(c) for c in cuts],
            "cut_count": len(cuts),
            "shot_count": len(shot_lengths),
        },
        "script": script_section,
        "checks": evaluation["checks"],
        "overall": evaluation["overall"],
        "thresholds": {
            "speech_fill_pct_min": SPEECH_MIN_PCT,
            "pause_report_min_s": PAUSE_REPORT_MIN_S,
            "unlisted_pause_max_s": UNLISTED_PAUSE_MAX_S,
            "max_visual_gap_s": MAX_VISUAL_GAP_S,
            "distinct_setups_per_60s_min": SETUPS_PER_60S_MIN,
            "audio_threshold_dbfs": audio_threshold_dbfs,
            "scene_threshold": scene_threshold,
        },
        "language": {
            "path": LANG_CONFIG.get("path"),
            "language_code": LANG_CONFIG.get("language_code"),
            "language_name": LANG_CONFIG.get("language_name"),
            "chars_per_sec": LANG_CONFIG.get("chars_per_sec"),
            "dangling_words": sorted(LANG_CONFIG.get("dangling_words") or []),
        },
        "notes": notes,
    }


def format_human(report: Dict[str, Any]) -> str:
    lines: List[str] = []
    lines.append("reel-it pacing measurer")
    lang = report.get("language") or {}
    lines.append(
        f"Language config: {lang.get('path') or 'defaults'}"
        + (f" ({lang.get('language_name') or lang.get('language_code')})" if (lang.get("language_name") or lang.get("language_code")) else "")
        + f"  {lang.get('chars_per_sec')} chars/s, "
        f"{len(lang.get('dangling_words') or [])} dangling word(s)"
    )
    lines.append(
        f"Video: {report['video']}  duration={report['duration_s']}s  "
        f"{report['width']}x{report['height']}  fps={report['fps']}  "
        f"audio={report['has_audio']} video={report['has_video']}"
    )
    speech = report["speech_fill_pct"]
    lines.append(
        "Speech/audio fill: "
        + (f"{speech:.1f}% above -30 dBFS" if speech is not None else "UNKNOWN (no audio measurement)")
    )
    script = report.get("script")
    if script:
        lines.append(
            f"Script estimate: {script['estimated_speech_fill_pct']}% speech fill, "
            f"{script['scene_count']} scenes, estimated total {script['estimated_total_s']}s"
        )
        if script["planned_avg_shot_length_s"] is not None:
            lines.append(
                f"Planned shots (script): avg {script['planned_avg_shot_length_s']}s, "
                f"max gap {script['planned_max_visual_gap_s']}s"
            )
    pauses = report["pauses"]
    lines.append(f"Pauses > {PAUSE_REPORT_MIN_S:g}s: {len(pauses) if report['pauses_measured'] else 'UNKNOWN'}")
    for pause in pauses:
        listed = pause.get("listed_in_script")
        listed_text = "unknown" if listed is None else ("listed/designed" if listed else "UNLISTED")
        lines.append(
            f"  pause {pause['start_s']}s-{pause['end_s']}s ({pause['duration_s']}s) [{listed_text}]"
        )
    cuts = report["scene_cuts"]
    lines.append(
        f"Shots (ffmpeg scene>{cuts['scene_threshold']:g}): {cuts['cut_count']} cuts, "
        f"{cuts['shot_count']} shots, avg {report['avg_shot_length_s']}s, "
        f"max visual gap {report['max_visual_gap_s']}s"
    )
    if script:
        lines.append(
            f"Effective visual gap: {report.get('effective_max_visual_gap_s')}s "
            f"(smaller of ffmpeg-cut gap and script-planned gap)"
        )
    if report["distinct_setups_count"] is not None:
        lines.append(
            f"Distinct setups: {report['distinct_setups_count']} "
            f"({', '.join(script['distinct_setups']) if script else ''}), "
            f"{report['setups_per_60s']} per 60s"
        )
    else:
        lines.append("Distinct setups: UNKNOWN (needs --script)")
    stats = report.get("caption_chunk_stats")
    if stats:
        lines.append(
            f"Caption chunks (estimated): {stats['chunk_count']} chunks, "
            f"words/chunk min {stats['words_per_chunk_min']} max {stats['words_per_chunk_max']} "
            f"mean {stats['words_per_chunk_mean']}, min duration {stats['min_chunk_duration_s']}s, "
            f"below 0.7s: {stats['chunks_below_0_7s']}"
        )
    lines.append("Checks:")
    for name, check in report["checks"].items():
        lines.append(f"  {name}: {check['status']} (value={check['value']}, threshold {check['threshold']})")
    lines.append(f"OVERALL: {report['overall']}")
    for note in report["notes"]:
        lines.append(f"note: {note}")
    return "\n".join(lines)


def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(
        prog="pacing.py",
        description="Measure render pacing: speech fill, pauses, shot lengths, setups, caption chunks.",
    )
    parser.add_argument("video", help="rendered video file (.mp4 ...)")
    parser.add_argument(
        "--script",
        default=None,
        help="optional content/<reel>/script.json for planned timings/setups/caption stats",
    )
    parser.add_argument(
        "--language",
        default=None,
        metavar="LANGUAGE.yaml|.json",
        help="language config (chars_per_sec, dangling_words, language_code/name); "
             "defaults to neutral English-friendly values",
    )
    parser.add_argument(
        "--pack",
        default=None,
        metavar="PACK_DIR",
        help="pack directory: reads <PACK_DIR>/language.yaml (ignored when --language is given)",
    )
    parser.add_argument(
        "--json",
        dest="json_out",
        default=None,
        metavar="OUT.json",
        help="also write the full JSON report to this path",
    )
    parser.add_argument(
        "--scene-threshold",
        type=float,
        default=SCENE_THRESHOLD,
        help="ffmpeg scene-detection threshold (default %(default)s)",
    )
    parser.add_argument(
        "--audio-threshold-db",
        type=float,
        default=AUDIO_THRESHOLD_DBFS,
        help="silence noise floor in dBFS (default %(default)s)",
    )
    args = parser.parse_args(argv)

    if not (0.0 < float(args.scene_threshold) < 1.0):
        parser.error("--scene-threshold must be between 0 and 1")

    video = Path(args.video)
    if not video.is_file():
        print(f"error: video not found: {video}", file=sys.stderr)
        return 2
    script_path = Path(args.script) if args.script else None
    if script_path is not None and not script_path.is_file():
        print(f"error: --script not found: {script_path}", file=sys.stderr)
        return 2

    language_path: Optional[Path] = Path(args.language) if args.language else None
    if language_path is None and args.pack:
        language_path = Path(args.pack) / "language.yaml"
        if not language_path.is_file():
            print(f"error: --pack {args.pack} has no language.yaml", file=sys.stderr)
            return 2
    try:
        set_language(load_language_config(language_path) if language_path else None)
    except (OSError, ValueError, json.JSONDecodeError) as exc:
        print(f"error: language config: {exc}", file=sys.stderr)
        return 2

    try:
        report = measure_video(
            video,
            script_path=script_path,
            scene_threshold=float(args.scene_threshold),
            audio_threshold_dbfs=float(args.audio_threshold_db),
        )
    except (RuntimeError, ValueError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    print(format_human(report))

    if args.json_out:
        out_path = Path(args.json_out)
        try:
            if out_path.parent and str(out_path.parent) not in ("", "."):
                out_path.parent.mkdir(parents=True, exist_ok=True)
            out_path.write_text(
                json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
            )
        except OSError as exc:
            print(f"error: could not write --json {out_path}: {exc}", file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
