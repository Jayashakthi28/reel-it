"""Voice-stage tests that need no model, no network and no money.

    cd tools/tts && uv run python tests/test_pipeline.py        # or: uv run --with pytest pytest tests/ -q

Unit tests cover tags, redaction, .env parsing, config inheritance, the example preset (voice ids/models,
no TODO placeholders), build_jobs rules (caption/unknown/over-long tags and direction, pause clamp, tags
per engine), build_jobs v0.4 fields (mode, pause_class, breath, direction_en precedence, kept edges sized
by the smallest designed pause around a clip, incl. the mixed-class comma->beat pair and every adjacent
pair of a generated 22-scene part), the format block (serial-narrated loudness/room tone), pause classes +
role defaults (scene_mode), cache-key stability (incl. the pre-narration payload for plain items), the
room-tone generator, the Gemini worker's narration builders/timeline and its `chars` rule (worker-added
<breath>/<long pause> count), alignment helpers and mixing, and the narration mix (mix.py: beat-placed cue
plan, config levels within 0.5 dB, the -14 LUFS / -1 dBTP master, and the rule that only an explicit
--qa/--work qa.json is trusted).
Cut safety is unit-tested too: margins/energy-minimum placement, the refusal to cut where words run
together, never cutting through a merged ASR token, the 8 ms edge fades and the clip gate.
End-to-end tests drive synth.py with tests/fake_dialogue (a stub worker that returns sine-tone "speech")
to exercise dialogue mode with segments=null (energy-split alignment), engine segments, the single-line
fallback when no alignment works, single-line mode, mixed engines, negative pause_after_ms overlap,
timing.json v2, loudness, the cache (including free cached chars vs the budget), the budget guard (which
must not delete an earlier reel), and serial-narrated v0.4 (ONE request per part, exact designed pauses
incl. 1.8 s scene, the measured signed pause error, room tone, -14 LUFS, one-part cache hit, and a failed
part exiting 1 without any per-scene request unless --allow-single-line-fallback). --dry-run is tested for
the 22-scene plan, no key and no writes. It adds: the clip gate failing a build that chopped an onset, the
same-speaker/same-take seam keeping the take's own gap (and a designed dramatic pause still honoured), the
`natural` default profile with no atempo, the two-sided pacing gate (rushed fails), and the per-model quota
fallback.
Outputs go to renders/voice-work/test-v2/fake/ (gitignored).
"""

from __future__ import annotations

import copy
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
import soundfile as sf
import yaml

HERE = Path(__file__).resolve().parent
TTS = HERE.parent
sys.path.insert(0, str(TTS))
import mix  # noqa: E402
import ttslib  # noqa: E402

OUT = ttslib.REPO / "renders" / "voice-work" / "test-v2" / "fake"
FAKE_SECRET = "fake-secret-value-1234567890"


# ----------------------------------------------------------------------------- unit

def test_tags():
    s = "Wait [laughs], right [clears throat] then!"
    assert ttslib.strip_tags(s) == "Wait, right then!", ttslib.strip_tags(s)
    assert ttslib.find_tags(s) == ["[laughs]", "[clears throat]"]
    assert ttslib.cer("Wait right", "Wait [laughs] right") == 0.0
    assert ttslib.text_for_engine(s, {"tags": True}) == s
    assert "[" not in ttslib.text_for_engine(s, {"tags": False})
    assert ttslib.plain_len(s) == len("Wait, right then!")


def test_spoken_word_count_is_script_agnostic():
    """The pacing count must work in any script: letters and digits only, never punctuation or tags."""
    assert ttslib.spoken_word_count("Hello, world! [laughs] 42 — ok") == 4
    assert ttslib.spoken_word_count("  …  ") == 0
    assert ttslib.spoken_word_count("") == 0
    # non-Latin scripts count too (a pack may use any language)
    assert ttslib.spoken_word_count("नमस्ते दुनिया") == 2
    assert ttslib.spoken_word_count("こんにちは 世界") == 2


def test_redact_and_dotenv():
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / ".env"
        p.write_text("# c\nexport ALPHA_API_KEY='abcdef123456'\nBETA=\"xyz98765\"\nGAMMA=plain # note\nbad line\n")
        vals = ttslib.load_dotenv(p)
    assert vals == {"ALPHA_API_KEY": "abcdef123456", "BETA": "xyz98765", "GAMMA": "plain"}, vals
    line = "key abcdef123456 and xi-api-key: zzz111 url https://x/y?key=AIzaSyA1234567890abcdefghijk&b=1 Bearer qwertyuiop12"
    r = ttslib.redact(line)
    assert "abcdef123456" not in r and "zzz111" not in r and "AIzaSy" not in r and "qwertyuiop12" not in r, r
    assert "tokens: 812" in ttslib.redact("tokens: 812")  # ordinary stats survive


def test_config_inheritance():
    """The example preset inherits defaults/engines from voices.yaml and replaces the cast whole."""
    base = ttslib.load_config()
    assert {"speaker_a", "speaker_b"} <= set(base["voices"]), base["voices"]
    example = ttslib.load_config(TTS / "voices.example.yaml")
    assert example["defaults"]["loudness_lufs"] == -16, "the example inherits defaults from voices.yaml"
    assert "svara" in example["engines"], "engines are inherited too"
    for spk in ("speaker_a", "speaker_b"):
        assert example["voices"][spk]["engine"] == "gemini"
        assert example["voices"][spk]["params"].get("speaker_name"), example["voices"][spk]
    g = ttslib.engine_cfg(example, "gemini")
    assert g["dialogue"] and g["tags"] and ttslib.is_cloud(g)
    assert not ttslib.engine_cfg(example, "svara")["dialogue"]


def test_language_config_drives_asr_and_prompts():
    """One place decides the language: ASR, worker prompts and vendor params all read defaults.language."""
    c = ttslib.load_config()
    lang = ttslib.language_cfg(c)
    assert lang["code"] == "en" and lang["name"] == "English" and lang["asr_language"] == "en"
    # a pack may override both, and a different ASR language from the TTS language
    c2 = copy.deepcopy(c)
    c2["defaults"]["language"] = {"code": "hi", "name": "Hindi"}
    c2["defaults"]["qa"]["asr_language"] = "hi"
    assert ttslib.language_cfg(c2)["asr_language"] == "hi"
    # the model block that enters the cache key carries the language...
    m = ttslib.model_with_language({"model": "m"}, c2)
    assert m["language_code"] == "hi" and m["language_name"] == "Hindi"
    # ...and a pack that pins its own language_code keeps it
    assert ttslib.model_with_language({"model": "m", "language_code": "ar"}, c2)["language_code"] == "ar"


def test_example_preset_and_engines_are_complete():
    """Every engine resolves for both roles (no TODO placeholders), and the example cast is a library voice."""
    for name in ("voices.yaml", "voices.example.yaml"):
        assert "TODO-" not in (TTS / name).read_text(), f"{name} still has a TODO- placeholder"
    ex = ttslib.load_config(TTS / "voices.example.yaml")
    for spk in ("speaker_a", "speaker_b"):
        for emotion, pace in (("warm", "normal"), ("teasing", "brisk")):
            eng, params, _ = ttslib.resolve_voice(ex, spk, emotion, pace)
            assert eng in ex["engines"] and params, (spk, emotion, pace)
            assert "TODO" not in json.dumps(params, ensure_ascii=False), (spk, emotion, pace)
    a = ttslib.resolve_voice(ex, "speaker_a", "teasing", "brisk")[1]
    b = ttslib.resolve_voice(ex, "speaker_b", "warm", "normal")[1]
    # the style annotation is persona; style; mood; pace_style; direction, one part per table
    assert a["voice"] and a["speaker_name"] and a["mood"] == "teasing, amused" and a["pace_style"] == "brisk, quick"
    assert b["voice"] != a["voice"], "two characters must not share one voice"
    assert "pace_style" not in b, "pace normal adds no words"
    eg = ttslib.engine_cfg(ex, "gemini")
    assert eg["model"]["model"] == "gemini-3.8-flash-tts" and eg["model"]["api"] == "interactions"
    assert eg["model"]["quota_per_day"] == 10, "the worker tracks quota per model (free tier: 10/day/model)"
    assert eg["fallback_model"] == "gemini-3.8-flash-lite-tts"
    assert eg["timeout_sec"] == 1500, "job kill switch must outlast two 600 s attempts"
    assert eg["dialogue"] and eg["model"]["estimate_segments"] is True
    # an engine that is registered carries the keys run_engine needs
    for name in ("gemini", "elevenlabs", "sarvam", "svara", "parler", "indicf5"):
        e = ttslib.engine_cfg(ex, name)
        assert e["project"].startswith("engines/"), (name, e["project"])
    # exactly one engine in the starter cast -> dialogue mode is possible
    assert {ttslib.resolve_voice(ex, s, "warm", "normal")[0] for s in ("speaker_a", "speaker_b")} == {"gemini"}


def test_energy_split_exact():
    sr = 16000
    t = lambda sec: np.sin(np.arange(int(sr * sec)) * 0.2).astype(np.float32) * 0.3  # noqa: E731
    z = lambda sec: np.zeros(int(sr * sec), np.float32)  # noqa: E731
    a = np.concatenate([z(0.2), t(1.0), z(0.1), t(0.5), z(0.5), t(1.0), z(0.3), t(0.8), z(0.2)])
    cuts = ttslib.cuts_from_energy(a, sr, 3)
    assert len(cuts) == 2, cuts                 # exactly N-1 cut points ...
    assert abs(cuts[0] - 2.05) < 0.03 and abs(cuts[1] - 3.45) < 0.03, cuts  # ... at the two largest gaps
    assert ttslib.cuts_from_energy(a, sr, 6) is None  # not enough gaps -> alignment fails


def test_cuts_from_words():
    sr = 16000
    audio = np.full(sr * 4, 0.1, np.float32)
    audio[int(1.9 * sr): int(2.1 * sr)] = 0.0
    turns = ["In this very town", "I am the richest man"]
    words = [{"word": "In", "start": 0.1, "end": 0.6}, {"word": "this", "start": 0.6, "end": 1.2},
             {"word": "town", "start": 1.2, "end": 1.9}, {"word": "I", "start": 2.1, "end": 3.0},
             {"word": "man", "start": 3.0, "end": 3.8}]
    cuts = ttslib.cuts_from_words(words, turns, audio, sr)
    assert len(cuts) == 1 and 1.9 <= cuts[0] <= 2.1, cuts
    words[2]["word"] = "towne"  # ASR error at the boundary still aligns
    assert 1.85 <= ttslib.cuts_from_words(words, turns, audio, sr)[0] <= 2.15


def test_mix_overlap_never_truncates():
    sr = 1000
    a, b = np.ones(500, np.float32), np.ones(400, np.float32)
    m = ttslib.mix([(0.0, a), (0.3, b)], sr)
    assert len(m) >= 701 and m[350] == 2.0 and m[100] == 1.0 and m[650] == 1.0


def test_segments_cuts():
    segs = [{"scene_id": "a", "start": 0.1, "end": 1.0}, {"scene_id": "b", "start": 1.4, "end": 2.0}]
    assert ttslib.cuts_from_segments(segs, ["a", "b"], 2.2) == [1.2]
    assert ttslib.cuts_from_segments([{"scene_id": "a", "start": None, "end": None}, segs[1]], ["a", "b"], 2.2) is None


def test_build_jobs_v03_rules():
    """Rules that live in build_jobs: captions never carry tags, unknown tags and over-long direction and
    out-of-range pause are reported, tags reach tag engines only, direction reaches params."""
    import contextlib
    import io

    import synth

    script = {"scenes": [
        {"id": "s1", "speaker": "speaker_a", "text": "Oh [laughs] really [coughs] fine", "pause_after_ms": -500,
         "caption": "Oh [laughs] fine", "delivery": {"direction": "x" * 130}},
        {"id": "s2", "speaker": "speaker_b", "text": "  "},  # voiced but empty -> bad input
    ]}
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        jobs, problems = synth.build_jobs(ttslib.load_config(TTS / "voices.example.yaml"), script)
    log = err.getvalue()
    assert "caption contains a [tag]" in log, log
    assert "tags outside the contract list" in log and "[coughs]" in log, log
    assert "delivery.direction longer than 120 chars" in log, log
    assert "pause_after_ms -500 < -350" in log, log
    assert problems == ["scene s2: speaker 'speaker_b' but empty text"], problems
    j = jobs[0]
    assert j["text_engine"] == "Oh [laughs] really [coughs] fine"   # gemini has tags: true
    assert j["text_plain"] == "Oh really fine" and "[" not in j["text_plain"]
    assert j["params"]["direction"] == "x" * 130 and j["params"]["voice"]
    assert j["keep_ms"] is None, "comic keeps the 80 ms default from defaults.keep_silence_ms"
    # the older `text_ta` spelling is still read
    with contextlib.redirect_stderr(io.StringIO()):
        legacy, _ = synth.build_jobs(ttslib.load_config(TTS / "voices.example.yaml"),
                                     {"scenes": [{"id": "s1", "speaker": "speaker_a", "text_ta": "Old field name."}]})
    assert legacy[0]["text_plain"] == "Old field name."
    # the same line on an engine without tags: true loses every bracket tag before it is sent
    cfg = ttslib.load_config()
    cfg["voices"]["speaker_a"] = {**cfg["voices"]["speaker_a"], "engine": "sarvam",
                                  "params": {"model": "bulbul:v3", "speaker": "s", "language_code": "en-IN"}}
    with contextlib.redirect_stderr(io.StringIO()):
        jobs, _ = synth.build_jobs(cfg, script)
    assert "[" not in jobs[0]["text_engine"], jobs[0]["text_engine"]


# ----------------------------------------------------------------------------- v0.4 narration (unit)

def test_gemini_worker_chars_counts_added_tags():
    """`chars` is counted on the directed text, so the angle tags the worker adds count: <breath> +6,
    <long pause> +9 (the tag words, with brackets/spaces normalised away)."""
    w = _gemini_worker()
    assert w.norm_len("<breath>") == len("breath") == 6
    assert w.norm_len("<long pause>") == len("longpause") == 9
    p = {"voice": "Charon", "speaker_name": "Speaker A"}
    plain = {"id": "x", "text": "Dad never said a word.", "params": p}
    base = w.directed_chars(plain, "angle")
    assert base == w.norm_len(w.directed_text(plain, plain, "angle"))
    assert w.directed_chars({**plain, "breath": True}, "angle") == base + 6
    assert w.directed_chars({**plain, "pause_class": "dramatic", "pause_tags": True}, "angle") == base + 9
    # beat never earns a pause tag, so it never changes chars
    assert w.directed_chars({**plain, "pause_class": "beat", "pause_tags": True}, "angle") == base
    # dialogue items: the added tags count per turn
    turns = [{"scene_id": "s1", "text": "Dad never said a word.", "params": p, "breath": True,
              "pause_class": "scene"},
             {"scene_id": "s2", "text": "Fine.", "params": {**p, "speaker_name": "Speaker B",
                                                            "voice": "Kore"}}]
    item = {"id": "d", "turns": turns, "pause_tags": True}
    assert w.directed_chars(item, "angle") == w.norm_len("<breath> " + turns[0]["text"] + " <long pause>") \
        + w.norm_len(turns[1]["text"])


