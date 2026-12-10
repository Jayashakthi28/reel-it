"""Tests for tools/measure/pacing.py.

Synthetic videos are generated with ffmpeg in a temp directory (solid-colour
segments at 10 fps + sine-tone / silence audio), then pacing.py is run on them
as a subprocess and its --json report is asserted on.

Runnable three ways:
  * pytest (preferred):  python3 -m pytest tools/measure/test_pacing.py -q
                         (test functions take pytest's tmp_path fixture)
  * plain python:        python3 tools/measure/test_pacing.py
  * unittest discovery:  python3 -m unittest discover -s tools/measure -p 'test_pacing.py' -v

The plain/unittest paths need no pytest install: each test function creates its
own TemporaryDirectory when called without tmp_path, and a TestCase adapter at
the bottom wraps the same functions for unittest discovery.
"""

from __future__ import annotations

import contextlib
import importlib.util
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

try:  # pytest is optional for the fallback runners
    import pytest
except ImportError:  # pragma: no cover
    pytest = None

HERE = Path(__file__).resolve().parent
PACING = HERE / "pacing.py"

_spec = importlib.util.spec_from_file_location("pacing", PACING)
pacing = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(pacing)


def _require_ffmpeg():
    if shutil.which("ffmpeg") and shutil.which("ffprobe"):
        return
    if pytest is not None:
        pytest.skip("ffmpeg/ffprobe not on PATH")
    raise unittest.SkipTest("ffmpeg/ffprobe not on PATH")


@contextlib.contextmanager
def _workdir(tmp_path=None):
    if tmp_path is not None:
        yield Path(tmp_path)
    else:
        with tempfile.TemporaryDirectory(prefix="pacing-test-") as tmp:
            yield Path(tmp)


