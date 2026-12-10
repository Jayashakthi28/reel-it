"""Fake TTS engine for tests (the ttslib worker protocol, plus the v0.4 narration result fields).
Stdlib only, no network, no model.

Each line becomes a sine tone at params.freq Hz lasting SEC_PER_CHAR per character (tags stripped) plus
COMMA_GAP of silence at every comma or full stop (a within-turn pause; `dialogue_params.comma_gap` overrides,
so a test can simulate a micro-gap that must not be cut). Dialogue items concatenate the turns with the
between-turn gaps in dialogue_params.gaps (default [0.4, 1.2, ...]); `dialogue_params.silence_after`
(a list of seconds) overrides them so tests can synthesise designed pauses. Returns `segments: null`
unless dialogue_params.report_segments is true. `dialogue_params.continuous: true` removes every silence
gap (within and between turns) so no alignment method can split the audio -> synth.py must fall back to
single-line mode. `dialogue_params.no_lead: true` starts the audio on speech (a take edge that needs
padding). `dialogue_params.quota_error_models: [..]` makes this model answer like an exhausted quota, so
the runner must spend the fallback model. `chars` = characters sent. If params.fail is true the item fails.
v0.4: echoes `breath` and reports `requested_pauses`, `emitted_pauses` and a `chunk_timeline` built from
the measured spans/gaps (mode and pause_class are echoed from the request).
For redaction tests it prints the value of $FAKE_TEST_API_KEY (a dummy, never a real key) to stderr.
"""

import json
import math
import os
import re
import struct
import sys
import wave

SR = 24000
SEC_PER_CHAR = 0.08
COMMA_GAP = 0.1
TAG_RE = re.compile(r"\[[^\]]*\]")


def tone(text: str, freq: float, gaps: bool = True, sec_per_char: float = SEC_PER_CHAR,
         comma_gap: float = COMMA_GAP) -> list[float]:
    """A sine 'utterance'; a short silence after every comma or full stop, as real TTS emits."""
    out: list[float] = []
    parts = [p for p in re.split(r"[.,]\s+", TAG_RE.sub("", text)) if p != ""]
    for k, part in enumerate(parts):
        n = int(SR * sec_per_char * len(part.strip()))
        ramp = int(SR * 0.005)
        for i in range(n):
            env = min(1.0, i / ramp, (n - 1 - i) / ramp) if ramp else 1.0
            out.append(0.3 * env * math.sin(2 * math.pi * freq * i / SR))
        if k < len(parts) - 1 and gaps:
            out.extend([0.0] * int(SR * comma_gap))
    return out


def write(path: str, samples: list[float]) -> None:
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b"".join(struct.pack("<h", int(max(-1, min(1, s)) * 32767)) for s in samples))


def text_chars(text: str) -> int:
    return len(TAG_RE.sub("", text))


def words_for(text: str, start: float, end: float) -> list[dict]:
    """Word-level 'ASR' for the fake engine: the words it actually spoke, timed across the turn."""
    toks = [w for w in TAG_RE.sub("", text).split() if w]
    total = sum(len(w) for w in toks) or 1
    out, cur, span = [], start, max(0.0, end - start)
    for w in toks:
        dur = span * len(w) / total
        out.append({"word": w, "start": round(cur, 3), "end": round(cur + dur, 3)})
        cur += dur
    return out


def requested(entries: list[dict]) -> int:
    # Only an entry with a following turn can have a pause after it (same rule as the Gemini worker).
    return sum(1 for k, e in enumerate(entries) if k + 1 < len(entries)
               and (e.get("pause_class") or int(e.get("pause_ms") or 0) > 0))


def timeline(entries: list[dict], segs: list[dict] | None, audio_sec: float) -> tuple[list[dict], int]:
    """(chunk_timeline, emitted_pauses) from the measured spans, as a real worker would report them."""
    if len(entries) == 1 or not segs:
        rows = [{"chunk_index": 0, "start": 0.0, "end": round(audio_sec, 3), "text_chars": text_chars(entries[0]["text"]),
                 "pause_ms": 0, "pause_class": entries[0].get("pause_class")}]
        return rows, 0
    rows, emitted = [], 0
    for k, (e, s) in enumerate(zip(entries, segs)):
        gap = max(0, round((segs[k + 1]["start"] - s["end"]) * 1000)) if k + 1 < len(segs) else 0
        if k + 1 < len(segs) and gap >= 150:
            emitted += 1
        rows.append({"chunk_index": k, "start": s["start"], "end": s["end"], "text_chars": text_chars(e["text"]),
                     "pause_ms": gap, "pause_class": e.get("pause_class")})
    return rows, emitted