def test_gemini_worker_language_and_filler_are_config():
    """The prompt names the language from the job model, and a pack can replace a filler vocalisation."""
    w = _gemini_worker()
    w.LANGUAGE_NAME = "Hindi"
    try:
        body, _ = w.build_generate_content({"id": "x", "text": "ok", "params": {"voice": "Charon"}}, "square")
        prompt = body["contents"][0]["parts"][0]["text"]
        assert prompt.startswith("Read the following Hindi line aloud"), prompt
        w.LANGUAGE_NAME = ""
        body, _ = w.build_generate_content({"id": "x", "text": "ok", "params": {"voice": "Charon"}}, "square")
        assert body["contents"][0]["parts"][0]["text"] == "ok", "no language name -> no language word"
        # the default filler is free of any particular language
        assert w.convert_tags("well [hmm] ok", "angle") == "well <short pause> mmm… ok"
        w.FILLERS = {"hmm": "hmm"}
        assert w.convert_tags("well [hmm] ok", "angle") == "well hmm ok"
    finally:
        w.LANGUAGE_NAME = ""
        w.FILLERS = {}


def test_format_config_v04():
    """meta.format picks the loudness/pause/room-tone overrides; comic keeps the default."""
    import types

    import synth

    c = ttslib.load_config()
    f = ttslib.format_entry(c, "serial-narrated")
    assert f["loudness_lufs"] == -14 and f["true_peak_db"] == -1.0
    assert f["dialogue_max_chars"] == 1800 and f["room_tone"]["enabled"] is True
    assert ttslib.pause_class_ms(c) == {"comma": 250, "beat": 600, "dramatic": 1200, "scene": 1800}

    cfg, fmt = synth.resolve_config(types.SimpleNamespace(voices=None), {"meta": {"format": "serial-narrated"}})
    assert fmt == "serial-narrated" and cfg["voices"]["speaker_a"]["engine"] == "gemini"
    assert (cfg["defaults"]["loudness_lufs"], cfg["defaults"]["true_peak_db"]) == (-14, -1.0)
    assert cfg["format"]["dialogue_max_chars"] == 1800
    assert ttslib.engine_cfg(cfg, "gemini")["dialogue"]  # still YAML, not code

    cfg, fmt = synth.resolve_config(types.SimpleNamespace(voices=None), {"meta": {}})
    assert fmt == "comic" and cfg["voices"]["speaker_a"]["engine"] == "gemini"
    assert (cfg["defaults"]["loudness_lufs"], cfg["defaults"]["true_peak_db"]) == (-16, -1.5)
    assert "format" not in cfg
    # unknown format reads as comic
    cfg, fmt = synth.resolve_config(types.SimpleNamespace(voices=None), {"meta": {"format": "bogus"}})
    assert fmt == "bogus" and "format" not in cfg and cfg["voices"]["speaker_a"]["engine"] == "gemini"


def test_pause_classes_and_roles():
    """Pause classes are config; a scene with no `mode` gets its ROLE's default mode in a designed format."""
    c = ttslib.load_config()
    assert ttslib.pause_ms_for({"pause_class": "scene"}, c) == 1800
    assert ttslib.pause_ms_for({"pause_class": "dramatic", "pause_after_ms": 250}, c) == 250
    assert ttslib.pause_ms_for({"pause_class": "nope"}, c) == 0 and ttslib.pause_ms_for({}, c) == 0
    assert ttslib.scene_mode({"speaker": "speaker_b"}, "serial-narrated", c) == "dialogue"
    assert ttslib.scene_mode({"speaker": "speaker_a"}, "serial-narrated", c) == "narration"
    assert ttslib.scene_mode({"speaker": "speaker_a"}, "comic", c) == "dialogue"
    assert ttslib.scene_mode({"speaker": "speaker_a", "mode": "dialogue"}, "serial-narrated", c) == "dialogue"
    assert ttslib.scene_mode({"speaker": "none"}, "serial-narrated", c) is None
    # an unlisted role is narration in a designed format, dialogue anywhere else
    assert ttslib.scene_mode({"speaker": "extra"}, "serial-narrated", c) == "narration"
    assert ttslib.scene_mode({"speaker": "extra"}, "comic", c) == "dialogue"
    # a pack can flip a role's default
    c2 = copy.deepcopy(c)
    c2["defaults"]["roles"]["speaker_a"] = {"default_mode": "dialogue"}
    assert ttslib.scene_mode({"speaker": "speaker_a"}, "serial-narrated", c2) == "dialogue"


def test_ends_sentence():
    """A sentence continues after , : - or nothing; it ends after . ? ! … ; (tags ignored)."""
    for t in ("One line.", "A question?", "Hey!", "Two…", "First half;", "Fine [laughs].", 'Done."'):
        assert ttslib.ends_sentence(t), t
    for t in ("I nodded,", "Like this:", "He said -", "unfinished", "Fine [laughs],"):
        assert not ttslib.ends_sentence(t), t


def test_build_jobs_v04_fields():
    import types

    import synth

    script = {"meta": {"format": "serial-narrated", "pace_profile": "story-slow"}, "scenes": [
        {"id": "s1", "speaker": "speaker_a", "pause_class": "dramatic", "breath_before": True,
         "direction_en": "quiet, as if remembering", "delivery": {"direction": "loud", "emotion": "calm"},
         "text": "The biggest bull in this whole town."},
        {"id": "s2", "speaker": "speaker_b", "pause_after_ms": 300, "text": "Really, are you sure?"},
    ]}
    cfg, _ = synth.resolve_config(types.SimpleNamespace(voices=TTS / "voices.example.yaml"), script)
    jobs, problems = synth.build_jobs(cfg, script)
    assert problems == []
    a, b = jobs
    assert (a["mode"], a["pause_class"], a["pause_ms"], a["breath"]) == ("narration", "dramatic", 1200, True)
    assert a["params"]["direction"] == "quiet, as if remembering"  # direction_en wins over delivery.direction
    # kept edges come from the smallest designed pause around the clip: s1 dramatic 1200 against s2's explicit
    # 300 -> 300 // 3
    assert a["keep_ms"] == 100
    assert (b["mode"], b["pause_class"], b["pause_ms"]) == ("dialogue", None, 300) and b["pause_explicit"]
    assert b["keep_ms"] == 100, "the last clip's head still sits in its predecessor's 300 ms break"
    comma = {"meta": {"format": "serial-narrated", "pace_profile": "story-slow"},
             "scenes": [{"id": "c1", "speaker": "speaker_a", "pause_class": "comma", "text": "Fine."}]}
    cj, _ = synth.build_jobs(cfg, comma)
    assert cj[0]["keep_ms"] == 83, "250 // 3: a lone comma clip keeps 83 ms per edge"


def test_keep_edges_share_the_gap():
    """A clip's kept tail and the next clip's kept head sit in ONE designed gap, so every kept edge touching a
    gap is sized from the smaller pause (sizing each scene by its own pause can overfill the gap)."""
    import types

    import synth

    def jobs_for(classes):
        script = {"meta": {"format": "serial-narrated", "pace_profile": "story-slow"},
                  "scenes": [{"id": sid, "speaker": "speaker_a", "pause_class": pc, "text": "Fine."}
                             for sid, pc in classes]}
        cfg, fmt = synth.resolve_config(types.SimpleNamespace(voices=None), script)
        assert fmt == "serial-narrated"
        jobs, _ = synth.build_jobs(cfg, script)
        return {j["id"]: j for j in jobs}

    # the per-class table, each class as a same-class pair so the neighbour is the same pause
    for pc, want in (("comma", 83), ("beat", 200), ("dramatic", 240), ("scene", 240)):
        got = [j["keep_ms"] for j in jobs_for([("a", pc), ("b", pc)]).values()]
        assert got == [want, want], (pc, got)

    # the adjacent mixed-class case: s2 comma 250 then s3 beat 600. Sizing each side by its own pause kept
    # 83 + 200 = 283 ms of edge audio inside the 250 ms break; both sides now take the comma's 83 ms.
    mixed = jobs_for([("s1", "comma"), ("s2", "comma"), ("s3", "beat"), ("s4", "comma")])
    assert (mixed["s2"]["keep_ms"], mixed["s3"]["keep_ms"]) == (83, 83), \
        (mixed["s2"]["keep_ms"], mixed["s3"]["keep_ms"])
    assert mixed["s2"]["keep_ms"] + mixed["s3"]["keep_ms"] == 166 < mixed["s2"]["pause_ms"] == 250

    # and the mirror case a one-sided formula misses: a clip's HEAD sits in the PREVIOUS gap
    mirror = jobs_for([("s5", "comma"), ("s6", "beat"), ("s7", "beat")])
    assert (mirror["s5"]["keep_ms"], mirror["s6"]["keep_ms"]) == (83, 83), \
        (mirror["s5"]["keep_ms"], mirror["s6"]["keep_ms"])
    assert mirror["s5"]["keep_ms"] + mirror["s6"]["keep_ms"] == 166 < mirror["s5"]["pause_ms"] == 250


def test_keep_edges_inside_every_gap_long_part():
    """A generated 22-scene part: for every adjacent voiced pair, kept tail + kept head stays inside the
    designed break between them."""
    import types

    import synth

    script = v04_dry_script()
    script = {**script, "meta": {**(script.get("meta") or {}), "pace_profile": "story-slow"}}
    cfg, fmt = synth.resolve_config(types.SimpleNamespace(voices=None), script)
    assert fmt == "serial-narrated"
    jobs, problems = synth.build_jobs(cfg, script)
    assert not problems, problems
    by_id = {j["id"]: j for j in jobs}
    voiced = [sc["id"] for sc in script["scenes"] if sc["id"] in by_id]
    assert len(voiced) == 22, voiced
    for a, b in zip(voiced, voiced[1:]):
        gap = by_id[a]["pause_ms"]
        edges = by_id[a]["keep_ms"] + by_id[b]["keep_ms"]
        assert edges < gap, (a, b, edges, gap)
    # the pair a one-sided rule missed: s5 comma (250 ms) -> s6 beat (600 ms)
    assert (by_id["s5"]["keep_ms"], by_id["s6"]["keep_ms"]) == (83, 83), \
        (by_id["s5"]["keep_ms"], by_id["s6"]["keep_ms"])


def test_cache_key_tracks_audio_only():
    """Designed pauses are post-processed by synth, so they must not invalidate a paid take; breath must."""
    model = {"model": "m"}
    base = {"text": "Oh fine", "params": {}, "pause_class": "beat", "pause_ms": 600, "mode": "narration"}
    k1 = ttslib.cache_key("e", model, base)
    assert ttslib.cache_key("e", model, {**base, "pause_class": "dramatic", "pause_ms": 1200}) == k1
    assert ttslib.cache_key("e", model, {**base, "mode": "dialogue"}) == k1
    assert ttslib.cache_key("e", model, {**base, "breath": True}) != k1
    kt1 = ttslib.cache_key("e", model, {"pause_tags": True, "pause_class": "beat", "text": "x", "params": {}})
    kt2 = ttslib.cache_key("e", model, {"pause_tags": True, "pause_class": "scene", "text": "x", "params": {}})
    assert kt1 != kt2, "with pause_tags on, the class reaches the vendor and must re-key"
    turns = [{"scene_id": "s1", "text": "x", "params": {}, "pause_class": "beat", "pause_ms": 600}]
    a = ttslib.cache_key("e", model, {"turns": turns})
    b = ttslib.cache_key("e", model, {"turns": [{**turns[0], "pause_class": "scene", "pause_ms": 1800}]})
    assert a == b, "a turn's designed pause is inserted by synth, not the engine"


def test_room_tone_deterministic():
    cfg = {"target_lufs": -48.0, "seed": 7, "cutoff_hz": 500, "fade_in_sec": 0.5, "fade_out_sec": 0.8}
    a, ra = ttslib.room_tone_bed(3.0, 48000, cfg)
    b, rb = ttslib.room_tone_bed(3.0, 48000, cfg)
    assert np.array_equal(a, b) and ra == rb, "room tone must be deterministic for a seed"
    assert np.count_nonzero(a) > 0.5 * len(a), "room tone must never be a digital zero"
    assert abs(ra["landed_lufs"] - (-48.0)) < 0.5, ra
    spec = np.abs(np.fft.rfft(a))
    f = np.fft.rfftfreq(len(a), 1 / 48000)
    assert spec[f > 1200].max() < spec[(f > 100) & (f < 400)].max() * 0.05, "500 Hz low-pass"


