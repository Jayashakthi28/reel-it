#!/usr/bin/env python3
"""Per-scene word onsets for timing.json (additive v2 field, no re-synthesis).

    cd tools/tts
    uv run word_times.py ../my-project/public/reels/<reel-id>              # write the words field
    uv run word_times.py ../my-project/public/reels/<reel-id> --check      # print offsets, write nothing

Reads : <reel-dir>/timing.json   (v2: scenes.<id>.startSec / durationSec, totalSec; NEVER changed)
        <reel-dir>/dialogue.wav  (the file `audio` names; the already-rendered speech track)
Writes: the same timing.json, with `wordsVersion: 1` at the top level and
        `scenes.<id>.words: [{"t": <absolute seconds>, "w": "<word>"}, ...]` added to every scene.

Why: captions were landing 0.39-1.15 s early because chunk windows are spread by character share. Local
Whisper word timestamps give the real onset of every spoken word on the track.

Rules:
- **No engine, no cache, no .env.** This path calls the TTS engines never, reads no engine-output cache, and
  does not load keys. The only model is the local ASR repo (`defaults.qa.asr_repo`, whisper-large-v3-mlx),
  loaded from the Hugging Face cache with `local_files_only=True`, so it cannot make a hub request either.
- **Additive and idempotent.** `version`, `audio`, `totalSec`, `startSec` and `durationSec` keep their values
  and key order; a re-run rewrites the same `words`/`wordsVersion` field (deterministic ASR at temperature 0).
- A word is assigned to the scene its end falls in (Whisper stretches a segment's first word across the
  preceding pause; its end is still inside the right line), with the onset's scene as the fallback for a
  final word whose end runs into the next pause. `t` is the refined ASR onset: if the raw onset sits on room
  tone it moves to the first 30 ms voiced frame of the word, and no onset is kept before its scene's
  `startSec` (the voice stage placed the speech span there). Words outside every span are dropped.

The same `with_words` function is called by synth.py at the end of a real run, so future reels write this field
themselves; there it is best-effort (the run keeps its timing.json if the ASR weights are not cached).

Contract: the timing.json v2 shape described in docs/architecture.md.
"""
from __future__ import annotations

import argparse
import bisect
import json
import math
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import ttslib  # noqa: E402

WORDS_VERSION = 1
DEFAULT_ASR_REPO = "mlx-community/whisper-large-v3-mlx"
# A word may end this far past its scene's declared span before assignment falls back to the scene that
# contains its onset; ASR stretches a line's last word into the following pause.
SCENE_END_TOL_SEC = 0.35
# Onset refinement: Whisper stretches a segment's first word across the pause before it, so an ASR start
# that lands on room tone is moved to the first 30 ms run above this floor (the dialogue track's room tone
# sits near -35 dBFS; the quietest speech syllables are above -28). Never past the word's own ASR end.
ONSET_FRAME_SEC = 0.01
ONSET_FLOOR_DB = -30.0
ONSET_RUN_FRAMES = 3


class WordTimesError(RuntimeError):
    pass


def cached_repo(repo: str) -> Path | None:
    """Local path of a cached Hugging Face repo, or None. `local_files_only=True` never asks the hub, so the
    backfill cannot download anything even if the repo id is unknown."""
    p = Path(repo)
    if p.exists():
        return p
    try:
        from huggingface_hub import snapshot_download
    except Exception:  # huggingface_hub ships with mlx-whisper; absence is not a network fallback
        return None
    try:
        return Path(snapshot_download(repo, local_files_only=True))
    except Exception:
        return None


def asr_repo(cfg_path: Path | None = None) -> str:
    """The configured local ASR repo. `load_config` reads YAML only: no .env, no engine, no cache."""
    try:
        return str(ttslib.load_config(cfg_path)["defaults"]["qa"]["asr_repo"])
    except Exception:
        return DEFAULT_ASR_REPO


def asr_language(cfg_path: Path | None = None) -> str:
    """The configured language for ASR (`defaults.language.code`, else `defaults.qa.asr_language`)."""
    try:
        return str(ttslib.language_cfg(ttslib.load_config(cfg_path))["asr_language"])
    except Exception:
        return ttslib.DEFAULT_LANGUAGE["code"]


def scene_spans(timing: dict) -> list[dict]:
    """[{"id", "start", "end"}] in playback order, from timing v2 (startSec/durationSec)."""
    rows = []
    for sid, row in (timing.get("scenes") or {}).items():
        row = row or {}
        start = row.get("startSec")
        dur = row.get("durationSec")
        if start is None or dur is None:
            continue
        rows.append({"id": sid, "start": float(start), "end": float(start) + float(dur)})
    rows.sort(key=lambda r: r["start"])
    return rows