def main() -> None:
    job = json.load(open(sys.argv[1]))
    model = str((job.get("model") or {}).get("model") or "fake-model")
    probe = os.environ.get("FAKE_TEST_API_KEY")
    if probe:
        print(f"[fake] debug: api_key={probe} header Authorization: Bearer {probe} raw {probe}", file=sys.stderr)
    present = [k for k in ("ELEVENLABS_API_KEY", "GEMINI_API_KEY", "SARVAM_API_KEY") if os.environ.get(k)]
    results = []
    for it in job["items"]:
        dp = it.get("dialogue_params") or {}
        # Per-model quota simulation (ADR 0016 amendment 2): a model named here rejects every item with a
        # quota error, so EngineRunner must spend the fallback model's quota instead.
        qfail = set(dp.get("quota_error_models") or []) | set((it.get("params") or {}).get("quota_error_models") or [])
        if model in qfail:
            results.append({"id": it["id"], "ok": False, "out": it["out"], "sr": SR, "gen_sec": 0.0,
                            "error": f"HTTP 429: quota exhausted for {model}: used 10/10 requests today",
                            "chars": 0, "model": model, "attempts": 1, "quota": {"model": model, "used_today": 10}})
            print(f"[fake] {it['id']}: quota exhausted on {model}", file=sys.stderr)
            continue
        r = {"id": it["id"], "ok": True, "out": it["out"], "sr": SR, "gen_sec": 0.0, "error": None,
             "env_keys_present": present, "breath": bool(it.get("breath")), "mode": it.get("mode"),
             "model": model, "attempts": 1}
        if it.get("turns"):
            gaps = dp.get("gaps") or [0.4, 1.2]
            silence_after = dp.get("silence_after")
            continuous = bool(dp.get("continuous"))  # no silence at all -> alignment must fail
            drop = {int(x) for x in (dp.get("drop_turns") or [])}  # omit these turns from the audio (a real TTS drop)
            if "p" in it["id"].split("__")[0]:
                drop = set()  # the patch request is a repair: it speaks every turn it is given
            spc = float(dp.get("sec_per_char", SEC_PER_CHAR))
            cg = float(dp.get("comma_gap", COMMA_GAP))
            audio = [0.0] * (0 if dp.get("no_lead") else int(SR * 0.2))
            segs, asr_words = [], []
            for k, t in enumerate(it["turns"]):
                if k in drop:
                    continue
                st = len(audio) / SR
                audio.extend(tone(t["text"], float(t.get("params", {}).get("freq", 200)), gaps=not continuous,
                                  sec_per_char=spc, comma_gap=cg))
                segs.append({"scene_id": t["scene_id"], "start": round(st, 3), "end": round(len(audio) / SR, 3)})
                asr_words.extend(words_for(t["text"], st, len(audio) / SR))
                later = any(kk not in drop for kk in range(k + 1, len(it["turns"])))
                if later and not continuous:
                    if silence_after:
                        gap = float(silence_after[k % len(silence_after)])
                    else:
                        gap = gaps[k % len(gaps)]
                    audio.extend([0.0] * int(SR * gap))
            audio.extend([0.0] * int(SR * 0.3))
            r["chars"] = sum(len(t["text"]) for t in it["turns"])
            r["segments"] = segs if dp.get("report_segments") else None
            r["asr_words"] = asr_words
            r["requested_pauses"] = requested(it["turns"])
            r["chunk_timeline"], r["emitted_pauses"] = timeline(it["turns"], r["segments"], len(audio) / SR)
        else:
            if it.get("params", {}).get("fail"):
                results.append({"id": it["id"], "ok": False, "error": "forced failure", "chars": 0, "model": model})
                continue
            lead = 0 if it.get("params", {}).get("no_lead") else int(SR * 0.15)
            audio = [0.0] * lead + tone(it["text"], float(it.get("params", {}).get("freq", 200)),
                                        sec_per_char=float(it.get("params", {}).get("sec_per_char", SEC_PER_CHAR))) + [0.0] * int(SR * 0.2)
            r["chars"] = len(it["text"])
            r["requested_pauses"] = requested([it])
            r["emitted_pauses"] = 0
            r["chunk_timeline"], _ = timeline([it], None, len(audio) / SR)
        write(it["out"], audio)
        r["audio_sec"] = len(audio) / SR
        results.append(r)
        print(f"[fake] {it['id']}: {r['audio_sec']:.2f}s", file=sys.stderr)
    json.dump(results, open(job["results"], "w"), indent=1)


if __name__ == "__main__":
    main()