def _gemini_worker():
    import importlib.util
    import types

    if "httpx" not in sys.modules:  # the main env has no httpx; the worker only needs the symbol
        stub = types.ModuleType("httpx")
        stub.Client = object
        stub.TransportError = type("TransportError", (Exception,), {})
        sys.modules["httpx"] = stub
    path = TTS / "engines" / "gemini" / "worker.py"
    spec = importlib.util.spec_from_file_location("gemini_worker_under_test", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_gemini_worker_narration_fields():
    w = _gemini_worker()
    p = {"voice": "Charon", "speaker_name": "Speaker A", "style": "warm, weathered",
         "mood": "teasing, amused", "pace_style": "brisk, quick", "direction": "quiet"}
    item = {"id": "x", "text": "Oh fine [laughs]", "params": p, "breath": True, "pause_class": "dramatic",
            "pause_tags": True, "mode": "narration"}
    body, n = w.build_interactions("gemini-3.8-flash-lite-tts", item, "angle")
    txt = body["input"][0]["content"][0]["text"]
    assert n == 1 and txt.startswith("<breath> ") and txt.endswith(" <long pause>"), txt
    assert "<laugh>" in txt and "[laughs]" not in txt
    ann = body["input"][0]["content"][0]["annotations"][0]["style"]
    assert ann == "warm, weathered; teasing, amused; brisk, quick; quiet", ann
    # pause_tags off (the default): the assembler owns the silence, so nothing doubles
    item["pause_tags"] = False
    body, _ = w.build_interactions("gemini-3.8-flash-lite-tts", item, "angle")
    assert "<long pause>" not in body["input"][0]["content"][0]["text"]
    # beat gets no tag even when pause_tags is on
    item.update(pause_tags=True, pause_class="beat")
    body, _ = w.build_interactions("gemini-3.8-flash-lite-tts", item, "angle")
    assert "<long pause>" not in body["input"][0]["content"][0]["text"]
    # dialogue turns: breath and pause_class are per turn; scene prompt stays on the first turn only
    turns = [{"scene_id": "s1", "text": "Oh", "params": p, "breath": True, "pause_class": "scene"},
             {"scene_id": "s2", "text": "Fine", "params": {**p, "speaker_name": "Speaker B", "voice": "Kore"}}]
    body, n = w.build_interactions("gemini-3.8-flash-lite-tts",
                                   {"id": "d", "turns": turns, "pause_tags": True,
                                    "dialogue_params": {"scene_prompt": "two neighbours"}}, "angle")
    c0, c1 = body["input"][0]["content"]
    assert n == 2 and c0["text"].startswith("<breath>") and c0["text"].endswith("<long pause>")
    assert "<breath>" not in c1["text"] and "<long pause>" not in c1["text"]
    assert c0["annotations"][0]["style"] == "two neighbours; warm, weathered; teasing, amused; brisk, quick; quiet"
    assert c1["annotations"][0]["style"] == "warm, weathered; teasing, amused; brisk, quick; quiet", \
        c1["annotations"][0]  # persona appears once, on the character's first turn (none here); mood always does


def test_gemini_worker_chunk_timeline():
    w = _gemini_worker()
    entries = [{"text": "abcd", "pause_class": "beat"}, {"text": "ef", "pause_class": None}]
    segs = [{"scene_id": "s1", "start": 0.0, "end": 1.0}, {"scene_id": "s2", "start": 1.6, "end": 2.0}]
    rows, requested, emitted = w.build_chunk_timeline(entries, segs, 2.0)
    assert (requested, emitted) == (1, 1), (requested, emitted)
    assert rows[0] == {"chunk_index": 0, "start": 0.0, "end": 1.0, "text_chars": 4, "pause_ms": 600,
                       "pause_class": "beat"}, rows[0]
    assert rows[1]["pause_ms"] == 0 and rows[1]["pause_class"] is None
    assert w.build_chunk_timeline(entries, None, 2.0) == (None, 1, None)  # unmeasurable -> null, not a guess
    single, req, em = w.build_chunk_timeline([entries[0]], None, 1.0)
    assert single[0]["text_chars"] == 4 and em == 0 and req == 0, "no following turn -> no pause can exist"


def test_gemini_worker_quota_is_per_model():
    """The worker's quota counter is per model and resets on a new date."""
    w = _gemini_worker()
    with tempfile.TemporaryDirectory() as d:
        os.environ["TTS_QUOTA_STATE"] = str(Path(d) / "quota_state.json")
        try:
            st = w.quota_state()
            w.quota_for(st, "gemini-a")["requests"] += 3
            w.quota_for(st, "gemini-b")["requests"] += 1
            w.quota_for(st, "gemini-b")["quota_errors"] += 1
            w.quota_save(st)
            again = w.quota_state()
            assert again["models"]["gemini-a"]["requests"] == 3, again
            assert again["models"]["gemini-b"]["requests"] == 1 and again["models"]["gemini-b"]["quota_errors"] == 1
            again["date"] = "2000-01-01"
            w.quota_save(again)
            assert w.quota_state()["models"] == {}, "yesterday's counter must not count against today"
        finally:
            os.environ.pop("TTS_QUOTA_STATE", None)


def test_gemini_worker_quota_exhaustion_records_until_and_skips():
    """A daily-quota 429 is the truth, the local counter can lag it: "0/10 used today" while the vendor
    answers "limit: 10 requests per day ... retry in 7h15m". Record the model as exhausted until the reset
    the answer named (else the configured 13:30 local reset) and fail later batches up front."""
    from datetime import datetime
    w = _gemini_worker()
    msg = ("HTTP 429: You exceeded your current quota. Quota exceeded for metric: "
           "generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10 requests per day. "
           "Please retry in 7h15m.")
    assert w.parse_retry_after(msg) == 7 * 3600 + 15 * 60, w.parse_retry_after(msg)
    assert w.parse_retry_after("retryDelay: '42s'") == 42
    assert w.parse_retry_after("120") == 120.0                     # a numeric Retry-After header
    assert w.parse_retry_after("retry after 45") == 45.0
    assert w.parse_retry_after("no time in here") is None

    now = datetime(2026, 12, 11, 6, 15, 0)
    assert w.quota_until(msg, None, now=now) == "2026-12-11T13:30:00"
    assert w.quota_until("HTTP 429: quota exceeded", None, now=now) == "2026-12-11T13:30:00"
    assert w.quota_until("HTTP 429: quota exceeded", None, now=datetime(2026, 12, 11, 18, 0)) == "2026-12-12T13:30:00"
    assert w.quota_until("HTTP 429: slow down", "30", now=datetime(2026, 12, 11, 10, 0)) == "2026-12-11T10:00:30"
    assert w.quota_until("HTTP 429: quota exceeded", None, now=now, reset_local="09:00") == "2026-12-11T09:00:00"

    qm = {"requests": 0, "exhausted_until": "2026-12-11T13:30:00"}
    blocked = w.quota_blocked(qm, "gemini-a", 10, now=datetime(2026, 12, 11, 9, 0))
    assert blocked and "quota exhausted until 2026-12-11T13:30:00" in blocked, blocked
    assert w.quota_blocked(qm, "gemini-a", 10, now=datetime(2026, 12, 11, 13, 31)) is None, "reset passed"
    used = w.quota_blocked({"requests": 10}, "gemini-a", 10, now=now)
    assert used and "used 10/10 requests today" in used, used


def test_gemini_worker_a_429_deadline_survives_the_date_rollover():
    """A 429 late in the day blocks the model into the next morning: only the request COUNTER resets at
    midnight, the recorded exhaustion deadline must not."""
    from datetime import timedelta
    w = _gemini_worker()
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "quota_state.json"
        future = (w.quota_now() + timedelta(hours=6)).strftime("%Y-%m-%dT%H:%M:%S")
        p.write_text(json.dumps({"date": "2000-01-01", "models": {
            "still-out": {"requests": 10, "ok": 8, "failed": 2, "quota_errors": 1, "exhausted_until": future},
            "fresh": {"requests": 4, "ok": 4, "failed": 0, "quota_errors": 0, "exhausted_until": None}}}))
        os.environ["TTS_QUOTA_STATE"] = str(p)
        try:
            st = w.quota_state()
        finally:
            os.environ.pop("TTS_QUOTA_STATE", None)
        assert st["models"]["still-out"]["exhausted_until"] == future, st
        assert st["models"]["still-out"]["requests"] == 0, "the request counter still resets with the date"
        assert "fresh" not in st["models"], "a model with no pending deadline is a fresh day"


def test_gemini_worker_sends_nothing_to_an_exhausted_model():
    """The real failure: the counter said 0/10 while Google had already said 429 for the day, so the request
    was spent and rejected. Once the deadline is recorded, the batch fails every item up front, reports the
    time, and makes no HTTP request at all (ttslib then spends the fallback model's quota)."""
    import types
    from datetime import timedelta
    w = _gemini_worker()
    with tempfile.TemporaryDirectory() as d:
        p = Path(d) / "quota_state.json"
        until = (w.quota_now() + timedelta(hours=3)).strftime("%Y-%m-%dT%H:%M:%S")
        p.write_text(json.dumps({"date": w.quota_today(), "models": {"gemini-3.8-flash-tts": {
            "requests": 0, "ok": 0, "failed": 1, "quota_errors": 1, "exhausted_until": until}}}))
        posted = []

        class Client:
            def __init__(self, *a, **k):
                pass

            def post(self, *a, **k):
                posted.append(1)
                raise AssertionError("an exhausted model must not send a request")

        w.httpx = types.SimpleNamespace(Client=Client, TransportError=type("TransportError", (Exception,), {}))
        job = Path(d) / "job.json"
        job.write_text(json.dumps({
            "model": {"model": "gemini-3.8-flash-tts", "quota_per_day": 10},
            "results": str(Path(d) / "results.json"),
            "items": [{"id": "s1", "text": "Hello there.", "params": {"voice": "Charon"},
                       "out": str(Path(d) / "s1.wav")}]}))
        keep = {k: os.environ.get(k) for k in ("GEMINI_API_KEY", "TTS_QUOTA_STATE")}
        argv = sys.argv
        try:
            os.environ["GEMINI_API_KEY"] = "not-a-real-key"   # header placeholder; nothing is sent
            os.environ["TTS_QUOTA_STATE"] = str(p)
            sys.argv = ["worker.py", str(job)]
            w.main()
        finally:
            sys.argv = argv
            for k, v in keep.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
        res = json.loads((Path(d) / "results.json").read_text())
        assert posted == [], "no HTTP request may be sent to an exhausted model"
        assert res[0]["ok"] is False and f"quota exhausted until {until}" in res[0]["error"], res
        assert res[0]["attempts"] == 0, "no request attempt is spent"
        saved = json.loads(p.read_text())["models"]["gemini-3.8-flash-tts"]
        assert saved["exhausted_until"] == until, "the deadline survives the run"


def test_sarvam_worker_mkdirs_before_write():
    """Regression: a missing output dir after the paid call lost 9 billed requests."""
    import inspect

    src = (TTS / "engines" / "sarvam" / "worker.py").read_text()
    assert src.index('Path(it["out"]).parent.mkdir(parents=True, exist_ok=True)') < \
        src.index('with wave.open(it["out"], "wb")')
    runner = inspect.getsource(ttslib.run_engine)
    assert 'Path(it["out"]).parent.mkdir(parents=True, exist_ok=True)' in runner
    assert runner.index('Path(it["out"]).parent.mkdir') < runner.index("subprocess.Popen"), \
        "defensive mkdir must happen before the worker starts"


# ----------------------------------------------------------------------------- end to end (fake engine)

SCRIPT = {
    "id": "fake-reel", "version": 1, "meta": {},
    "scenes": [
        {"id": "s1", "speaker": "speaker_a", "text": "In this very town, the richest man!", "pause_after_ms": 200,
         "delivery": {"emotion": "proud", "pace": "brisk"}},
        {"id": "s2", "speaker": "speaker_b", "text": "Really? [laughs] Not ten rupees to his name!", "pause_after_ms": -200,
         "delivery": {"emotion": "teasing", "direction": "amused, half-laughing"}},
        {"id": "s3", "speaker": "speaker_a", "text": "Somebody wrote it down once.", "pause_after_ms": 300},
        {"id": "s4", "speaker": "none", "text": "", "durationSec": 1.0, "pause_after_ms": 100},
        {"id": "s5", "speaker": "speaker_b", "text": "Tell them in the comments.", "pause_after_ms": 0},
    ],
}


def voices_file(d: Path, report_segments=False, mixed=False, continuous=False,
                drop_turns=None, accept_worker_asr_words=False, sec_per_chars=None,
                pacing=None, pace_profile=None, no_lead=False, models=None, fallback_model=None,
                quota_error_models=None, comma_gap=None) -> Path:
    eng = {"project": "tests/fake_dialogue", "dialogue": True, "tags": True, "cloud": True, "cost_per_1k_chars": 0.5,
           "currency": "USD", "takes": 1, "post": {"warmth_db": 0, "tempo": 1.0},
           "accept_worker_asr_words": accept_worker_asr_words,
           "dialogue_params": {"report_segments": report_segments, "gaps": [0.4, 1.2], "continuous": continuous,
                               **({"drop_turns": list(drop_turns)} if drop_turns else {}),
                               **({"sec_per_char": sec_per_chars} if sec_per_chars else {}),
                               **({"quota_error_models": list(quota_error_models)} if quota_error_models else {}),
                               **({"comma_gap": comma_gap} if comma_gap is not None else {}),
                               **({"no_lead": True} if no_lead else {})}}
    if models:
        eng["models"] = models
    if fallback_model:
        eng["fallback_model"] = fallback_model
    plain = {**eng, "dialogue": False, "tags": False}
    # `sec_per_char` is set on the voice params too, so a single-line item (per-speaker strategy, a one-scene
    # group) speaks at the same rate as a dialogue take does
    rate = {"sec_per_char": sec_per_chars} if sec_per_chars else {}
    a_params = {"freq": 140, **rate, **({"no_lead": True} if no_lead else {})}
    b_params = {"freq": 260, **rate, **({"no_lead": True} if no_lead else {})}
    cfg = {"extends": str(TTS / "voices.yaml"), "engines": {"fake": eng, "fakeplain": plain},
           "voices": {"speaker_a": {"engine": "fake", "params": a_params},
                      "speaker_b": {"engine": "fakeplain" if mixed else "fake", "params": b_params}}}
    if pacing or pace_profile:
        cfg["defaults"] = {**({"pacing": pacing} if pacing else {}),
                           **({"pace_profile": pace_profile} if pace_profile else {})}
    d.mkdir(parents=True, exist_ok=True)
    flags = "".join(s for s, on in ((".seg", report_segments), (".mixed", mixed), (".cont", continuous),
                                   (".drop", bool(drop_turns)), (".asrw", accept_worker_asr_words),
                                   (".slow", bool(sec_per_chars and sec_per_chars > 0.06)),
                                   (".fast", bool(sec_per_chars and sec_per_chars < 0.06)),
                                   (".pace", bool(pacing or pace_profile)), (".nolead", no_lead),
                                   (".fb", bool(fallback_model)), (".q", bool(quota_error_models))) if on)
    p = d / f"voices.fake{flags}.yaml"
    p.write_text(yaml.safe_dump(cfg, allow_unicode=True))
    return p


def run_synth_script(name: str, voices: Path, script: dict, *extra: str,
                     clean: bool = True) -> tuple[int, str, Path, Path]:
    d = OUT / name
    out, work = d / "out", d / "work"
    if clean:
        shutil.rmtree(out, ignore_errors=True)
        shutil.rmtree(work, ignore_errors=True)
    d.mkdir(parents=True, exist_ok=True)
    sp = d / "script.json"
    sp.write_text(json.dumps(script, ensure_ascii=False))
    env = dict(os.environ, FAKE_TEST_API_KEY=FAKE_SECRET)
    p = subprocess.run([sys.executable, str(TTS / "synth.py"), str(sp), "--out", str(out), "--voices", str(voices),
                        "--no-qa", "--work", str(work), "--cache-dir", str(OUT / "cache"), "--no-words", *extra],
                       capture_output=True, text=True, env=env, cwd=TTS)
    (d / "stderr.log").write_text(p.stderr)
    return p.returncode, p.stderr, out, work


def run_synth(name: str, voices: Path, *extra: str, clean: bool = True) -> tuple[int, str, Path, Path]:
    return run_synth_script(name, voices, SCRIPT, *extra, clean=clean)


def expected_speech(text: str, tags: bool = True) -> float:
    """The fake worker's timing: SEC_PER_CHAR per character of the text it is SENT, plus a gap per comma.

    `tags=True` is a tag engine: the worker receives the line with its `[laughs]` and strips it itself
    (leaving a double space, which counts). `tags=False` is an engine without tags: synth.py strips the
    tags before sending, which also collapses the whitespace."""
    sent = ttslib.TAG_RE.sub("", text) if tags else ttslib.strip_tags(text)
    parts = sent.split(",")
    return 0.08 * sum(len(x.strip()) for x in parts) + 0.1 * (len(parts) - 1)


def check_timing(out: Path, tags: bool = True) -> dict:
    t = json.loads((out / "timing.json").read_text())
    assert t["version"] == 2 and t["audio"] == "dialogue.wav", t
    starts = [t["scenes"][s["id"]]["startSec"] for s in SCRIPT["scenes"]]
    assert all(b > a for a, b in zip(starts, starts[1:])), starts
    assert abs(starts[0] - 0.3) < 0.02, starts[0]
    assert abs(t["totalSec"] - ttslib.read_mono(out / "dialogue.wav")[0].size / 48000) < 0.01
    for s in SCRIPT["scenes"]:
        if s["speaker"] != "none":
            text = s.get("text") or s.get("text_ta") or ""
            got = t["scenes"][s["id"]]["durationSec"]
            want = expected_speech(text, tags)
            assert abs(got - want) < 0.06, (s["id"], got, want)
            assert (out / f"{s['id']}.wav").exists()
    assert t["scenes"]["s4"]["durationSec"] == 1.0
    m = ttslib.ebur128(out / "dialogue.wav")
    assert abs(m["I"] + 16) <= 0.5 and m["TP"] <= -1.3, m
    return t


def test_e2e_dialogue_energy_alignment():
    rc, err, out, work = run_synth("dialogue-energy", voices_file(OUT), "--no-cache")
    assert rc == 0, err[-2000:]
    assert FAKE_SECRET not in err and "api_key=***" in err, "worker stderr must be redacted"
    t = check_timing(out)
    qa = json.loads((work / "qa.json").read_text())
    assert qa["mode"] == "dialogue"
    ch = qa["chunks"][0]
    assert ch["scenes"] == ["s1", "s2", "s3"] and ch["chosen"]["method"] == "energy", ch
    assert qa["scenes"]["s5"]["mode"] == "single"  # isolated by the `none` scene -> single line
    job = json.loads(next((work / "jobs").glob("job_fake_01.json")).read_text())
    turns = job["items"][0]["turns"]
    assert "[laughs]" in turns[1]["text"] and turns[1]["params"]["direction"] == "amused, half-laughing"
    sc = t["scenes"]
    # natural gaps 0.4 / 1.2 -> clamp [0.12, 0.9]; s1 pause +200 ignored in dialogue mode; s2 pause -200 = extra overlap
    g12 = sc["s2"]["startSec"] - (sc["s1"]["startSec"] + sc["s1"]["durationSec"])
    g23 = sc["s3"]["startSec"] - (sc["s2"]["startSec"] + sc["s2"]["durationSec"])
    assert abs(g12 - 0.4) < 0.05 and abs(g23 - 0.7) < 0.05, (g12, g23)
    g34 = sc["s4"]["startSec"] - (sc["s3"]["startSec"] + sc["s3"]["durationSec"])
    g45 = sc["s5"]["startSec"] - (sc["s4"]["startSec"] + 1.0)
    assert abs(g34 - 0.3) < 0.01 and abs(g45 - 0.1) < 0.01, (g34, g45)
    assert "cost: fake:" in err and qa["cost"]["fake"]["chars"] > 0
    assert qa["cost"]["fake"]["cached_items"] == 0


def test_e2e_cache_reuse():
    v = voices_file(OUT)
    rc, err, out, work = run_synth("dialogue-cache-a", v)  # warms the cache if the energy test ran with --no-cache
    assert rc == 0, err[-2000:]
    rc, err, out, work = run_synth("dialogue-cache-b", v)
    assert rc == 0, err[-2000:]
    qa = json.loads((work / "qa.json").read_text())
    assert qa["cost"]["fake"]["chars"] == 0 and qa["cost"]["fake"]["cached_items"] == 2, qa["cost"]
    assert not list((work / "jobs").glob("job_*.json")), "cached run must not call the engine"
    # cached items are free, so a budget far below the reel's size does not trip the guard
    rc, err, out, work = run_synth("dialogue-cache-c", v, "--max-chars", "1")
    assert rc == 0, err[-2000:]
    assert json.loads((work / "qa.json").read_text())["cost"]["fake"]["cached_items"] == 2


def test_e2e_budget_guard():
    v = voices_file(OUT)
    rc, err, out, work = run_synth("budget", v, "--no-cache")
    assert rc == 0, err[-2000:]
    good = (out / "timing.json").read_bytes()
    jobs_before = sorted(p.name for p in (work / "jobs").glob("job_*.json"))
    assert jobs_before, "the good run must have called the engine"
    # a guard that trips before the first request must not delete a reel an earlier run produced
    rc, err, out, work = run_synth("budget", v, "--no-cache", "--max-chars", "10", clean=False)
    assert rc == 3, (rc, err[-1500:])
    assert (out / "timing.json").read_bytes() == good, "budget guard must leave the previous reel alone"
    assert "budget guard" in err and "removed stale" not in err, err[-1500:]
    assert sorted(p.name for p in (work / "jobs").glob("job_*.json")) == jobs_before, \
        "guard must trip before the engine is called"


def test_e2e_engine_segments():
    rc, err, out, work = run_synth("dialogue-segments", voices_file(OUT, report_segments=True), "--no-cache")
    assert rc == 0, err[-2000:]
    check_timing(out)
    qa = json.loads((work / "qa.json").read_text())
    assert qa["chunks"][0]["chosen"]["method"] == "segments", qa["chunks"][0]


def test_e2e_dialogue_alignment_failure_falls_back():
    """Audio with no silence anywhere: segments are null and the energy split cannot cut -> single-line fallback."""
    rc, err, out, work = run_synth("dialogue-fallback", voices_file(OUT, continuous=True), "--no-cache")
    assert rc == 0, err[-2000:]
    assert "alignment/QA failed -> single-line mode" in err, err[-1500:]
    t = check_timing(out)  # timing.json v2 is still complete and valid after the fallback
    qa = json.loads((work / "qa.json").read_text())
    assert qa["chunks"][0]["fallback"] == "single-line" and "chosen" not in qa["chunks"][0]
    assert qa["scenes"]["s1"]["mode"] == "single" and qa["scenes"]["s3"]["mode"] == "single"
    jobs = {it["id"]: it for f in (work / "jobs").glob("job_*.json") for it in json.loads(f.read_text())["items"]}
    assert "[laughs]" in jobs["s2__a0t0"]["text"], "the fallback keeps tags for a tag engine"
    assert jobs["s2__a0t0"]["params"]["direction"] == "amused, half-laughing"
    sc = t["scenes"]
    g12 = sc["s2"]["startSec"] - (sc["s1"]["startSec"] + sc["s1"]["durationSec"])
    g23 = sc["s3"]["startSec"] - (sc["s2"]["startSec"] + sc["s2"]["durationSec"])
    assert abs(g12 - 0.2) < 0.01 and abs(g23 + 0.2) < 0.01, (g12, g23)  # pause_after_ms rule again


def test_e2e_mixed_engines_single_line_overlap():
    rc, err, out, work = run_synth("mixed-single", voices_file(OUT, mixed=True), "--no-cache")
    assert rc == 0, err[-2000:]
    t = check_timing(out, tags=False)
    qa = json.loads((work / "qa.json").read_text())
    assert qa["mode"] == "single-line" and not qa["chunks"]
    jobs = {it["id"]: it for f in (work / "jobs").glob("job_*.json") for it in json.loads(f.read_text())["items"]}
    assert "[" not in jobs["s2__a0t0"]["text"], "tags must be stripped for an engine without tags: true"
    assert jobs["s2__a0t0"]["params"]["direction"] == "amused, half-laughing"  # direction reaches every engine

    sc = t["scenes"]
    g12 = sc["s2"]["startSec"] - (sc["s1"]["startSec"] + sc["s1"]["durationSec"])
    g23 = sc["s3"]["startSec"] - (sc["s2"]["startSec"] + sc["s2"]["durationSec"])
    assert abs(g12 - 0.2) < 0.01 and abs(g23 + 0.2) < 0.01, (g12, g23)  # pause_after_ms; -200 = 200 ms overlap
    # the overlap is mixed, not truncated: both tones are present inside the overlap window
    y, sr = ttslib.read_mono(out / "dialogue.wav")
    a, b = int((sc["s3"]["startSec"] + 0.03) * sr), int((sc["s3"]["startSec"] + 0.17) * sr)
    spec = np.abs(np.fft.rfft(y[a:b] * np.hanning(b - a)))
    f = np.fft.rfftfreq(b - a, 1 / sr)
    p140, p260 = spec[np.argmin(abs(f - 140))], spec[np.argmin(abs(f - 260))]
    assert p140 > 0.2 * spec.max() and p260 > 0.2 * spec.max(), (p140, p260, spec.max())


# ----------------------------------------------------------------------------- end to end (v0.4 narration)

V04 = {
    "id": "fake-v04", "version": 1,
    "meta": {"format": "serial-narrated", "target_sec": 95, "pace_profile": "story-slow"},
    "scenes": [
        {"id": "n1", "speaker": "speaker_a", "mode": "narration", "pause_class": "dramatic", "breath_before": True,
         "direction_en": "quiet, as if remembering",
         "text": "The biggest bull in this whole town, and nobody asked."},
        {"id": "d1", "speaker": "speaker_b", "mode": "dialogue", "pause_class": "beat",
         "delivery": {"direction": "teasing"}, "text": "Are you sure, should we sell it?"},
        {"id": "n2", "speaker": "speaker_a", "pause_class": "scene",
         "text": "Dad never said a word. He turned and walked back."},
        {"id": "d2", "speaker": "speaker_b", "pause_class": "comma", "text": "Fine, we will see tomorrow."},
    ],
}


def test_e2e_serial_narrated_one_request():
    """ONE item for the whole part; designed pauses exact (scene 1.8 s not clamped); room tone; -14 LUFS."""
    v = voices_file(OUT, report_segments=True)
    rc, err, out, work = run_synth_script("serial-one-part", v, V04, "--no-cache")
    assert rc == 0, err[-2500:]
    t = json.loads((out / "timing.json").read_text())
    sc = t["scenes"]
    qa = json.loads((work / "qa.json").read_text())
    assert qa["format"] == "serial-narrated" and qa["mode"] == "dialogue"
    assert len(qa["chunks"]) == 1 and qa["chunks"][0]["scenes"] == ["n1", "d1", "n2", "d2"], qa["chunks"]
    job = json.loads(next((work / "jobs").glob("job_fake_01.json")).read_text())
    item = job["items"][0]
    assert len(item["turns"]) == 4 and item["pause_tags"] is False, item
    turns = item["turns"]
    assert turns[0]["breath"] is True and turns[0]["pause_class"] == "dramatic" and turns[0]["mode"] == "narration"
    assert "direction" in turns[0]["params"]
    g1 = sc["d1"]["startSec"] - (sc["n1"]["startSec"] + sc["n1"]["durationSec"])
    g2 = sc["n2"]["startSec"] - (sc["d1"]["startSec"] + sc["d1"]["durationSec"])
    g3 = sc["d2"]["startSec"] - (sc["n2"]["startSec"] + sc["n2"]["durationSec"])
    assert abs(g1 - 1.2) < 0.08 and abs(g2 - 0.6) < 0.08 and abs(g3 - 1.8) < 0.08, (g1, g2, g3)
    assert qa["loudness"]["targets"] == {"lufs": -14.0, "true_peak_db": -1.0}
    m = ttslib.ebur128(out / "dialogue.wav")
    assert abs(m["I"] + 14) <= 0.5 and m["TP"] <= -0.7, m
    rt = qa["room_tone"]
    assert rt["enabled"] and rt["target_lufs"] == -48 and rt["cutoff_hz"] == 500, rt
    # the 1.8 s scene break carries room tone, never digital zero
    y, sr = ttslib.read_mono(out / "dialogue.wav")
    a = int((sc["n2"]["startSec"] + sc["n2"]["durationSec"] + 0.3) * sr)
    b = int((sc["d2"]["startSec"] - 0.1) * sr)
    rms = float(np.sqrt(np.mean(y[a:b] ** 2)))
    assert rms > 1e-3, rms


def test_e2e_serial_within_sentence_is_continuous():
    """A sentence continued in the next scene is not cut and re-gapped: the take's own gap stays, the
    script's pause_class is ignored, and the boundary is only a timing point."""
    v = voices_file(OUT)
    script = {"id": "fake-continuous", "version": 1,
              "meta": {"format": "serial-narrated", "pace_profile": "story-slow"},
              "scenes": [
                  {"id": "c1", "speaker": "speaker_a", "pause_class": "dramatic",
                   "text": "When that was done,"},
                  {"id": "c2", "speaker": "speaker_a", "pause_class": "beat",
                   "text": "I started on the next one."},
                  {"id": "c3", "speaker": "speaker_b", "pause_class": "scene",
                   "text": "Fine, we will see tomorrow."}]}
    rc, err, out, work = run_synth_script("serial-continuous", v, script, "--no-cache")
    assert rc == 0, err[-2500:]
    assert "continuity: c1->c2 kept continuous" in err, err[-2500:]
    t = json.loads((out / "timing.json").read_text())
    sc = t["scenes"]
    g12 = sc["c2"]["startSec"] - (sc["c1"]["startSec"] + sc["c1"]["durationSec"])
    g23 = sc["c3"]["startSec"] - (sc["c2"]["startSec"] + sc["c2"]["durationSec"])
    assert g12 < 0.55, f"the take's own ~0.4 s gap must survive, not the 1.2 s dramatic pause: {g12}"
    assert abs(g23 - 0.6) < 0.1, f"a real sentence end still gets its designed beat: {g23}"
    rows = {e["id"]: e for e in json.loads((work / "qa.json").read_text())["timeline"]}
    assert rows["c2"]["how"] == "continuous" and rows["c2"]["pause_target_ms"] is None, rows["c2"]
    assert rows["c2"]["continuous_from"] == "c1", rows["c2"]
    # a speaker change on an ordinary beat takes the profile's 600 ms turn gap (story-slow) -- same silence
    assert rows["c3"]["how"] in ("pause_class", "turn_gap") and rows["c3"]["pause_target_ms"] == 600, rows["c3"]


def test_e2e_serial_fallback_is_blocked_then_allowed():
    """A designed part whose ONE request cannot be aligned must not quietly become one request per scene."""
    v = voices_file(OUT, continuous=True)  # no silence anywhere -> every alignment method fails
    rc, err, out, work = run_synth_script("serial-fallback-blocked", v, V04, "--no-cache")
    assert rc == 1, (rc, err[-2500:])
    # 4 scenes x takes 1 = 4 requests now; the worst case counts the caller's retry (x2) and the worker defaults
    # the fake engine does not override (max_retries 4 + 1 attempts x quality_retries 1 + 1): 4 x 2 x 5 x 2 = 80
    assert "alignment/QA failed -> refusing to fall back to 4-80 per-scene request(s)" in err, err[-2500:]
    assert not (out / "timing.json").exists(), "a failed designed part must not write timing.json"
    items = [it for f in (work / "jobs").glob("job_*.json") for it in json.loads(f.read_text())["items"]]
    assert [it["id"] for it in items] == ["dlg00__t0"], items   # only the one request was sent
    assert not [it for it in items if "__a" in it["id"]], "no per-scene requests"

    # the deliberate exception: the flag, and the log states exactly what it will spend
    rc, err, out, work = run_synth_script("serial-fallback-allowed", v, V04, "--no-cache",
                                          "--allow-single-line-fallback")
    assert rc == 0, err[-2500:]
    assert "fallback would send 4-80 request(s)" in err, err[-2500:]
    t = json.loads((out / "timing.json").read_text())
    assert sorted(t["scenes"]) == ["d1", "d2", "n1", "n2"], t["scenes"]


def test_e2e_designed_part_not_dialogue_is_logged():
    """A designed part that cannot send one dialogue item (--no-dialogue, mixed engines) says so and states the
    single-line request count: an explicit path, not a silent fallback."""
    rc, err, out, work = run_synth_script("serial-no-dialogue", voices_file(OUT), V04, "--no-dialogue", "--no-cache")
    assert rc == 0, err[-2500:]
    assert "designed part with --no-dialogue: 4 request(s)" in err, err[-2500:]
    qa = json.loads((work / "qa.json").read_text())
    assert qa["mode"] == "single-line" and not qa["chunks"], qa["mode"]
    assert (out / "timing.json").exists()

    rc, err, out, work = run_synth_script("serial-mixed-engines", voices_file(OUT, mixed=True), V04, "--no-cache")
    assert rc == 0, err[-2500:]
    assert "designed part with mixed engines: 4 request(s)" in err, err[-2500:]
    assert json.loads((work / "qa.json").read_text())["mode"] == "single-line"


def test_e2e_designed_pause_error_is_measured():
    """min_scene_advance_sec widens a 50 ms pause after a 0 s scene: qa records the real speech-span gap,
    and the widened gap is not reported as a designed-pause miss (min_adv caused it, not a placement bug)."""
    script = {"id": "fake-pause", "version": 1,
              "meta": {"format": "serial-narrated", "pace_profile": "story-slow"},
              "scenes": [
                  {"id": "p1", "speaker": "none", "text": "", "durationSec": 0.0, "pause_after_ms": 50},
                  {"id": "p2", "speaker": "speaker_a", "pause_class": "dramatic", "text": "Dad never said a word."},
                  {"id": "p3", "speaker": "speaker_b", "pause_class": "scene", "text": "Fine, we will see tomorrow."},
              ]}
    v = voices_file(OUT, **placement_kw())
    rc, err, out, work = run_synth_script("serial-pause-error", v, script, "--no-cache")
    assert rc == 0, err[-2500:]
    qa = json.loads((work / "qa.json").read_text())
    rows = {e["id"]: e for e in qa["timeline"]}
    # p1 is 0 s long, so its 50 ms pause is widened by min_scene_advance_sec (0.2 s)
    assert rows["p2"]["pause_target_ms"] == 50 and rows["p2"]["adv_bound"] is True, rows["p2"]
    assert abs(rows["p2"]["gap_before"] - 0.2) < 1e-6, rows["p2"]
    assert rows["p2"]["pause_error_ms"] == 150.0, rows["p2"]   # the measured post-max gap, not 0
    assert "scene p2: designed pause" not in err, "a min_adv-caused miss must not warn"
    # a deliberate (dramatic) pause nothing pushed is placed exactly on the speech spans: a speaker change
    # does NOT replace it with the profile's turn gap (only an ordinary comma/beat is replaced)
    assert rows["p3"]["pause_target_ms"] == 1200 and rows["p3"]["gap_before"] == 1.2, rows["p3"]
    assert rows["p3"]["pause_error_ms"] == 0.0 and rows["p3"]["adv_bound"] is False, rows["p3"]


def test_e2e_v04_cache_one_part():
    """A re-run of the same serial part is one cache hit and makes zero engine calls."""
    v = voices_file(OUT, report_segments=True)
    script = {**V04, "id": "fake-v04-cache"}
    rc, err, out, work = run_synth_script("serial-cache-a", v, script)
    assert rc == 0, err[-2500:]
    rc, err, out, work = run_synth_script("serial-cache-b", v, script)
    assert rc == 0, err[-2500:]
    qa = json.loads((work / "qa.json").read_text())
    assert qa["cost"]["fake"]["cached_items"] == 1 and qa["cost"]["fake"]["chars"] == 0, qa["cost"]
    assert not list((work / "jobs").glob("job_*.json")), "a cached part must not call the engine"
    assert (out / "timing.json").exists()


def v04_dry_script() -> dict:
    """22 scenes / exactly 1,180 English chars / 14 narrator + 8 dialogue scenes, as when a part is planned."""
    base = "They named the bull after my father, and he never once told me why. "
    dialogue_idx = {2, 5, 8, 11, 14, 17, 20, 21}
    lens = [54] * 21 + [46]
    scenes = []
    for i, n in enumerate(lens):
        speaker = "speaker_b" if i in dialogue_idx else "speaker_a"
        text = (base * 4)[:n].rstrip(" ,.")
        text += "x" * (n - len(text))            # exact length, no trailing space to strip
        scenes.append({"id": f"s{i + 1}", "speaker": speaker,
                       "mode": "dialogue" if speaker == "speaker_b" else "narration",
                       "pause_class": "scene" if i == 21 else ("dramatic" if i == 5 else
                                                               ("comma" if i % 4 == 0 else "beat")),
                       "breath_before": i in (0, 5),
                       "direction_en": "quiet, as if remembering" if speaker == "speaker_a" else "teasing, hands on hips",
                       "text": text})
    assert sum(len(s["text"]) for s in scenes) == 1180
    assert sum(1 for s in scenes if s["speaker"] == "speaker_a") == 14
    return {"id": "test-v04-dryplan", "version": 1, "meta": {"format": "serial-narrated", "target_sec": 95},
            "scenes": scenes}


def test_dry_run_v04_plan():
    """--dry-run: one request, the char/speaker counts, room tone and -14 LUFS, no key, no writes."""
    d = OUT / "dry-run"
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True, exist_ok=True)
    sp, plan = d / "script.json", d / "plan.json"
    sp.write_text(json.dumps(v04_dry_script(), ensure_ascii=False))
    work_dir = ttslib.REPO / "renders" / "voice-work" / "test-v04-dryplan"
    shutil.rmtree(work_dir, ignore_errors=True)
    env = {k: v for k, v in os.environ.items()
           if k not in ("GEMINI_API_KEY", "SARVAM_API_KEY", "ELEVENLABS_API_KEY")}
    p = subprocess.run([sys.executable, str(TTS / "synth.py"), str(sp), "--dry-run", "--plan-out", str(plan),
                        "--strategy", "multi-speaker", "--no-merge-same-speaker"],
                       capture_output=True, text=True, env=env, cwd=TTS)
    assert p.returncode == 0, (p.returncode, p.stdout[-2000:], p.stderr[-2000:])
    name_a = ttslib.load_config()["voices"]["speaker_a"]["params"]["speaker_name"]
    name_b = ttslib.load_config()["voices"]["speaker_b"]["params"]["speaker_name"]
    assert "engine=gemini model=gemini-3.8-flash-tts api=interactions -> 1 request(s)" in p.stdout, p.stdout
    assert f"item dlg00: 22 turns, 1180 plain chars, 1180 sent chars, speakers {name_a}(14)/{name_b}(8)" in p.stdout, p.stdout
    assert "room tone: ON" in p.stdout and "-14 LUFS" in p.stdout and "--max-chars" in p.stdout
    assert "1 request(s) over 1 item(s)" in p.stdout and "OK" in p.stdout
    assert ".env: loaded" not in p.stderr, "dry-run must not load keys"
    assert not work_dir.exists(), "dry-run must not create the work dir"
    data = json.loads(plan.read_text())
    assert data["format"] == "serial-narrated" and data["designed"] is True
    assert data["total"]["requests"] == 1 and data["total"]["plain_chars"] == 1180
    assert data["total"]["speakers"] == {name_a: 14, name_b: 8}, data["total"]["speakers"]
    assert data["guard"]["verdict"] == "ok"
    # the default strategy (voices.yaml) keeps a designed part to ONE request
    p = subprocess.run([sys.executable, str(TTS / "synth.py"), str(sp), "--dry-run"],
                       capture_output=True, text=True, env=env, cwd=TTS)
    assert p.returncode == 0 and "strategy=multi-speaker" in p.stdout and "1 request(s)" in p.stdout, p.stdout
    # the example preset selects per-speaker: one request per character
    p = subprocess.run([sys.executable, str(TTS / "synth.py"), str(sp), "--dry-run",
                        "--voices", str(TTS / "voices.example.yaml")],
                       capture_output=True, text=True, env=env, cwd=TTS)
    assert p.returncode == 0 and "strategy=per-speaker" in p.stdout and "2 request(s)" in p.stdout, p.stdout
    # a part over dialogue_max_chars is still ONE request, with a warning (not a failure)
    big = {"id": "test-v04-overcap", "version": 1, "meta": {"format": "serial-narrated"},
           "scenes": [{"id": "b1", "speaker": "speaker_a", "mode": "narration", "pause_class": "beat",
                       "text": "x" * 1000},
                      {"id": "b2", "speaker": "speaker_b", "mode": "dialogue", "pause_class": "scene",
                       "text": "x" * 1000}]}
    sp2 = d / "overcap.json"
    sp2.write_text(json.dumps(big, ensure_ascii=False))
    p = subprocess.run([sys.executable, str(TTS / "synth.py"), str(sp2), "--dry-run", "--strategy", "multi-speaker"],
                       capture_output=True, text=True, env=env, cwd=TTS)
    assert p.returncode == 0 and "still ONE request" in p.stdout and "1 request(s)" in p.stdout, p.stdout
    # refusing to write into the renderer's public dir is explicit
    p = subprocess.run([sys.executable, str(TTS / "synth.py"), str(sp), "--dry-run", "--plan-out",
                        str(ttslib.RENDER_ROOT / "public" / "nope.json")],
                       capture_output=True, text=True, env=env, cwd=TTS)
    assert p.returncode == 2 and "refusing to write a plan" in p.stderr, p.stderr