def _make_video(path: Path, segments) -> Path:
    """segments: list of (colour, duration_s, 'tone'|'silence')."""
    inputs = []
    chains = []
    links = []
    for i, (colour, duration, kind) in enumerate(segments):
        inputs += ["-f", "lavfi", "-i", f"color=c={colour}:s=160x90:r=10:d={duration:g}"]
        if kind == "tone":
            src = "sine=frequency=440:sample_rate=48000,volume=0.5"
        else:
            src = "anullsrc=channel_layout=mono:sample_rate=48000"
        inputs += ["-f", "lavfi", "-i", src]
        # Each lavfi input restarts timestamps at 0, so trim + reset PTS per
        # segment before concat (feeding raw inputs to concat overlaps them).
        chains.append(f"[{i * 2}:v]trim=end={duration:g},setpts=PTS-STARTPTS[v{i}]")
        chains.append(f"[{i * 2 + 1}:a]atrim=0:{duration:g},asetpts=PTS-STARTPTS[a{i}]")
        links.append(f"[v{i}][a{i}]")
    chains.append("".join(links) + f"concat=n={len(segments)}:v=1:a=1[v][a]")
    filter_complex = ";".join(chains)

    cmd = [
        "ffmpeg", "-y", "-v", "error", *inputs,
        "-filter_complex", filter_complex,
        "-map", "[v]", "-map", "[a]",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-r", "10",
        "-c:a", "aac", "-shortest", str(path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    assert result.returncode == 0, f"synthetic video generation failed:\n{result.stderr[-1000:]}"
    return path


def _make_silent_video_no_audio(path: Path, duration: float = 1.0) -> Path:
    cmd = [
        "ffmpeg", "-y", "-v", "error",
        "-f", "lavfi", "-i", f"color=c=red:s=160x90:r=10:d={duration:g}",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", str(path),
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0, result.stderr[-1000:]
    return path


def _run_pacing(video: Path, tmp: Path, script: Path = None, json_name: str = "report.json",
                extra: list[str] = None, expect: int = 0):
    json_path = tmp / json_name
    cmd = [sys.executable, str(PACING), str(video), "--json", str(json_path)]
    if script is not None:
        cmd += ["--script", str(script)]
    cmd += list(extra or [])
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    assert result.returncode == expect, (
        f"pacing.py exited {result.returncode} (expected {expect})\nstdout:\n{result.stdout}\nstderr:\n{result.stderr}"
    )
    if expect != 0:
        return result, None
    assert json_path.is_file(), "pacing.py did not write the --json report"
    return result, json.loads(json_path.read_text(encoding="utf-8"))


def _write_script(path: Path, scenes) -> Path:
    path.write_text(json.dumps({"id": "synthetic", "version": 1, "scenes": scenes}), encoding="utf-8")
    return path


def _six_word_scene(scene_id, start, background, pause_after_ms=600, pause_class="beat"):
    return {
        "id": scene_id,
        "speaker": "speaker_a",
        "start_sec": start,
        "duration_s": 2,
        "pause_class": pause_class,
        "pause_after_ms": pause_after_ms,
        "text": "one two three four five six",
        "caption": "one two three four five six",
        "visual": {"background": background},
    }


def _pass_video(tmp: Path) -> Path:
    """10 s, continuous tone, hard colour cut every 2 s (5 shots).

    Pure-primary hex colours: ffmpeg scene score is luma-driven, and named
    red->green (luma ~76 -> ~75) would be missed.
    """
    return _make_video(
        tmp / "pass.mp4",
        [
            ("0xff0000", 2, "tone"), ("0x00ff00", 2, "tone"), ("0x0000ff", 2, "tone"),
            ("0xffff00", 2, "tone"), ("0xff00ff", 2, "tone"),
        ],
    )


def _pause_video(tmp: Path) -> Path:
    """10 s, silence 4-6 s, colour cut every 2 s."""
    return _make_video(
        tmp / "pause.mp4",
        [
            ("0xff0000", 2, "tone"), ("0x00ff00", 2, "tone"), ("0x0000ff", 2, "silence"),
            ("0xffff00", 2, "tone"), ("0xff00ff", 2, "tone"),
        ],
    )


# ---------------------------------------------------------------------------
# Tests
# ---------------------------------------------------------------------------
def test_synthetic_audio_and_scene_cuts(tmp_path=None):
    _require_ffmpeg()
    with _workdir(tmp_path) as tmp:
        video = _pass_video(tmp)
        _, report = _run_pacing(video, tmp)

        assert 9.0 <= report["duration_s"] <= 11.0
        # Constant loud tone: (almost) no silence above -30 dBFS.
        assert report["speech_fill_pct"] >= 90.0, report["speech_fill_pct"]
        assert report["pauses"] == []
        # Hard colour changes at 2/4/6/8 s must be found as scene cuts.
        cuts = report["scene_cuts"]["cuts_s"]
        assert len(cuts) >= 3, f"expected >=3 scene cuts, got {cuts}"
        for expected in (2.0, 4.0, 6.0, 8.0):
            assert any(abs(c - expected) < 0.7 for c in cuts), f"no cut near {expected}s in {cuts}"
        assert len(report["shot_lengths"]) >= 4
        assert report["avg_shot_length_s"] < 3.0
        assert report["max_visual_gap_s"] <= 3.0
        assert report["effective_max_visual_gap_s"] <= 3.0
        # No --language/--pack: the neutral defaults are reported, not a hidden constant.
        assert report["language"]["chars_per_sec"] == pacing.DEFAULT_CHARS_PER_SEC
        assert report["language"]["dangling_words"] == []
        assert report["language"]["path"] is None


def test_pass_thresholds_with_script_and_caption_chunks(tmp_path=None):
    _require_ffmpeg()
    with _workdir(tmp_path) as tmp:
        video = _pass_video(tmp)
        scenes = [
            _six_word_scene(f"s{i + 1}", i * 2, f"bg-{i + 1}") for i in range(5)
        ]
        script = _write_script(tmp / "script.json", scenes)
        _, report = _run_pacing(video, tmp, script=script)

        assert report["overall"] == "PASS", report["checks"]
        for name in (
            "speech_fill_pct", "unlisted_pause_gt_1_2s",
            "visual_change_gap", "distinct_setups_per_60s",
        ):
            assert report["checks"][name]["status"] == "PASS", (name, report["checks"][name])

        # 5 distinct backgrounds over ~10 s -> ~30 per 60 s.
        assert report["distinct_setups_count"] == 5
        assert report["setups_per_60s"] >= 4.0
        assert report["script"]["background_counts"] == {
            f"bg-{i + 1}": 1 for i in range(5)
        }

        # Caption chunks: 6 words/scene in 2 s -> [3 words, 3 words] of ~1 s each.
        stats = report["caption_chunk_stats"]
        assert stats is not None
        assert stats["chunk_count"] == 10, stats
        assert stats["words_per_chunk_max"] <= 3
        assert stats["words_per_chunk_min"] >= 1
        assert stats["min_chunk_duration_s"] >= 0.7
        assert stats["chunks_below_0_7s"] == 0


def test_script_listed_vs_unlisted_pause(tmp_path=None):
    _require_ffmpeg()
    with _workdir(tmp_path) as tmp:
        video = _pause_video(tmp)  # silence 4-6 s

        def scenes(pause_after_ms, pause_class):
            return [
                _six_word_scene("s1", 0, "bg-a"),
                _six_word_scene("s2", 2, "bg-b", pause_after_ms=pause_after_ms, pause_class=pause_class),
                _six_word_scene("s3", 6, "bg-c"),
                _six_word_scene("s4", 8, "bg-d"),
            ]

        # Listed: the plan contains a 2 s designed pause right where the audio is silent.
        listed_script = _write_script(tmp / "listed.json", scenes(2000, "dramatic"))
        _, listed_report = _run_pacing(video, tmp, script=listed_script, json_name="listed-report.json")
        long_pauses = [p for p in listed_report["pauses"] if p["duration_s"] > 1.2]
        assert long_pauses, listed_report["pauses"]
        pause = long_pauses[0]
        assert abs(pause["start_s"] - 4.0) < 0.7 and abs(pause["end_s"] - 6.0) < 0.7, pause
        assert pause["listed_in_script"] is True, pause
        assert listed_report["checks"]["unlisted_pause_gt_1_2s"]["status"] == "PASS"
        assert listed_report["distinct_setups_count"] == 4

        # Unlisted: same audio, but the plan only has a 0.6 s beat there.
        unlisted_script = _write_script(tmp / "unlisted.json", scenes(600, "beat"))
        _, unlisted_report = _run_pacing(
            video, tmp, script=unlisted_script, json_name="unlisted-report.json"
        )
        long_pauses = [p for p in unlisted_report["pauses"] if p["duration_s"] > 1.2]
        assert long_pauses, unlisted_report["pauses"]
        assert long_pauses[0]["listed_in_script"] is False, long_pauses[0]
        assert unlisted_report["checks"]["unlisted_pause_gt_1_2s"]["status"] == "FLAG"
        assert unlisted_report["overall"] == "FLAG"


def test_flag_thresholds_integration_and_unit(tmp_path=None):
    _require_ffmpeg()
    with _workdir(tmp_path) as tmp:
        # 6 s single static colour: tone 0-2, silence 2-5, tone 5-6.
        video = _make_video(
            tmp / "flag.mp4",
            [("red", 2, "tone"), ("red", 3, "silence"), ("red", 1, "tone")],
        )
        script = _write_script(
            tmp / "script.json",
            [{
                "id": "s1", "speaker": "speaker_b", "duration_s": 6,
                "pause_class": "beat",
                "text": "one two three four five six",
                "caption": "one two three four five six",
                "visual": {"background": "only-bg"},
            }],
        )
        _, report = _run_pacing(video, tmp, script=script)

        assert report["checks"]["speech_fill_pct"]["status"] == "FLAG"  # ~50% < 85%
        assert report["checks"]["unlisted_pause_gt_1_2s"]["status"] == "FLAG"  # 3 s hole
        assert report["checks"]["visual_change_gap"]["status"] == "FLAG"  # one ~6 s shot
        assert report["overall"] == "FLAG"
        # FLAG never hard-fails: _run_pacing already asserted exit code 0.

        # Pure threshold evaluation (setups FLAG needs a longer runtime than 6 s
        # for a single setup to drop below 4 per 60 s, so test it directly).
        result = pacing.evaluate_checks(90.0, [], 2.0, 2.0)
        assert result["checks"]["distinct_setups_per_60s"]["status"] == "FLAG"
        assert result["overall"] == "FLAG"

        result = pacing.evaluate_checks(90.0, [], 2.0, 4.0)
        assert result["overall"] == "PASS"

        result = pacing.evaluate_checks(None, None, None, None)
        assert result["overall"] == "UNKNOWN"
        assert all(c["status"] == "UNKNOWN" for c in result["checks"].values())


def test_visual_gap_uses_script_plan_when_ffmpeg_misses_cuts(tmp_path=None):
    """Named red<->green cuts are luma-equal, so ffmpeg scene>0.3 sees none;
    the script plan (a new scene every 2 s) still evidences visual change."""
    _require_ffmpeg()
    with _workdir(tmp_path) as tmp:
        video = _make_video(
            tmp / "lumaequal.mp4",
            [("red", 2, "tone"), ("green", 2, "tone"), ("red", 2, "tone"), ("green", 2, "tone")],
        )
        scenes = [_six_word_scene(f"s{i + 1}", i * 2, f"bg-{i + 1}") for i in range(4)]
        script = _write_script(tmp / "script.json", scenes)
        _, report = _run_pacing(video, tmp, script=script)

        assert report["scene_cuts"]["cut_count"] == 0, report["scene_cuts"]
        assert report["max_visual_gap_s"] > 5.0  # ffmpeg-only evidence would FLAG
        assert report["script"]["planned_max_visual_gap_s"] <= 2.5
        assert report["effective_max_visual_gap_s"] <= 2.5
        check = report["checks"]["visual_change_gap"]
        assert check["status"] == "PASS", check
        assert check["ffmpeg_max_gap_s"] > 5.0
        assert check["planned_max_gap_s"] <= 2.5


def test_caption_grouping_rules_unit(tmp_path=None):
    # 1-3 word groups; a one-word orphan is merged into the previous chunk.
    assert pacing.group_caption_words("one two three four five six", dangling=set()) == [
        "one two three", "four five six",
    ]
    assert pacing.group_caption_words("one two three four", dangling=set()) == ["one two three four"]
    # A chunk must not end on a dangling function word of the configured language
    # ("of" is pushed into the next chunk).
    groups = pacing.group_caption_words("alpha beta of gamma delta epsilon",
                                        dangling={"of", "the", "and"})
    assert groups
    assert not groups[0].endswith(" of"), groups
    # Clause punctuation ends a chunk early.
    assert pacing.group_caption_words("one two, three four five", dangling=set())[0] == "one two,"


def test_language_config_changes_the_estimate_and_is_reported(tmp_path=None):
    _require_ffmpeg()
    with _workdir(tmp_path) as tmp:
        video = _make_video(tmp / "lang.mp4", [("0x0000ff", 2, "tone")])
        # No explicit duration: the speech estimate depends on chars_per_sec.
        scene = {"id": "s1", "speaker": "speaker_a", "text": "a" * 60,
                 "caption": "a" * 60, "visual": {"background": "bg"}}
        script = _write_script(tmp / "script.json", [scene])

        _, slow = _run_pacing(video, tmp, script=script, json_name="slow.json")
        lang = tmp / "language.yaml"
        lang.write_text(
            "# example language config\n"
            "language_code: en\n"
            "language_name: English\n"
            "chars_per_sec: 12.0\n"
            "dangling_words: [of, to, and]\n",
            encoding="utf-8",
        )
        _, configured = _run_pacing(video, tmp, script=script, json_name="cfg.json",
                                    extra=["--language", str(lang)])

        assert configured["language"]["path"] == str(lang)
        assert configured["language"]["language_code"] == "en"
        assert configured["language"]["chars_per_sec"] == 12.0
        assert configured["language"]["dangling_words"] == ["and", "of", "to"]
        # 60 chars at 15 chars/s vs 12 chars/s: the configured estimate is longer.
        assert configured["script"]["estimated_total_s"] > slow["script"]["estimated_total_s"]

        # --pack reads <pack>/language.yaml, and a block list parses too.
        pack = tmp / "pack"
        pack.mkdir()
        (pack / "language.yaml").write_text(
            "chars_per_sec: 14\n"
            "dangling_words:\n"
            "  - of\n"
            "  - the\n", encoding="utf-8")
        _, packed = _run_pacing(video, tmp, script=script, json_name="pack.json",
                                extra=["--pack", str(pack)])
        assert packed["language"]["chars_per_sec"] == 14.0
        assert packed["language"]["dangling_words"] == ["of", "the"]

        # A pack's language file is shared with other stages: unknown keys and their nested blocks are
        # ignored, and the four keys this tool reads are still picked up.
        (tmp / "packlang.yaml").write_text(
            "id: some-language\n"
            "language: en-US\n"
            "name: English\n"
            "chars_per_sec: 13\n"
            "dangling_words:\n"
            "  - \"the\"\n"
            "  - \"of\"\n"
            "register_rules:\n"
            "  summary: >\n"
            "    A long prose block this tool must skip.\n"
            "  spoken_rules:\n"
            "    - \"Keep sentences short.\"\n"
            "    - \"Read every line aloud.\"\n"
            "plain_words:\n"
            "  everyday:\n"
            "    - onion\n",
            encoding="utf-8")
        _, shared = _run_pacing(video, tmp, script=script, json_name="shared.json",
                                extra=["--language", str(tmp / "packlang.yaml")])
        assert shared["language"]["chars_per_sec"] == 13.0
        assert shared["language"]["dangling_words"] == ["of", "the"], shared["language"]
        assert shared["language"]["language_code"] == "en-US" and shared["language"]["language_name"] == "English"

        # A bad VALUE is an input error (exit 2), never a silent fallback.

        (tmp / "bad2.yaml").write_text("chars_per_sec: 900\n", encoding="utf-8")
        result, _ = _run_pacing(video, tmp, script=script, json_name="bad2.json",
                                extra=["--language", str(tmp / "bad2.yaml")], expect=2)
        assert "sane range" in result.stderr

        # --pack without a language.yaml is an input error too.
        empty = tmp / "emptypack"
        empty.mkdir()
        result, _ = _run_pacing(video, tmp, script=script, json_name="npack.json",
                                extra=["--pack", str(empty)], expect=2)
        assert "no language.yaml" in result.stderr


def test_json_output_no_audio_and_missing_script(tmp_path=None):
    _require_ffmpeg()
    with _workdir(tmp_path) as tmp:
        video = _make_silent_video_no_audio(tmp / "noaudio.mp4", duration=1.0)
        # --json parent directory does not exist yet: pacing.py must create it.
        json_path = tmp / "nested" / "deep" / "report.json"
        result = subprocess.run(
            [sys.executable, str(PACING), str(video), "--json", str(json_path)],
            capture_output=True, text=True, timeout=120,
        )
        assert result.returncode == 0, result.stderr
        assert json_path.is_file()
        report = json.loads(json_path.read_text(encoding="utf-8"))  # valid JSON

        assert report["has_audio"] is False
        assert report["speech_fill_pct"] is None
        assert report["pauses"] == [] and report["pauses_measured"] is False
        assert report["checks"]["speech_fill_pct"]["status"] == "UNKNOWN"
        assert report["checks"]["unlisted_pause_gt_1_2s"]["status"] == "UNKNOWN"
        assert report["checks"]["distinct_setups_per_60s"]["status"] == "UNKNOWN"
        assert report["overall"] == "UNKNOWN"
        assert report["duration_s"] < 2.0
        assert len(report["shot_lengths"]) == 1

        # Missing --script file: clean input error (exit 2), no traceback crash.
        result = subprocess.run(
            [sys.executable, str(PACING), str(video), "--script", str(tmp / "nope.json")],
            capture_output=True, text=True, timeout=120,
        )
        assert result.returncode == 2
        assert "error" in result.stderr.lower()
        assert "Traceback" not in result.stderr


# ---------------------------------------------------------------------------
# Fallback runners (no pytest needed)
# ---------------------------------------------------------------------------
class TestPacingUnittest(unittest.TestCase):
    """Adapter so `python3 -m unittest discover` runs the same tests."""

    def test_synthetic_audio_and_scene_cuts(self):
        test_synthetic_audio_and_scene_cuts()

    def test_pass_thresholds_with_script_and_caption_chunks(self):
        test_pass_thresholds_with_script_and_caption_chunks()

    def test_script_listed_vs_unlisted_pause(self):
        test_script_listed_vs_unlisted_pause()

    def test_flag_thresholds_integration_and_unit(self):
        test_flag_thresholds_integration_and_unit()

    def test_visual_gap_uses_script_plan_when_ffmpeg_misses_cuts(self):
        test_visual_gap_uses_script_plan_when_ffmpeg_misses_cuts()

    def test_caption_grouping_rules_unit(self):
        test_caption_grouping_rules_unit()

    def test_language_config_changes_the_estimate_and_is_reported(self):
        test_language_config_changes_the_estimate_and_is_reported()

    def test_json_output_no_audio_and_missing_script(self):
        test_json_output_no_audio_and_missing_script()


def _main() -> int:
    tests = [
        test_caption_grouping_rules_unit,
        test_language_config_changes_the_estimate_and_is_reported,
        test_visual_gap_uses_script_plan_when_ffmpeg_misses_cuts,
        test_synthetic_audio_and_scene_cuts,
        test_pass_thresholds_with_script_and_caption_chunks,
        test_script_listed_vs_unlisted_pause,
        test_flag_thresholds_integration_and_unit,
        test_json_output_no_audio_and_missing_script,
    ]
    failures = 0
    for test in tests:
        try:
            test()
        except unittest.SkipTest as exc:
            print(f"SKIP {test.__name__}: {exc}")
        except Exception as exc:  # noqa: BLE001 - standalone runner reports all failures
            failures += 1
            print(f"FAIL {test.__name__}: {exc!r}")
        else:
            print(f"PASS {test.__name__}")
    print(f"{len(tests) - failures}/{len(tests)} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(_main())
