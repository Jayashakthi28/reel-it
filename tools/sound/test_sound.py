"""Tests for the sound-library builder (no network, no CLAP model needed).

Covers what can be checked offline:
  * the procedural generators are deterministic and audible,
  * every ambience composite is a seamless loop of exactly AMBIENCE_SEC,
  * a full build (candidates + ranking -> master -> encode -> manifest) works with an
    isolated cache and output dir, and every shipped row carries a real licence.

Runnable three ways:
  * pytest:               uv run --with pytest python -m pytest tools/sound/test_sound.py -q
  * plain python:         uv run python tools/sound/test_sound.py      (run from tools/sound)
  * unittest discovery:   uv run python -m unittest discover -s tools/sound -p 'test_sound.py'
"""

from __future__ import annotations

import importlib.util
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

try:
    import pytest
except ImportError:  # pragma: no cover
    pytest = None

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import build  # noqa: E402
import procedural as P  # noqa: E402
import soundlib as SL  # noqa: E402
from cues import AMBIENCE, AMBIENCE_SEC, SFX  # noqa: E402

_spec = importlib.util.spec_from_file_location("make_candidates", HERE / "make_candidates.py")
MC = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(MC)


def _require_ffmpeg():
    if shutil.which("ffmpeg"):
        return
    if pytest is not None:
        pytest.skip("ffmpeg not on PATH")
    raise unittest.SkipTest("ffmpeg not on PATH")


def test_procedural_one_shots_are_deterministic_and_audible():
    import numpy as np

    for cue, fn in P.ONE_SHOTS.items():
        a = fn(3)
        b = fn(3)
        assert a.shape == b.shape and np.allclose(a, b), f"{cue}: not deterministic for a fixed seed"
        assert np.max(np.abs(a)) > 1e-3, f"{cue}: silent"
        assert len(a) / SL.SR <= SFX[cue][1] + 1e-6, f"{cue}: longer than its cue's max length"


def test_ambience_composites_are_seamless_loops():
    import numpy as np

    for cue in AMBIENCE:
        x, comps, desc = MC.amb(cue, 1)
        # amb() returns the finished loop: exactly AMBIENCE_SEC, stereo.
        assert x.shape[0] == int(AMBIENCE_SEC * SL.SR), f"{cue}: {x.shape[0]} samples"
        assert x.shape[1] == 2, f"{cue}: composite must be stereo"
        assert np.max(np.abs(x)) > 1e-3, f"{cue}: silent"
        # The wrap must be no bigger a jump than ordinary signal motion (no click).
        assert SL.loop_step_db(x) < 12.0, f"{cue}: clicky loop wrap ({SL.loop_step_db(x):.1f} dB)"
        assert np.isfinite(SL.loop_seam_db(x)), f"{cue}: seam level unusable"
        assert comps and comps[0]["licence"].startswith("original (reel-it)"), comps
        assert desc


def test_every_candidate_licence_has_a_manifest_label():
    """A shipped row must never carry a raw candidate licence string."""
    assert set(LIC_STRINGS) <= set(build.LIC), set(LIC_STRINGS) - set(build.LIC)


LIC_STRINGS = {MC.ORIGINAL["licence"], "CC0", "Public domain"}