# ----------------------------------------------------------------------------- dialogue strategy + coverage gate

def test_coverage_gate_catches_dropped_turn():
    """A take missing one turn is rejected by the fuzzy character gate (spelling variance is tolerated)."""
    v = voices_file(OUT, drop_turns=[1], accept_worker_asr_words=True)
    rc, err, out, work = run_synth("dialogue-drop", v, "--no-cache")
    assert rc == 0, err[-2500:]          # comic falls back to single-line rather than shipping the take
    assert "turn coverage: missing/garbled s2" in err, err[-2500:]
    qa = json.loads((work / "qa.json").read_text())
    t0 = qa["chunks"][0]["takes"][0]
    assert t0["coverage"]["s2"] < 0.75 and t0["coverage"]["s1"] > 0.9, t0["coverage"]
    assert qa["chunks"][0].get("fallback") == "single-line"
    assert all(s["mode"] == "single" for s in qa["scenes"].values()), qa["scenes"]


def test_merge_same_speaker_splits_back_per_scene():
    """Merged turns in the request, but the audio is split back into the right per-scene segments."""
    script = {"id": "merge-split", "version": 1,
              "meta": {"pace_profile": "story-slow"},
              "scenes": [
                  {"id": "m1", "speaker": "speaker_a", "text": "First line right here."},
                  {"id": "m2", "speaker": "speaker_a", "text": "Second line right here."},
                  {"id": "m3", "speaker": "speaker_b", "text": "Third line right here."},
                  {"id": "m4", "speaker": "speaker_a", "text": "Fourth line right here."}]}
    v = voices_file(OUT, accept_worker_asr_words=True)
    rc, err, out, work = run_synth_script("merge-split", v, script, "--no-cache", "--strategy", "multi-speaker",
                                          "--merge-same-speaker")
    assert rc == 0, err[-2500:]
    items = [it for f in (work / "jobs").glob("job_*.json") for it in json.loads(f.read_text())["items"]]
    assert len(items) == 1 and len(items[0]["turns"]) == 3, items  # m1+m2 merged, m3, m4
    t = json.loads((out / "timing.json").read_text())
    for sc in script["scenes"]:
        text = sc.get("text") or sc.get("text_ta") or ""
        got = t["scenes"][sc["id"]]["durationSec"]
        assert abs(got - expected_speech(text)) < 0.15, (sc["id"], got, expected_speech(text))
    assert [t["scenes"][s["id"]]["startSec"] for s in script["scenes"]] == sorted(
        t["scenes"][s["id"]]["startSec"] for s in script["scenes"])