def voiced_frame_mask(audio: np.ndarray, sr: int) -> np.ndarray:
    """True where a run of ONSET_RUN_FRAMES 10 ms frames is above ONSET_FLOOR_DB, i.e. a plausible speech
    onset rather than room tone. Deterministic, computed on the cached track only."""
    hop = max(1, int(round(ONSET_FRAME_SEC * sr)))
    n = len(audio) // hop
    if n < ONSET_RUN_FRAMES:
        return np.zeros(0, dtype=bool)
    frames = audio[: n * hop].reshape(n, hop).astype(np.float64)
    db = 20 * np.log10(np.sqrt((frames ** 2).mean(axis=1)) + 1e-12)
    above = db > ONSET_FLOOR_DB
    runs = np.convolve(above.astype(np.int8), np.ones(ONSET_RUN_FRAMES, dtype=np.int8), mode="valid")
    return runs >= ONSET_RUN_FRAMES


def refine_words(words: list[dict], audio: np.ndarray, sr: int) -> list[dict]:
    """Move a word's onset forward to the first voiced frame inside its own ASR span when the ASR start sits
    on room tone. Whisper's first word after a pause is often stretched backwards; its end stays right, so
    the true onset is inside [start, end]. Leaves confident onsets untouched and never crosses the end."""
    good = voiced_frame_mask(audio, sr)
    if good.size == 0:
        return words
    out = []
    for w in words:
        t = float(w["start"])
        e = float(w.get("end") or t)
        if not (0.0 <= t < e):
            out.append(w)
            continue
        i0 = max(0, min(good.size - 1, int(round(t / ONSET_FRAME_SEC))))
        i1 = max(i0 + 1, min(good.size, int(round(e / ONSET_FRAME_SEC))))
        if good[i0:min(good.size, i0 + ONSET_RUN_FRAMES)].any():
            out.append(w)
            continue
        js = np.where(good[i0:i1])[0]
        out.append({**w, "start": round((i0 + int(js[0])) * ONSET_FRAME_SEC, 3)} if js.size else w)
    return out


def assign_words(timing: dict, words: list[dict]) -> tuple[dict[str, list[dict]], dict]:
    """Absolute ASR words -> {scene_id: [{"t", "w"}]}, plus a report.

    A word belongs to the scene its *end* falls in. Whisper stretches the first word of a segment across a
    preceding pause (a 1.8 s `scene` pause makes the word look spoken before the scene starts); its end is
    still inside the scene that actually says it, so assigning by end keeps every word with its own line.
    A word that ends only just inside a scene but began inside the previous one stays with the previous line.
    A scene's first onset is then clamped up to its `startSec`: speech cannot begin before the span the voice
    stage placed it on. `t` is otherwise the (refined) ASR onset."""
    spans = scene_spans(timing)
    if not spans:
        raise WordTimesError("timing.json has no startSec/durationSec: nothing to attach words to")
    starts = [s["start"] for s in spans]
    total = timing.get("totalSec")
    track_end = float(total) if isinstance(total, (int, float)) else spans[-1]["end"]
    out: dict[str, list[dict]] = {s["id"]: [] for s in spans}
    dropped = []
    for w in words:
        token = str(w.get("word") or "").strip()
        t = w.get("start")
        e = w.get("end")
        if not token or not isinstance(t, (int, float)) or not math.isfinite(float(t)):
            continue
        t = float(t)
        e = float(e) if isinstance(e, (int, float)) and math.isfinite(float(e)) else t
        if not ttslib.normalise_ta(token):      # a punctuation-only ASR token has no caption use
            continue
        i = bisect.bisect_right(starts, e) - 1
        if i > 0 and e - spans[i]["start"] < 0.15 and t < spans[i - 1]["end"]:
            i -= 1
        if i >= 0 and e > spans[i]["end"] + SCENE_END_TOL_SEC:
            # a stretched final word: its end runs into the following pause, its onset is still inside
            j = bisect.bisect_right(starts, t) - 1
            if j >= 0 and t < spans[j]["end"] + 1e-6:
                i = j
        if i < 0 or e > track_end or e > spans[i]["end"] + SCENE_END_TOL_SEC:
            dropped.append({"t": round(t, 3), "w": token})
            continue
        out[spans[i]["id"]].append({"t": round(t, 3), "w": token})
    for sid, span in zip(out, spans):
        for w in out[sid]:
            if w["t"] < span["start"]:
                w["t"] = round(span["start"], 3)
        out[sid].sort(key=lambda x: x["t"])
    report = {"scenes": {sid: len(v) for sid, v in out.items()}, "dropped": dropped,
              "dropped_count": len(dropped),
              "first_offsets": {s["id"]: (round(out[s["id"]][0]["t"] - s["start"], 3) if out[s["id"]] else None)
                                for s in spans}}
    return out, report