def _mini_cache(root: Path, cues_sfx: dict, cues_amb: dict) -> Path:
    """Write a tiny candidates.json + ranking.json under root/.cache and tiny wavs for each candidate."""
    import numpy as np

    cache = root / ".cache"
    cand = cache / "candidates"
    cand.mkdir(parents=True, exist_ok=True)
    items, ranking = {}, {}
    for cue in cues_amb:
        x = np.random.default_rng(1).standard_normal((int(AMBIENCE_SEC * SL.SR), 2)).astype("float32") * 0.05
        cid, kind = "comp-s1", "ambience"
        SL.write_wav(cand / cue / f"{cid}.wav", x)
        items[f"{cue}/{cid}"] = {"cue": cue, "id": cid, "kind": kind, "wav": f"candidates/{cue}/{cid}.wav",
                                 "source": "test", "licence": MC.ORIGINAL["licence"],
                                 "components": [MC.ORIGINAL]}
        ranking[f"{cue}/{cid}"] = {"clap": 0.5, "pass": True}
    for cue in cues_sfx:
        x = np.zeros(int(0.2 * SL.SR), dtype="float32")
        x[len(x) // 4: len(x) // 2] = 0.8          # a short burst so the trim/peak path has material
        cid, kind = "kenney-test", "sfx"
        SL.write_wav(cand / cue / f"{cid}.wav", x)
        items[f"{cue}/{cid}"] = {"cue": cue, "id": cid, "kind": kind, "wav": f"candidates/{cue}/{cid}.wav",
                                 "source": "test", "licence": "CC0", "components": [{"source": "test",
                                                                                         "licence": "CC0"}]}
        ranking[f"{cue}/{cid}"] = {"clap": 0.5, "pass": True}
    (cand / "candidates.json").write_text(json.dumps(items))
    (cand / "ranking.json").write_text(json.dumps(ranking))
    return cand


def test_build_writes_a_traceable_manifest(tmp_path=None):
    _require_ffmpeg()
    tmp = Path(tmp_path or tempfile.mkdtemp(prefix="sound-test-"))
    try:
        sfx = {"pop": (["a pop"], 0.3)}
        amb = {"room": ["quiet room"]}
        cand = _mini_cache(tmp, sfx, amb)
        out = tmp / "audio"

        saved = (build.CAND, build.AMBIENCE, build.SFX, build.KEEP, build.STEREO_SFX,
                 SL.DECODED, build.CACHE)
        try:
            build.CAND = cand
            build.CACHE = cand.parent
            build.AMBIENCE = amb
            build.SFX = sfx
            build.KEEP = 1
            build.STEREO_SFX = set()
            SL.DECODED = cand.parent / "decoded"
            build.main(["--out", str(out)])
        finally:
            (build.CAND, build.AMBIENCE, build.SFX, build.KEEP, build.STEREO_SFX,
             SL.DECODED, build.CACHE) = saved

        manifest = json.loads((out / "manifest.sfx.json").read_text())
        assert manifest["version"] == 1
        rows = {r["cue"]: r for r in manifest["items"]}
        assert set(rows) == {"pop", "room"}, rows
        for cue, row in rows.items():
            assert (out / row["file"]).is_file(), row
            assert row["licence"] and "VD" not in row["licence"], row
            assert row["sha256"] and row["created"], row
        assert rows["pop"]["kind"] == "sfx" and rows["pop"]["peakDb"] is not None
        assert rows["room"]["kind"] == "ambience" and rows["room"]["loop"] is True
        assert rows["room"]["lufs"] is not None

        # A stale file in the output dirs is removed on the next build; nothing else is touched.
        stale = out / "sfx" / "stale-0.m4a"
        stale.write_bytes(b"x")
        keep = out / "sfx" / "notes.txt"
        keep.write_text("keep me")
        cand_ok = _mini_cache(tmp, {"pop": (["a pop"], 0.3)}, {"room": ["quiet room"]})
        saved = (build.CAND, build.AMBIENCE, build.SFX, build.KEEP, build.STEREO_SFX, SL.DECODED, build.CACHE)
        try:
            build.CAND, build.CACHE = cand_ok, cand_ok.parent
            build.AMBIENCE, build.SFX, build.KEEP, build.STEREO_SFX = {"room": ["quiet room"]}, {"pop": (["a pop"], 0.3)}, 1, set()
            SL.DECODED = cand_ok.parent / "decoded"
            build.main(["--out", str(out)])
        finally:
            (build.CAND, build.AMBIENCE, build.SFX, build.KEEP, build.STEREO_SFX,
             SL.DECODED, build.CACHE) = saved
        assert not stale.exists(), "a stale .m4a should be removed"
        assert keep.exists(), "build.py must only touch its own .m4a files"
    finally:
        if tmp_path is None:
            shutil.rmtree(tmp, ignore_errors=True)


class TestSoundUnittest(unittest.TestCase):
    def test_procedural_one_shots_are_deterministic_and_audible(self):
        test_procedural_one_shots_are_deterministic_and_audible()

    def test_ambience_composites_are_seamless_loops(self):
        test_ambience_composites_are_seamless_loops()

    def test_every_candidate_licence_has_a_manifest_label(self):
        test_every_candidate_licence_has_a_manifest_label()

    def test_build_writes_a_traceable_manifest(self):
        test_build_writes_a_traceable_manifest()


def _main() -> int:
    tests = [test_procedural_one_shots_are_deterministic_and_audible,
             test_ambience_composites_are_seamless_loops,
             test_every_candidate_licence_has_a_manifest_label,
             test_build_writes_a_traceable_manifest]
    failures = 0
    for test in tests:
        try:
            test()
        except unittest.SkipTest as exc:
            print(f"SKIP {test.__name__}: {exc}")
        except Exception as exc:  # noqa: BLE001
            failures += 1
            print(f"FAIL {test.__name__}: {exc!r}")
        else:
            print(f"PASS {test.__name__}")
    print(f"{len(tests) - failures}/{len(tests)} passed")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(_main())