def test_per_speaker_interleaves_with_pause_classes():
    """Two single-speaker requests, then the scene order and designed pauses are restored."""
    script = {"id": "per-speaker", "version": 1,
              "meta": {"format": "serial-narrated", "pace_profile": "story-slow"},
              "scenes": [
                  {"id": "p1", "speaker": "speaker_a", "pause_class": "beat", "text": "First speech is this."},
                  {"id": "p2", "speaker": "speaker_b", "pause_class": "dramatic", "text": "Second speech is this."},
                  {"id": "p3", "speaker": "speaker_a", "pause_class": "scene", "text": "Third speech is this."},
                  {"id": "p4", "speaker": "speaker_b", "pause_class": "comma", "text": "Fourth speech is this."}]}
    v = voices_file(OUT, accept_worker_asr_words=True, **placement_kw())
    rc, err, out, work = run_synth_script("per-speaker", v, script, "--no-cache", "--strategy", "per-speaker")
    assert rc == 0, err[-2500:]
    qa = json.loads((work / "qa.json").read_text())
    assert len(qa["chunks"]) == 2 and [c["strategy"] for c in qa["chunks"]] == ["per-speaker", "per-speaker"], qa["chunks"]
    assert [c["turns"] for c in qa["chunks"]] == [2, 2], qa["chunks"]   # p1/p3 and p2/p4
    assert len(list((work / "jobs").glob("job_*.json"))) == 2
    t = json.loads((out / "timing.json").read_text())
    sc = t["scenes"]
    assert [sc[s["id"]]["startSec"] for s in script["scenes"]] == sorted(
        sc[s["id"]]["startSec"] for s in script["scenes"])
    for a, b, want in (("p1", "p2", 0.6), ("p2", "p3", 1.2), ("p3", "p4", 1.8)):
        gap = sc[b]["startSec"] - (sc[a]["startSec"] + sc[a]["durationSec"])
        assert abs(gap - want) < 0.1, (a, b, gap, want)