def timing_with_words(timing: dict, per_scene: dict[str, list[dict]]) -> dict:
    """A NEW timing dict with only `wordsVersion` and `scenes.<id>.words` added. Every existing key keeps its
    value and position (wordsVersion follows totalSec), so the diff is purely additive."""
    out: dict = {}
    for key, value in timing.items():
        if key == "scenes":
            continue
        out[key] = value
        if key == "totalSec":
            out["wordsVersion"] = WORDS_VERSION
    if "wordsVersion" not in out:
        out["wordsVersion"] = WORDS_VERSION
    out["scenes"] = {}
    for sid, row in (timing.get("scenes") or {}).items():
        r = dict(row or {})
        r["words"] = per_scene.get(sid, [])
        out["scenes"][sid] = r
    return out


def with_words(timing: dict, wav: Path, repo: str, log=None, language: str | None = None) -> dict:
    """Transcribe `wav` locally and return timing.json with the words field. Raises WordTimesError instead of
    falling back to a network download: an uncached model means no words, never a hub request."""
    local = cached_repo(repo)
    if local is None:
        raise WordTimesError(f"ASR repo '{repo}' is not cached locally; refusing to fetch it over the network")
    lang = language or asr_language()
    words = refine_words(ttslib.transcribe_words(Path(wav), str(local), lang), *ttslib.read_mono(Path(wav)))
    per_scene, report = assign_words(timing, words)
    if log:
        log(f"words: {sum(report['scenes'].values())} onset(s) over {len(report['scenes'])} scene(s), "
            f"{report['dropped_count']} dropped (outside a speech span), repo {Path(local).name or local}")
    return timing_with_words(timing, per_scene)


def sanity(timing: dict) -> list[dict]:
    """Per scene: startSec, first word onset and its delta; a row is 'poor' above 0.35 s or when a word
    leaves its scene's span (the UI threshold the caption stage should care about)."""
    spans = scene_spans(timing)
    rows = []
    for i, s in enumerate(spans):
        row = (timing.get("scenes") or {}).get(s["id"]) or {}
        words = row.get("words") or []
        first = words[0]["t"] if words else None
        nxt = spans[i + 1]["start"] if i + 1 < len(spans) else None
        crosses = [w["t"] for w in words if (nxt is not None and w["t"] >= nxt) or w["t"] >= s["end"] + 1e-6]
        delta = None if first is None else round(first - s["start"], 3)
        rows.append({"scene": s["id"], "startSec": round(s["start"], 3), "words": len(words),
                     "first_t": first, "delta_sec": delta,
                     "crosses": crosses, "poor": (first is None or abs(delta) > 0.35 or bool(crosses))})
    return rows


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("reel", type=Path, help="reel dir (the voice stage's --out dir)")
    ap.add_argument("--timing", type=Path, help="default: <reel>/timing.json")
    ap.add_argument("--audio", type=Path, help="default: <reel>/<timing.audio>")
    ap.add_argument("--repo", help="local ASR repo id or path (default: defaults.qa.asr_repo)")
    ap.add_argument("--language", help="ASR language code (default: defaults.language.code)")
    ap.add_argument("--check", action="store_true", help="measure and print, do not write timing.json")
    ap.add_argument("--quiet", action="store_true", help="only print the table")
    args = ap.parse_args(argv)

    reel = args.reel.resolve()
    timing_path = args.timing or (reel / "timing.json")
    if not timing_path.exists():
        print(f"word_times: {timing_path} missing", file=sys.stderr)
        return 2
    timing = json.loads(timing_path.read_text(encoding="utf-8"))
    audio = args.audio or (reel / str(timing.get("audio") or "dialogue.wav"))
    if not audio.exists():
        print(f"word_times: {audio} missing", file=sys.stderr)
        return 2
    repo = args.repo or asr_repo()
    language = args.language or asr_language()

    def log(msg: str) -> None:
        if not args.quiet:
            print(msg, file=sys.stderr)

    try:
        updated = with_words(timing, audio, repo, log=log, language=language)
    except WordTimesError as e:
        print(f"word_times: {e}", file=sys.stderr)
        return 3

    if not args.check:
        timing_path.write_text(json.dumps(updated, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        log(f"wrote {timing_path} (wordsVersion {WORDS_VERSION})")

    rows = sanity(updated)
    print(f"{'scene':5s} {'startSec':>9s} {'first_t':>9s} {'delta':>7s} {'words':>5s}  flag")
    poor = 0
    for r in rows:
        flag = "POOR" if r["poor"] else ""
        poor += bool(r["poor"])
        first = "-" if r["first_t"] is None else f"{r['first_t']:.3f}"
        delta = "-" if r["delta_sec"] is None else f"{r['delta_sec']:+.3f}"
        print(f"{r['scene']:5s} {r['startSec']:9.3f} {first:>9s} {delta:>7s} {r['words']:5d}  {flag}"
              + (f" crosses={r['crosses']}" if r["crosses"] else ""))
    print(f"{len(rows)} scene(s), {poor} poor match(es); words written: {not args.check}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