def test_patch_splices_one_missing_turn():
    """--patch spends ONE extra request for the dropped turn (with context) and splices it in."""
    v = voices_file(OUT, drop_turns=[1], accept_worker_asr_words=True)
    rc, err, out, work = run_synth("dialogue-patch", v, "--no-cache", "--patch")
    assert rc == 0, err[-3000:]
    assert "patching 1 turn(s) in ONE request: s2" in err, err[-3000:]
    qa = json.loads((work / "qa.json").read_text())
    assert len(qa["chunks"]) == 2 and qa["chunks"][1]["strategy"] == "patch", qa["chunks"]
    assert qa["chunks"][1]["scenes"] == ["s1", "s2", "s3"], qa["chunks"][1]
    t = json.loads((out / "timing.json").read_text())
    assert sorted(t["scenes"]) == ["s1", "s2", "s3", "s4", "s5"]
    s2 = next(s for s in SCRIPT["scenes"] if s["id"] == "s2")
    text = s2.get("text") or s2.get("text_ta") or ""
    assert abs(t["scenes"]["s2"]["durationSec"] - expected_speech(text)) < 0.12, t["scenes"]["s2"]


# ----------------------------------------------------------------------------- pacing profile + gate

GCFG = ttslib.load_config(TTS / "voices.yaml")
PROFILES = GCFG["defaults"]["pacing"]


def pacing_kw(name: str = "brisk") -> dict:
    return {"pacing": {name: PROFILES[name]}, "pace_profile": name}


def placement_kw(name: str = "story-slow") -> dict:
    """A profile that keeps this run's pause classes but not its pacing verdict: pause PLACEMENT tests
    deliberately place long designed pauses, which a real pacing gate would read as too much silence.
    The gate itself is tested on its own (test_pacing_gate_fails_slow_and_passes_fast, _two_sided)."""
    prof = {**PROFILES[name]}
    prof["gate"] = {**prof["gate"], "non_speech_max_pct": 90, "max_silence_ms": 5000}
    prof["pause_budget"] = {**prof.get("pause_budget", {}), "max_count": None}
    return {"pacing": {name: prof}, "pace_profile": name}


def test_pacing_profile_selection():
    """`natural` is the default (human pace, no time-stretch); a script can select brisk/story-slow;
    no config -> no profile (old behaviour)."""
    assert ttslib.pacing_profile(GCFG, {"meta": {}})["name"] == "natural"
    assert ttslib.pacing_profile(GCFG, {"meta": {"pace_profile": "story-slow"}})["name"] == "story-slow"
    assert ttslib.pacing_profile(GCFG, {"meta": {"pacing": {"profile": "brisk"}}})["name"] == "brisk"
    nat = ttslib.pacing_profile(GCFG, {"meta": {}})
    assert nat["turn_gap_ms"] == 350 and nat["turn_gap_clamp_ms"] == [250, 500]
    assert nat["pause_class_ms"] == {"comma": 250, "beat": 450, "dramatic": 700, "scene": 900}
    assert nat["pause_budget"] == {"min_ms": 600, "max_count": 3}
    assert nat["gate"]["words_per_sec_min"] == 1.7 and nat["gate"]["words_per_sec_max"] == 2.6
    assert nat["gate"]["words_per_sec_rushed"] == 2.3 and nat["gate"]["non_speech_max_pct"] == 18
    assert nat["atempo"]["enabled"] is False, "the default profile must never time-stretch"
    assert nat["direction"].startswith("natural, warm, conversational, relaxed but not slow")
    assert "never hurried" in nat["direction"]
    assert "quick" not in nat["direction"] and "lively" not in nat["direction"]
    # the faster profile is kept, but is no longer the default
    fast = ttslib.pacing_profile(GCFG, {"meta": {"pace_profile": "brisk"}})
    assert fast["turn_gap_ms"] == 180 and fast["pause_class_ms"]["beat"] <= 350
    assert fast["pause_class_ms"]["dramatic"] <= 500 and fast["pause_class_ms"]["scene"] <= 600


def test_per_speaker_uses_turn_gap_at_speaker_change():
    """Speaker changes use the profile's turn gap; two scenes of ONE speaker from one take keep the take's own
    natural gap (0.4 s in the stub voice) and insert no pause class."""
    script = {"id": "pace-gap", "version": 1, "meta": {"format": "serial-narrated"},
              "scenes": [
                  {"id": "g1", "speaker": "speaker_a", "pause_class": "beat",
                   "text": "The first line sits right here, clearly."},
                  {"id": "g2", "speaker": "speaker_b", "pause_class": "beat",
                   "text": "The second line sits right here, clearly."},
                  {"id": "g3", "speaker": "speaker_b", "pause_class": "beat",
                   "text": "The third line sits right here, clearly."},
                  {"id": "g4", "speaker": "speaker_a", "pause_class": "beat",
                   "text": "The fourth line sits right here, clearly."}]}
    rc, err, out, work = run_synth_script("pace-gap", voices_file(OUT, **pacing_kw()), script,
                                         "--no-cache", "--strategy", "per-speaker")
    assert rc == 0, err[-3000:]
    sc = json.loads((out / "timing.json").read_text())["scenes"]

    def gap(a, b):
        return sc[b]["startSec"] - (sc[a]["startSec"] + sc[a]["durationSec"])

    assert abs(gap("g1", "g2") - 0.18) < 0.03, gap("g1", "g2")
    assert abs(gap("g2", "g3") - 0.4) < 0.03, f"the take's own gap must survive: {gap('g2', 'g3')}"
    assert abs(gap("g3", "g4") - 0.18) < 0.03, gap("g3", "g4")
    rows = {e["id"]: e for e in json.loads((work / "qa.json").read_text())["timeline"]}
    assert rows["g2"]["how"] == "turn_gap" and rows["g3"]["how"] == "same_take", (rows["g2"], rows["g3"])
    assert rows["g3"]["pause_target_ms"] is None, "no pause class is inserted inside one take"
    assert rows["g3"]["same_take_from"] == "g2"


PACE_SLOW = {"id": "pace-slow", "version": 1, "meta": {"format": "serial-narrated", "pace_profile": "brisk"},
             "scenes": [
                 {"id": "x1", "speaker": "speaker_a", "pause_class": "beat",
                  "text": "This line exists only for the test, so let it be a long one."},
                 {"id": "x2", "speaker": "speaker_b", "pause_class": "beat",
                  "text": "The next line is only for the test too, so let it be long as well."}]}


def test_pacing_gate_fails_slow_and_passes_fast():
    slow = voices_file(OUT, sec_per_chars=0.30, **pacing_kw())
    rc, err, out, work = run_synth_script("pace-slow", slow, PACE_SLOW, "--no-cache")
    assert rc == 1, (rc, err[-3000:])
    assert "pacing gate [brisk]" in err and "words/s" in err, err[-3000:]
    assert not (out / "timing.json").exists()
    fast = voices_file(OUT, **pacing_kw())
    rc, err, out, work = run_synth_script("pace-fast", fast, PACE_SLOW, "--no-cache")
    assert rc == 0, err[-3000:]
    pm = json.loads((work / "qa.json").read_text())["pacing"]
    assert pm["verdict"] in ("pass", "warn") and pm["words_per_sec"] >= 2.0, pm


def test_pause_budget_gate():
    """Four 500 ms designed pauses exceed max_count 2 for the brisk profile."""
    scenes = [{"id": f"b{i}", "speaker": "speaker_a" if i % 2 else "speaker_b", "pause_class": "dramatic",
               "text": f"This line number {i} is only a budget test, so let it be long enough."}
              for i in range(1, 5)]
    script = {"id": "pace-budget", "version": 1, "meta": {"format": "serial-narrated"}, "scenes": scenes}
    v = voices_file(OUT, **pacing_kw())
    rc, err, out, work = run_synth_script("pace-budget", v, script, "--no-cache")
    assert rc == 1, (rc, err[-3000:])
    assert "pause budget:" in err and "max 2" in err, err[-3000:]
    pm = json.loads((work / "qa.json").read_text())["pacing"]
    assert pm["designed_pauses_ge_min"] == 3, pm   # the last scene has no following pause


def test_atempo_speedup_is_applied_and_logged():
    """A take just under the floor is sped up (max 1.12x), and the factor is in QA."""
    prof = {**PROFILES["brisk"], "atempo": {"enabled": True, "max": 1.12}}
    v = voices_file(OUT, sec_per_chars=0.13, pacing={"brisk": prof}, pace_profile="brisk")
    rc, err, out, work = run_synth_script("pace-atempo", v, PACE_SLOW, "--no-cache")
    assert rc == 0, err[-3000:]
    pm = json.loads((work / "qa.json").read_text())["pacing"]
    assert pm["atempo_factor"] == 1.12 and pm["words_per_sec"] >= 2.0, pm
    assert "atempo x1.120 enabled" in err, err[-3000:]


# ----------------------------------------------------------------------------- the narration mix (mix.py)
#
# The mix is driven by a sound-design.json plus a built audio library (tools/sound + tools/music).
# These tests build a MINIMAL pair in a temp dir and point mix.py at it, so they run without those
# generators and without any committed media. The subset below is exactly what mix.py reads.

MIX_LAYOUT = [  # id, beat, pause_class, background, prop, start_sec
    ("s1", "hook", "beat", "kitchen-counter", "mug", 0.4),
    ("s2", "build", "beat", "kitchen-counter", "jar", 3.4),
    ("s3", "rule", "scene", "window-ledge", "jar", 6.4),
    ("s4", "cliffhanger", "beat", "window-ledge", "jar", 10.6),
]
MIX_SCENE_SEC, MIX_TOTAL_SEC = 2.4, 13.0


def _sound_design() -> dict:
    """The subset of sound-design.json that mix.py reads (levels, ducks, fades, masters)."""
    return {
        "library_reference_lufs": -16.0,
        "music": {"default": "bed-warm", "by_emotion": {"curiosity": "bed-curious"},
                  "bed_db": -22.0, "duck_db": -12.0, "duck_attack_sec": 0.15, "duck_release_sec": 0.4,
                  "swell_db": 4.0, "swell_min_pause_sec": 0.9, "fade_in_sec": 0.4, "fade_out_sec": 1.2,
                  "end_swell_db": -14.0, "end_swell_sec": 1.0},
        "ambience": {"level_db": -30.0, "crossfade_sec": 0.6, "fade_in_sec": 0.8, "fade_out_sec": 1.5,
                     "by_background": {"kitchen-counter": "room", "window-ledge": "outdoor"}},
        "sfx": {"transition": {"level_db": -14.0},
                "prop_entrance": {"level_db": -12.0, "default": "pop", "by_prop": {"jar": "pop", "mug": "pop"}},
                "end_card": [{"cue": "chime", "level_db": -14.0, "at_sec": 0.0},
                             {"cue": "sting-end", "level_db": -12.0, "at_sec": 0.0}]},
        "roomtone": {"target_lufs": -48.0, "crossfade_sec": 0.3, "fade_in_sec": 0.5, "fade_out_sec": 0.8,
                     "enabled_for": ["serial-narrated"]},
        "formats": {"comic": {"loudness_lufs": -16.0, "true_peak_db": -1.5},
                    "serial-narrated": {"loudness_lufs": -14.0, "true_peak_db": -1.0,
                                        "duck_attack_sec": 0.15, "duck_release_sec": 0.4,
                                        "cliffhanger_cue": "chime"}},
    }


def _write_cue(path: Path, seconds: float, freq: float = 220.0, noise: float = 0.3) -> Path:
    """A small library cue: a tone bed with a noise layer, AAC-encoded exactly like the built library."""
    path.parent.mkdir(parents=True, exist_ok=True)
    n = int(seconds * 48000)
    rng = np.random.default_rng(int(freq))
    t = np.arange(n) / 48000
    x = 0.4 * np.sin(2 * np.pi * freq * t) + noise * rng.standard_normal(n) / 6
    x = np.clip(x, -1, 1).astype(np.float32)
    wav = path.with_suffix(".wav")
    sf.write(str(wav), x, 48000, subtype="FLOAT")
    p = subprocess.run(["ffmpeg", "-y", "-v", "error", "-i", str(wav), "-c:a", "aac", "-b:a", "128k",
                        "-movflags", "+faststart", str(path)], capture_output=True, text=True)
    wav.unlink(missing_ok=True)
    assert p.returncode == 0, p.stderr[-800:]
    return path


def mix_library(audio_dir: Path) -> Path:
    """A minimal but complete generated library: bed, two ambiences and the four cues the plan can use."""
    for name, sec, f in (("music/bed-warm", 6.0, 110.0), ("music/bed-curious", 6.0, 130.0),
                         ("music/sting-end", 2.0, 523.25),
                         ("ambience/room", 6.0, 150.0), ("ambience/outdoor", 6.0, 190.0),
                         ("sfx/whoosh", 0.62, 400.0), ("sfx/chime", 1.2, 880.0), ("sfx/pop", 0.6, 700.0)):
        _write_cue(audio_dir / f"{name}-0.m4a", sec, f)
    return audio_dir


def mix_fixture(name: str, room_tone: str = "none", qa: dict | None = None) -> tuple[Path, Path, Path]:
    """A 13 s, 4-scene serial-narrated reel with synthesised speech + its own sound design and library."""
    d = OUT / name
    shutil.rmtree(d, ignore_errors=True)
    d.mkdir(parents=True, exist_ok=True)
    sr = 48000
    scenes, timing_scenes = [], {}
    track = np.zeros(int(MIX_TOTAL_SEC * sr) + 1, dtype=np.float32)
    for i, (sid, beat, pc, bg, prop, start) in enumerate(MIX_LAYOUT):
        scenes.append({"id": sid, "speaker": "speaker_a", "mode": "narration", "beat": beat,
                       "pause_class": pc, "text": "A test line", "visual": {"background": bg, "prop": prop}})
        timing_scenes[sid] = {"startSec": start, "durationSec": MIX_SCENE_SEC}
        n = int(MIX_SCENE_SEC * sr)
        t = np.arange(n) / sr
        f0 = 140 + 30 * i
        sig = (0.6 * np.sin(2 * np.pi * f0 * t) + 0.3 * np.sin(2 * np.pi * 2 * f0 * t)
               + 0.1 * np.sin(2 * np.pi * 3 * f0 * t))
        env = np.clip(np.minimum(t / 0.08, (MIX_SCENE_SEC - t) / 0.08), 0, 1)
        env *= 0.75 + 0.25 * np.sin(2 * np.pi * 3.5 * t)
        i0 = int(start * sr)
        track[i0:i0 + n] += (sig * env).astype(np.float32)
    track *= 10 ** ((-16.0 - ttslib.lufs(track, sr)) / 20)
    if room_tone == "bed":
        bed, _rep = ttslib.room_tone_bed(MIX_TOTAL_SEC + 1.0 / sr, sr, {"target_lufs": -48.0,
                                                                       "fade_in_sec": 0.0,
                                                                       "fade_out_sec": 0.0})
        track = track + bed[: len(track)]
    sf.write(str(d / "dialogue.wav"), np.clip(track, -1, 1), sr, subtype="PCM_16")
    (d / "script.json").write_text(json.dumps(
        {"id": name, "version": 4, "meta": {"format": "serial-narrated", "emotion": "curiosity"},
         "scenes": scenes}, ensure_ascii=False))
    (d / "timing.json").write_text(json.dumps(
        {"version": 2, "audio": "dialogue.wav", "totalSec": MIX_TOTAL_SEC, "scenes": timing_scenes}))
    if qa is not None:
        (d / "qa.json").write_text(json.dumps(qa))
    design = d / "sound-design.json"
    design.write_text(json.dumps(_sound_design(), indent=1))
    audio = mix_library(d / "audio")
    return d, design, audio


def _point_mix_at(design: Path, audio: Path):
    mix.CFG_PATH, mix.AUDIO = design, audio


def run_mix(d: Path, design: Path, audio: Path, *extra: str) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items()
           if k not in ("GEMINI_API_KEY", "SARVAM_API_KEY", "ELEVENLABS_API_KEY")}
    p = subprocess.run([sys.executable, str(TTS / "mix.py"), str(d), str(d / "script.json"),
                        "--sound-design", str(design), "--audio-dir", str(audio), *extra],
                       capture_output=True, text=True, env=env, cwd=TTS)
    assert p.returncode == 0, (p.returncode, p.stdout[-2000:], p.stderr[-2000:])
    return p


def test_mix_cue_plan_beats_only():
    """One whoosh, one cliffhanger chime, one end-card music sting, one prop cue; nothing per cut."""
    d, design, audio = mix_fixture("mix-cues")
    _point_mix_at(design, audio)
    m = mix.load_inputs(d)
    layout = mix.video_layout(m["timing"], m["script"])
    plan = mix.plan_cues(m["script"], m["scenes"], m["cfg"], m["format"], MIX_TOTAL_SEC, 48000,
                         end_card_start=layout["end_card_start_sec"], clip_sec=layout["video_sec"] + 1.0 / 30)
    cues = plan["cues"]
    got = [c["cue"] for c in cues]
    assert got.count("whoosh-0") == 1 and got.count("chime-0") == 1 and got.count("pop-0") == 1, got
    assert got.count("sting-end-0") == 1, got
    cfg = mix.sound_design()
    whoosh = next(c for c in cues if c["cue"] == "whoosh-0")
    wd = len(ttslib.decode_audio(mix.cue_file("sfx", "whoosh", 0), 48000)) / 48000
    assert whoosh["key"] == "sfx.transition"
    assert abs(whoosh["at_sec"] - (10.6 - wd / 2)) < 0.02, whoosh   # straddles the s3 -> s4 break
    assert whoosh["level_db"] == cfg["sfx"]["transition"]["level_db"]
    chime = next(c for c in cues if c["cue"] == "chime-0")
    cd = len(ttslib.decode_audio(mix.cue_file("sfx", "chime", 0), 48000)) / 48000
    assert chime["key"] == "sfx.end_card" and abs(chime["at_sec"] - (MIX_TOTAL_SEC - cd)) < 0.02, chime
    assert chime["level_db"] == cfg["sfx"]["end_card"][0]["level_db"]
    # the sting is the other sfx.end_card entry, a MUSIC cue under the card, not a second chime
    sting = next(c for c in cues if c["cue"] == "sting-end-0")
    assert sting["key"] == "music.end_card_sting" and sting["kind"] == "music", sting
    assert abs(sting["at_sec"] - layout["end_card_start_sec"]) < 0.02, sting
    assert sting["level_db"] == cfg["sfx"]["end_card"][1]["level_db"] == -12, sting
    assert "music/sting-end" in sting["file"], sting
    prop = next(c for c in cues if c["cue"] == "pop-0")
    assert prop["key"] == "sfx.prop_entrance" and abs(prop["at_sec"] - 3.4) < 0.01, prop
    assert prop["level_db"] == cfg["sfx"]["prop_entrance"]["level_db"]
    # no transition at the ordinary s1 -> s2 or s2 -> s3 breaks
    assert not [c for c in cues if c["key"] == "sfx.transition" and c["at_sec"] < 10.0], cues
    # the hook's prop is not a build/rule beat, so it is deliberately skipped
    assert any(s.get("scene") == "s1" and s.get("cue") == "prop_entrance" for s in plan["skipped"]), plan


def test_mix_levels_and_master():
    """Library levels land on ref + level (+/-0.5 dB) and the master is -14 LUFS / <= -1 dBTP."""
    d, design, audio = mix_fixture("mix-run")
    _point_mix_at(design, audio)
    before = {"timing": (d / "timing.json").read_bytes(), "dialogue": (d / "dialogue.wav").read_bytes()}
    run_mix(d, design, audio)
    # the renderer contract: timing.json and dialogue.wav are inputs, never rewritten by the mix
    assert (d / "timing.json").read_bytes() == before["timing"]
    assert (d / "dialogue.wav").read_bytes() == before["dialogue"]
    assert (d / "narration-mix.wav").exists()
    plan = json.loads((d / "mix.plan.json").read_text())
    cfg = mix.sound_design(design)
    ref = float(cfg["library_reference_lufs"])
    bed_db, amb_db = float(cfg["music"]["bed_db"]), float(cfg["ambience"]["level_db"])
    sr = 48000
    m = mix.load_inputs(d)
    voice = ttslib.read_mono(m["wav"])[0]
    n, dur = len(voice), len(voice) / sr

    # the plan's own arithmetic: gain = (ref - measured) + level, so the cue lands at ref + level
    assert abs(plan["music"]["landed_lufs"] - (ref + bed_db)) < 1e-6, plan["music"]
    assert abs(plan["music"]["gain_db"] - (ref - plan["music"]["measured_lufs"] + bed_db)) < 0.05
    # an independent measurement of each gain chain, with the artistic envelope switched off
    quiet = copy.deepcopy(cfg)
    quiet["music"].update({"swell_db": 0, "fade_in_sec": 0, "fade_out_sec": 0, "end_swell_db": None})
    bed = mix.build_bed(quiet, m["script"], d, dur, n, sr, m["scenes"])
    assert abs(ttslib.lufs(bed["audio"], sr) - (ref + bed_db)) <= 0.5, ttslib.lufs(bed["audio"], sr)
    quiet = copy.deepcopy(cfg)
    quiet["ambience"].update({"fade_in_sec": 0, "fade_out_sec": 0})
    amb = mix.build_ambience(quiet, m["script"], m["scenes"], dur, n, sr)
    assert abs(ttslib.lufs(amb["audio"], sr) - (ref + amb_db)) <= 0.5, ttslib.lufs(amb["audio"], sr)
    # every sfx cue re-measures at ref + its config level after the recorded gain
    keys = {"sfx.transition": cfg["sfx"]["transition"]["level_db"],
            "sfx.prop_entrance": cfg["sfx"]["prop_entrance"]["level_db"],
            "sfx.end_card": cfg["sfx"]["end_card"][0]["level_db"],
            "music.end_card_sting": cfg["sfx"]["end_card"][1]["level_db"]}
    assert len(plan["sfx"]) == 4, plan["sfx"]
    for c in plan["sfx"]:
        assert abs(c["level_db"] - keys[c["key"]]) < 1e-6, c
        landed_audio = ttslib.decode_audio(ttslib.REPO / c["file"], sr)
        landed = ttslib.lufs(landed_audio * 10 ** (c["gain_db"] / 20), sr)
        assert abs(landed - (ref + keys[c["key"]])) <= 0.5, (c["cue"], landed)
    # the delivered plan places the sting once, as a music cue, under the end card; the chime stays put
    planned = plan["cue_plan"]["cues"]
    sting = [c for c in planned if c["cue"] == "sting-end-0"]
    assert len(sting) == 1 and sting[0]["kind"] == "music", planned
    assert abs(sting[0]["at_sec"] - plan["layout"]["end_card_start_sec"]) < 0.02, sting
    assert sting[0]["at_sec"] > plan["speech_sec"], sting
    chime = [c for c in planned if c["key"] == "sfx.end_card"]
    assert len(chime) == 1 and chime[0]["cue"] == "chime-0", planned

    assert abs(plan["master"]["I"] - float(cfg["formats"]["serial-narrated"]["loudness_lufs"])) <= 0.5, plan["master"]
    assert plan["master"]["TP"] <= float(cfg["formats"]["serial-narrated"]["true_peak_db"]) + 0.05, plan["master"]
    assert 6.0 <= plan["duck"]["peak_2s_db"] <= 18.0, plan["duck"]   # audio-ducking playbook range
    assert plan["duck"]["attack_ms"] == 150 and plan["duck"]["release_ms"] == 400, plan["duck"]

    # room tone: the fixture is digital zero between lines, the mix never is
    assert plan["room_tone"]["added"] is True and plan["room_tone"]["dialogue"]["digital_zero_frames"] > 0
    out = ttslib.read_mono(d / "narration-mix.wav")[0]
    assert ttslib.count_zero_frames(out, sr) == 0, ttslib.count_zero_frames(out, sr)
    tone, _r = ttslib.room_tone_bed(dur, sr, cfg["roomtone"])
    assert ttslib.count_zero_frames(tone, sr) == 0
    assert abs(plan["room_tone"]["landed_lufs"] - float(cfg["roomtone"]["target_lufs"])) <= 0.5


def test_mix_auto_room_tone_uses_only_an_explicit_qa():
    """--room-tone auto trusts qa.json only via --qa / --work; a stale one beside the reel is ignored and the
    track is measured instead, so it can never add or suppress a bed by accident."""
    d, design, audio = mix_fixture("mix-autobed", room_tone="bed", qa={"room_tone": {"enabled": True}})
    _point_mix_at(design, audio)
    sr = 48000
    voice = ttslib.read_mono(d / "dialogue.wav")[0]
    assert ttslib.count_zero_frames(voice, sr) == 0, "the fixture must already be covered by room tone"
    run_mix(d, design, audio, "--room-tone", "auto")  # qa.json is in the reel dir, but not named
    rt = json.loads((d / "mix.plan.json").read_text())["room_tone"]
    assert rt["qa"] is None and "no qa given" in rt["why"], rt
    assert rt["added"] is False and rt["dialogue"]["digital_zero_frames"] == 0, rt
    assert not (d / "stems" / "roomtone.wav").exists(), "a second bed was mixed"

    run_mix(d, design, audio, "--room-tone", "auto", "--qa", str(d / "qa.json"))
    rt = json.loads((d / "mix.plan.json").read_text())["room_tone"]
    assert rt["added"] is False and rt["qa_enabled"] is True and rt["qa"].endswith("qa.json"), rt
    assert rt["why"].startswith("qa.json says room_tone.enabled"), rt
    run_mix(d, design, audio, "--room-tone", "auto", "--work", str(d))
    assert json.loads((d / "mix.plan.json").read_text())["room_tone"]["qa_enabled"] is True
    assert ttslib.count_zero_frames(ttslib.read_mono(d / "narration-mix.wav")[0], sr) == 0


def test_sound_design_merges_a_pack_override():
    """A pack's sound/sound-design.json is a PARTIAL override: it merges onto the renderer's base, and a
    list of entries (sfx.end_card) merges item by item so a cue's level survives an at_sec override."""
    d, design, audio = mix_fixture("mix-merge")
    base = json.loads(design.read_text())
    pack = {"music": {"default": "bed-curious"},
            "sfx": {"end_card": [{"cue": "chime", "at_sec": 0.45}]}}   # no level_db on purpose
    override = d / "pack-sound-design.json"
    override.write_text(json.dumps(pack))
    mixed = mix._deep_merge(base, pack)
    assert mixed["music"]["default"] == "bed-curious" and mixed["music"]["bed_db"] == base["music"]["bed_db"]
    assert mixed["sfx"]["end_card"][0] == {"cue": "chime", "level_db": -14.0, "at_sec": 0.45}
    assert mixed["sfx"]["end_card"][1] == base["sfx"]["end_card"][1], "untouched entries stay"
    # through the real loader: the base comes from CFG_PATH, the override from --sound-design
    saved = mix.CFG_PATH, mix.DESIGN_OVERRIDE
    try:
        mix.CFG_PATH, mix.DESIGN_OVERRIDE = design, override
        cfg = mix.sound_design(mix.DESIGN_OVERRIDE)
    finally:
        mix.CFG_PATH, mix.DESIGN_OVERRIDE = saved
    assert cfg["library_reference_lufs"] == -16.0 and cfg["music"]["default"] == "bed-curious"
    assert cfg["sfx"]["end_card"][0]["level_db"] == -14.0


def test_cache_key_legacy_comic_and_narrated():
    """Plain items keep the pre-narration key (their cached takes still hit); narration items do not, and a
    pause_class-only edit reuses a narration take."""
    model = {"model": "bulbul:v3"}
    text, params, seed = "Oh fine then", {"pace": 1.0}, 7
    legacy = {"engine": "sarvam", "model": model, "seed": seed, "text": text, "turns": None,
              "params": params, "dialogue_params": None}
    want = hashlib.sha256(json.dumps(legacy, sort_keys=True, ensure_ascii=False).encode()).hexdigest()
    assert ttslib.cache_key("sarvam", model, {"text": text, "params": params, "seed": seed}) == want
    turns = [{"scene_id": "s1", "text": text, "params": params}]
    legacy_turns = {"engine": "sarvam", "model": model, "seed": seed, "text": None, "turns": turns,
                    "params": None, "dialogue_params": {"a": 1}}
    want_turns = hashlib.sha256(json.dumps(legacy_turns, sort_keys=True, ensure_ascii=False)
                                .encode()).hexdigest()
    assert ttslib.cache_key("sarvam", model, {"turns": turns, "dialogue_params": {"a": 1},
                                              "seed": seed}) == want_turns

    narr = {"text": text, "params": params, "seed": seed, "mode": "narration", "pause_class": "beat",
            "pause_ms": 600}
    k = ttslib.cache_key("sarvam", model, narr)
    assert ttslib.cache_key("sarvam", model, {**narr, "pause_class": "dramatic", "pause_ms": 1200}) == k
    assert k != want, "a narration item must not consume a plain cache entry"
    # a dialogue item without any narration field asks for exactly the plain audio, so it may reuse it
    mode_only = {"text": text, "params": params, "seed": seed, "mode": "narration"}
    assert ttslib.cache_key("sarvam", model, mode_only) != want
    assert ttslib.cache_key("sarvam", model, {**mode_only, "mode": "dialogue"}) == want
    # turns that carry a narration field switch to the narrated signature, and pauses still do not re-key
    t = [{"scene_id": "s1", "text": text, "params": params, "pause_class": "beat", "pause_ms": 600}]
    assert ttslib.cache_key("sarvam", model, {"turns": t}) == ttslib.cache_key(
        "sarvam", model, {"turns": [{**t[0], "pause_class": "scene", "pause_ms": 1800}]})


# ----------------------------------------------------------------------------- cut safety, clip gate, continuity

def test_clip_gate_catches_chopped_onset():
    """A segment whose speech starts at sample 0 fails the gate; one with a kept margin passes."""
    sr = 48000
    t = np.arange(int(0.6 * sr)) / sr
    tone = (0.3 * np.sin(2 * np.pi * 180 * t)).astype(np.float32)
    chopped = ttslib.clip_gate(tone, sr)
    assert not chopped["ok"] and chopped["head"] > 0.5 and "head" in chopped["reason"], chopped
    padded = ttslib.clip_gate(np.concatenate([np.zeros(int(0.08 * sr), np.float32), tone,
                                              np.zeros(int(0.1 * sr), np.float32)]), sr)
    assert padded["ok"] and padded["head"] < 0.01 and padded["tail"] < 0.01, padded
    # a chopped TAIL is caught too
    tail = ttslib.clip_gate(np.concatenate([tone, np.zeros(int(0.002 * sr), np.float32)]), sr)
    assert not tail["ok"] and "tail" in tail["reason"], tail

    # end to end: a scene boundary inside one merged take with only a 30 ms micro-gap -> the cut has no room,
    # so the slice's edge holds speech and the build must fail, listing the segment.
    script = {"id": "clip-gate", "version": 1,
              "meta": {"format": "serial-narrated", "pace_profile": "story-slow"},
              "scenes": [
                  {"id": "s1", "speaker": "speaker_b", "text": "The first line right here,"},
                  {"id": "s2", "speaker": "speaker_b", "text": "The second line right here."},
                  {"id": "s3", "speaker": "speaker_a", "text": "The third line right here."}]}
    v = voices_file(OUT, accept_worker_asr_words=True, comma_gap=0.03)
    rc, err, out, work = run_synth_script("clip-gate", v, script, "--no-cache",
                                          "--strategy", "multi-speaker", "--merge-same-speaker")
    assert rc == 1, (rc, err[-2000:])
    assert "clip gate:" in err and "RMS/peak" in err, err[-2500:]
    assert not (out / "timing.json").exists(), "a chopped take must never be written"
    gate = json.loads((work / "qa.json").read_text())["clip_gate"]
    assert gate["failures"] and gate["max_ratio"] == 0.04 and gate["edge_ms"] == 20.0, gate
    assert any(not row["ok"] for row in gate["segments"].values()), gate


def test_cut_margins_energy_minimum_and_fades():
    """A cut sits at an energy minimum between words, with >=80 ms after the earlier word and >=60 ms before
    the later one; a word pair with no quiet point refuses to be cut at all."""
    sr = 16000

    def tone(sec):
        return (0.3 * np.sin(2 * np.pi * 160 * np.arange(int(sr * sec)) / sr)).astype(np.float32)

    audio = np.concatenate([np.zeros(int(0.5 * sr), np.float32), tone(0.5),
                            np.zeros(int(0.5 * sr), np.float32), tone(0.5), np.zeros(int(0.5 * sr), np.float32)])
    words = [{"word": "first", "start": 0.5, "end": 1.0}, {"word": "second", "start": 1.5, "end": 2.0}]
    got = ttslib.cuts_from_words_detailed(words, ["first", "second"], audio, sr)
    assert got, "a 500 ms gap must be cuttable"
    cuts, spans = got
    assert spans[0]["mode"] == "margins" and spans[0]["tail_margin_ms"] >= 80 and spans[0]["pre_margin_ms"] >= 60, spans
    assert 1.08 <= cuts[0] <= 1.44, cuts
    i = int(cuts[0] * sr)
    assert float(np.max(np.abs(audio[i - 320: i + 320]))) < 1e-6, "the cut must sit in the silence, not on a word"

    # words that run together (no quiet point) are never cut
    flat = np.full(sr * 3, 0.1, np.float32)
    assert ttslib.cuts_from_words_detailed(words, ["first", "second"], flat, sr) is None

    # a boundary INSIDE a merged ASR token is snapped to a real inter-word gap, never through the word
    merged = [{"word": "so", "start": 0.0, "end": 1.0},
              {"word": "didthatthen", "start": 1.4, "end": 2.4},
              {"word": "work", "start": 2.4, "end": 3.0}]
    audio2 = np.concatenate([tone(1.0), np.zeros(int(0.4 * sr), np.float32), tone(2.0)])
    got2 = ttslib.cuts_from_words_detailed(merged, ["so did that", "then work"], audio2, sr)
    assert got2, "the cut must snap to the 1.0-1.4 s gap"
    assert 1.08 <= got2[0][0] <= 1.34, got2
    assert not (1.42 <= got2[0][0] <= 2.38), "never cut inside the merged word"
    # the shorter-gap branch still cuts between the words, at the minimum
    tight = [{"word": "aa", "start": 0.0, "end": 1.0}, {"word": "bb", "start": 1.1, "end": 2.0}]
    audio3 = np.concatenate([tone(1.0), np.zeros(int(0.1 * sr), np.float32), tone(1.0)])
    got3 = ttslib.cuts_from_words_detailed(tight, ["aa", "bb"], audio3, sr)
    assert got3 and got3[1][0]["mode"] == "short_gap" and 1.0 <= got3[0][0] <= 1.1, got3

    # fades: 5-10 ms at both edges, nothing in the middle
    y = ttslib.fade_edges(np.ones(4800, np.float32), 48000, ms=8)
    assert y[0] == 0.0 and y[-1] == 0.0 and y[2400] == 1.0, (y[0], y[-1])
    assert y[383] > 0.9 and y[-384] > 0.9


def test_same_speaker_same_take_split_keeps_natural_gap():
    """Two scenes of one speaker from ONE take are not re-cut and get no inserted pause class: the take's own
    400 ms gap survives a comma/beat class, while a deliberate dramatic pause is still honoured."""
    script = {"id": "same-take", "version": 1,
              "meta": {"format": "serial-narrated", "pace_profile": "natural"},
              "scenes": [
                  {"id": "w1", "speaker": "speaker_b", "pause_class": "beat",
                   "text": "The first line sits right here, this is a test line."},
                  {"id": "w2", "speaker": "speaker_b", "pause_class": "comma",
                   "text": "The second line sits right here, this one is a test."},
                  {"id": "h1", "speaker": "speaker_a", "pause_class": "beat",
                   "text": "The third line sits right here, this one is a test."}]}
    v = voices_file(OUT, sec_per_chars=0.095, **pacing_kw("natural"))
    rc, err, out, work = run_synth_script("same-take", v, script, "--no-cache", "--strategy", "per-speaker")
    assert rc == 0, err[-3000:]
    assert "same take, natural gap" in err and "ms kept" in err, err[-3000:]
    sc = json.loads((out / "timing.json").read_text())["scenes"]
    gap = sc["w2"]["startSec"] - (sc["w1"]["startSec"] + sc["w1"]["durationSec"])
    assert abs(gap - 0.4) < 0.03, f"the take's own gap must survive, not the 450 ms beat: {gap}"
    rows = {e["id"]: e for e in json.loads((work / "qa.json").read_text())["timeline"]}
    assert rows["w2"]["how"] == "same_take" and rows["w2"]["pause_target_ms"] is None, rows["w2"]
    assert rows["h1"]["how"] == "turn_gap" and abs(rows["h1"]["gap_before"] - 0.35) < 0.03, rows["h1"]
    assert rows["w2"]["clip_gate"]["ok"]
    seams = json.loads((work / "qa.json").read_text())["jitter"]["seams"]
    assert any(s["from"] == "w1" and s["to"] == "w2" and s["same_speaker"] for s in seams), seams

    # a designed pause inside one take is NOT overridden
    script2 = copy.deepcopy(script)
    script2["id"] = "same-take-dramatic"
    script2["scenes"][0]["pause_class"] = "dramatic"
    rc, err, out, work = run_synth_script("same-take-dramatic", v, script2, "--no-cache", "--strategy", "per-speaker")
    assert rc == 0, err[-3000:]
    sc = json.loads((out / "timing.json").read_text())["scenes"]
    gap = sc["w2"]["startSec"] - (sc["w1"]["startSec"] + sc["w1"]["durationSec"])
    assert abs(gap - 0.7) < 0.03, f"a dramatic 700 ms pause must be placed exactly: {gap}"
    rows = {e["id"]: e for e in json.loads((work / "qa.json").read_text())["timeline"]}
    assert rows["w2"]["how"] == "pause_class" and rows["w2"]["pause_target_ms"] == 700, rows["w2"]


NATURAL_SCRIPT = {**PACE_SLOW, "id": "natural", "meta": {"format": "serial-narrated",
                                                        "pace_profile": "natural"}}


def test_natural_default_run():
    """The default profile assembles a dialogue take at a human pace: 350 ms turn gap, no atempo, in-band
    words/s, and qa.json records the profile and the atempo factor 1.0."""
    script = {**NATURAL_SCRIPT,
              "scenes": [
                  {"id": "a1", "speaker": "speaker_a", "pause_class": "beat",
                   "text": "This line is a test of speaking at a natural rate, so let it be long."},
                  {"id": "a2", "speaker": "speaker_b", "pause_class": "beat",
                   "text": "The next line should feel the same way too, so let it be long."}]}
    rc, err, out, work = run_synth_script("natural", voices_file(OUT, sec_per_chars=0.11,
                                                                **pacing_kw("natural")), script,
                                          "--no-cache", "--strategy", "per-speaker")
    assert rc == 0, err[-3000:]
    assert "pacing [natural]" in err and "atempo x" not in err, err[-3000:]
    sc = json.loads((out / "timing.json").read_text())["scenes"]
    gap = sc["a2"]["startSec"] - (sc["a1"]["startSec"] + sc["a1"]["durationSec"])
    assert abs(gap - 0.35) < 0.03, gap
    pm = json.loads((work / "qa.json").read_text())["pacing"]
    assert pm["profile"] == "natural" and pm["atempo_factor"] == 1.0, pm
    assert 1.7 <= pm["words_per_sec"] <= 2.6, pm
    assert pm["words_per_sec_max"] == 2.6 and pm["words_per_sec_rushed"] == 2.3, pm
    assert pm["words"] > 0, "the spoken-word count is script-agnostic"


def test_pacing_gate_two_sided():
    """The gate fails a rushed take as well as a slow one."""
    v = voices_file(OUT, sec_per_chars=0.03, **pacing_kw("natural"))
    rc, err, out, work = run_synth_script("natural-rushed", v, NATURAL_SCRIPT, "--no-cache")
    assert rc == 1, (rc, err[-3000:])
    assert "rushed" in err and "words/s >" in err, err[-3000:]
    assert not (out / "timing.json").exists()
    pm = json.loads((work / "qa.json").read_text())["pacing"]
    assert pm["words_per_sec"] > 2.6 and pm["verdict"] == "fail", pm

    slow = voices_file(OUT, sec_per_chars=0.15, **pacing_kw("natural"))
    rc, err, out, work = run_synth_script("natural-slow", slow, NATURAL_SCRIPT, "--no-cache")
    assert rc == 1 and "words/s <" in err, (rc, err[-3000:])

    ok = voices_file(OUT, sec_per_chars=0.11, **pacing_kw("natural"))
    rc, err, out, work = run_synth_script("natural-ok", ok, NATURAL_SCRIPT, "--no-cache")
    assert rc == 0, err[-3000:]
    pm = json.loads((work / "qa.json").read_text())["pacing"]
    assert 1.7 <= pm["words_per_sec"] <= 2.6 and pm["verdict"] in ("pass", "warn"), pm


def test_per_model_quota_fallback():
    """A model at its quota fails; the runner spends the fallback model's quota instead, with its own cache
    key, and qa.json counts items/requests PER MODEL."""
    script = {**SCRIPT, "id": "quota-fallback",
              "meta": {"format": "serial-narrated", "tts_model": "pro"}}
    models = {"pro": {"model": "fake-pro"}, "lite": {"model": "fake-lite"}}
    v = voices_file(OUT, models=models, fallback_model="fake-lite", quota_error_models=["fake-pro"])
    rc, err, out, work = run_synth_script("quota-fallback", v, script, "--no-cache")
    assert rc == 0, err[-3000:]
    assert "quota error on fake-pro -> retrying" in err and "fake-lite" in err, err[-3000:]
    qa = json.loads((work / "qa.json").read_text())
    models_used = qa["cost"]["fake"]["models"]
    assert models_used["fake-pro"]["failed"] >= 1 and models_used["fake-lite"]["ok"] >= 1, models_used
    assert models_used["fake-lite"]["fallback_from"] == "fake-pro", models_used
    assert qa["cost"]["fake"]["fallback_model"] == "fake-lite"
    jobs = sorted((work / "jobs").glob("job_*.json"))
    assert len(jobs) == 2, [j.name for j in jobs]
    seen = [(json.loads(f.read_text())["model"] or {}).get("model") for f in jobs]
    assert seen == ["fake-pro", "fake-lite"], (seen, "the fallback is a second batch on the other model")
    assert (out / "timing.json").exists()


def main() -> int:
    tests = [(k, v) for k, v in globals().items() if k.startswith("test_") and callable(v)]
    bad = 0
    for name, fn in tests:
        try:
            fn()
            print(f"PASS {name}")
        except Exception as e:  # noqa: BLE001
            bad += 1
            print(f"FAIL {name}: {type(e).__name__}: {e}")
    print(f"{len(tests) - bad}/{len(tests)} passed")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
