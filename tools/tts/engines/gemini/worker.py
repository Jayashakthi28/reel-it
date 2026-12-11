"""Gemini TTS worker (paid cloud). Worker protocol: see ttslib.run_engine and this docstring.

    uv run --quiet --project engines/gemini python engines/gemini/worker.py job.json

Plain REST over httpx against generativelanguage.googleapis.com. The key comes from the
GEMINI_API_KEY env var and is sent only in the `x-goog-api-key` header (never in a URL), so it
cannot leak into logs or exception messages. Nothing here logs headers or the key.

Two request APIs (choose with `model.api`, default per model):
  - "interactions"     POST /v1beta/interactions. The current documented TTS API (Gemini 3.8 TTS).
                       Style goes in a per-turn `speech_metadata.style` annotation, separate from the
                       transcript, so stage directions are never read aloud.
  - "generate_content" POST /v1beta/models/<m>:generateContent with speechConfig /
                       multiSpeakerVoiceConfig. The classic API. Older models (2.5 / 3.1 preview) need it;
                       style must be written into the prompt text.

job.model (engines.gemini.model in voices.yaml), all optional except `model`:
  model: gemini-3.8-flash-tts       api: interactions | generate_content
  price: {in_per_m: 0.5, out_per_m: 9.0}   USD per 1M tokens, for cost logging only (check the pricing page)
  tag_style: angle | square | strip  how contract tags like [laughs] are sent (default: angle for interactions)
  timeout_sec: 600   max_retries: 1   quality_retries: 1   max_usd: 1.0 (per job; stop requesting beyond it)
                     (engines.yaml sets 600 s per attempt / 1 retry / 1 regenerate, with
                     engines.gemini.timeout_sec 1500 as the job kill switch. A job that omits them gets the
                     worker's own defaults of 240 s and 4 retries.)
  max_wait_sec: 90   a 429 whose Retry-After is longer (daily quota) fails the item and the rest of the batch
                     at once instead of sleeping for hours
  quota_per_day: 10  free-tier requests/day for THIS model. The counter is kept per model in the file named
                     by $TTS_QUOTA_STATE (set by ttslib.EngineRunner) and reset on a new date; a model at its
                     limit fails the item without sending, so the caller can spend another model's quota.
  quota_reset_local: 13:30  the daily reset (local "HH:MM") assumed when an exhausted model names no time;
                     overridable per model. A 429 that names a retry time ("retry in 7h15m", a Retry-After
                     header) records "exhausted_until" = now + that time instead, survives the date rollover,
                     and later runs fail the batch up front with "quota exhausted until <time>" and send
                     nothing: the local counter can lag the vendor, the vendor's own 429 is the truth.
  estimate_segments: true            dialogue: estimate per-turn segments from silence gaps (else null)

item.params (from voices.yaml voices.<character>.params + emotion/pace tables + scene delivery):
  voice: prebuilt voice name. Either one of the 30 generic voices (e.g. "Charon") or a
         language-specific library voice id (e.g. "ta-in-concierge-6", see GET /v1beta/voices?language_code=ta-IN)
  speaker_name: name used for this character in dialogue transcripts (e.g. "Speaker A")
  persona: optional character/style prompt, e.g. "a warm, quick-witted grandmother who tells stories"
  style:   optional baseline style (voices.yaml, e.g. the ADR 0013 narrator note)
  mood:    optional emotion words (voices.yaml emotion table, e.g. "teasing, amused")
  pace_style: optional pace words (voices.yaml pace table, e.g. "brisk, quick")
  direction: optional per-line acting note (script delivery.direction or v0.4 direction_en)
  The style annotation is "persona; style; mood; pace_style; direction" (empty parts dropped).
item.dialogue_params.scene_prompt: optional overall style prompt for a dialogue item.

Language (from the voices config, injected into job.model by ttslib):
  language_code: ISO 639-1/BCP-47, kept for the record and vendor parity
  language_name: e.g. "English"; it names the language in the prompts ("Read the following English line
                 aloud"), so a wrong value makes the model read the instruction. Unset = no language word.
  filler:        contract tag -> the words the model should actually say, e.g. {hmm: "mmm…"}. The tag
                 itself is never spoken. Default: "<short pause> mmm…".

Narration fields (all optional):
  item.pause_class: comma | beat | dramatic | scene  -> echoed in chunk_timeline
  item.breath: true prepends <breath> to the text; turn-level `breath` works inside dialogue items
  item.pause_tags: true appends <long pause> for dramatic/scene only (synth.py keeps it OFF by default,
                   because it inserts the designed silence itself on the final track)
  item.mode / direction_en: narration|dialogue; direction_en is appended to the style annotation
  Results add requested_pauses, emitted_pauses (measured gaps >= 0.15 s between turns) and chunk_timeline.
  None of that result metadata enters the cache key (ttslib.cache_key).
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import sys
import time
from datetime import datetime, timedelta
from pathlib import Path

import httpx
import numpy as np
import soundfile as sf

BASE = "https://generativelanguage.googleapis.com/v1beta"
RETRY_STATUS = {408, 429, 500, 502, 503, 504}
TAG_RE = re.compile(r"\[([^\]]*)\]")
NORM_RE = re.compile(r"[\s​-‍\.,!?;:'\"“”‘’()\[\]{}\-–—…।|<>/\\*_~`]+")

# Contract v0.3 closed tag list -> what each API understands. Interactions (Gemini 3.8) documents
# English angle-bracket tags; the Cloud TTS markup guide (2.5 / 3.1) documents square-bracket tags.
TAGS = {
    "angle": {"laughs": "<laugh>", "chuckles": "<chuckles>", "sighs": "<sighs>", "gasps": "<gasp>",
              "whispers": "<whispers>", "clears throat": "<throat-clearing>", "hmm": "<short pause> mmm…"},
    "square": {"laughs": "[laughing]", "chuckles": "[laughing]", "sighs": "[sigh]", "gasps": "[gasp]",
               "whispers": "[whispering]", "clears throat": "[clears throat]", "hmm": "[uhm]"},
}


# Runtime, from job.model: the language named in prompts and any pack-specific filler vocalisation.
LANGUAGE_NAME = ""
FILLERS: dict[str, str] = {}


def language_label() -> str:
    """The language word for a prompt, or "" when the config names none."""
    return " ".join(str(LANGUAGE_NAME or "").split())


def log(*a) -> None:
    print("[gemini]", *a, file=sys.stderr, flush=True)


# ----------------------------------------------------------------------------- quota per model (ADR 0016 amdt 2)

# Fallback daily reset, local time: a 429 that names no retry time (and any other exhausted model) is
# treated as blocked until this clock time. Overridable per model with `quota_reset_local: "HH:MM"`.
QUOTA_RESET_LOCAL = "13:30"
_UNIT_SEC = {"s": 1.0, "m": 60.0, "h": 3600.0}
_RETRY_DELAY_RE = re.compile(r"retryDelay['\"]?\s*[:=]\s*['\"]?(\d+(?:\.\d+)?)\s*s", re.I)
_RETRY_IN_RE = re.compile(r"retry(?:ing)?\s+(?:in|after)\s+([0-9hms.\s]+)", re.I)
_CLOCK_RE = re.compile(r"^(?:(\d{1,2}):(\d{2}))?$")


def quota_today() -> str:
    return time.strftime("%Y-%m-%d")


def quota_now() -> datetime:
    """Local wall clock: the quota reset is a local-time event, so the state stays local."""
    return datetime.now()


def quota_stamp(dt: datetime) -> str:
    """Local 'YYYY-MM-DDTHH:MM:SS': sorts and compares as a string, no timezone surprises."""
    return dt.strftime("%Y-%m-%dT%H:%M:%S")


def parse_retry_after(text: str | None) -> float | None:
    """Seconds until a 429 quota resets, from its message or a Retry-After header.

    Google's daily-quota 429 reads "limit: 10 requests per day ... Please retry in 7h15m"; shorter
    throttles use "retryDelay: '42s'" or a bare numeric header. None = the text names no time (the
    caller then falls back to the configured daily reset)."""
    if text is None:
        return None
    s = str(text).strip()
    if re.fullmatch(r"\d+(?:\.\d+)?", s):
        return float(s)                      # a numeric Retry-After header, in seconds
    m = _RETRY_DELAY_RE.search(s)
    if m:
        return float(m.group(1))
    m = _RETRY_IN_RE.search(s)
    if not m:
        return None
    span = m.group(1).lower()
    total = sum(float(v) * _UNIT_SEC[u] for v, u in re.findall(r"(\d+(?:\.\d+)?)\s*([hms])", span))
    if total:
        return total
    bare = span.strip().rstrip(".")
    return float(bare) if bare.replace(".", "").isdigit() else None


def quota_reset_default(now: datetime | None = None, reset_local: str | None = None) -> datetime:
    """The next daily reset strictly after `now`: `reset_local` ("HH:MM", default 13:30) local."""
    now = now or quota_now()
    m = _CLOCK_RE.match(str(reset_local or QUOTA_RESET_LOCAL).strip())
    hh, mm = (int(m.group(1)), int(m.group(2))) if m and m.group(1) else (13, 30)
    cand = now.replace(hour=hh % 24, minute=mm % 60, second=0, microsecond=0)
    return cand if cand > now else cand + timedelta(days=1)


def quota_until(err: str | None = None, retry_after: str | None = None, now: datetime | None = None,
                reset_local: str | None = None) -> str:
    """When a quota-exhausted model may be tried again: now + the retry time parsed from the 429
    message, else from its Retry-After header, else the next configured daily reset."""
    now = now or quota_now()
    secs = parse_retry_after(err)
    if secs is None:
        secs = parse_retry_after(retry_after)
    return quota_stamp(now + timedelta(seconds=secs) if secs else quota_reset_default(now, reset_local))


def quota_blocked(qm: dict, model: str, limit: int, now: datetime | None = None) -> str | None:
    """Why this model must not be sent to right now, or None to go ahead.

    The recorded exhaustion deadline comes first (it is what a real 429 taught us, and the local
    counter can lag the vendor), then the local daily counter."""
    until = str((qm or {}).get("exhausted_until") or "")
    if until and until > quota_stamp(now or quota_now()):
        return f"quota exhausted until {until} for {model} (not requested)"
    if limit and int((qm or {}).get("requests") or 0) >= int(limit):
        return (f"quota exhausted until {quota_stamp(quota_reset_default(now))} for {model}: "
                f"used {qm['requests']}/{limit} requests today (not requested)")
    return None


def quota_state() -> dict:
    """Yesterday's counter is not today's: the file resets on the first run of a new day.

    The path comes from the environment (`TTS_QUOTA_STATE`, set by ttslib.EngineRunner), never from the
    job, so it can never enter a cache key. Free tier: 10 requests/day/MODEL, so the counter is per model.
    A recorded exhaustion deadline that is still in the future survives the date rollover: a 429 late in
    the day blocks the model into the next morning, whatever the date says."""
    p = os.environ.get("TTS_QUOTA_STATE")
    st: dict = {"date": quota_today(), "models": {}}
    if p and Path(p).exists():
        try:
            st = json.loads(Path(p).read_text())
        except Exception:  # noqa: BLE001 - a corrupt counter must not stop a run
            st = {"date": quota_today(), "models": {}}
    if st.get("date") != quota_today():
        stamp = quota_stamp(quota_now())
        keep = {mid: {"requests": 0, "ok": 0, "failed": 0, "quota_errors": 0,
                      "exhausted_until": str(v.get("exhausted_until"))}
                for mid, v in (st.get("models") or {}).items()
                if isinstance(v, dict) and str(v.get("exhausted_until") or "") > stamp}
        st = {"date": quota_today(), "models": keep}
    st.setdefault("models", {})
    return st


def quota_save(st: dict) -> None:
    p = os.environ.get("TTS_QUOTA_STATE")
    if not p:
        return
    try:
        Path(p).parent.mkdir(parents=True, exist_ok=True)
        Path(p).write_text(json.dumps(st, ensure_ascii=False, indent=1, sort_keys=True) + "\n")
    except OSError as e:
        log(f"quota counter not saved: {type(e).__name__}")


def quota_for(st: dict, model: str) -> dict:
    return st["models"].setdefault(
        model, {"requests": 0, "ok": 0, "failed": 0, "quota_errors": 0, "exhausted_until": None})


def strip_tags(s: str) -> str:
    return re.sub(r"\s{2,}", " ", TAG_RE.sub("", s)).strip()


def norm_len(s: str) -> int:
    return len(NORM_RE.sub("", strip_tags(s)))


def convert_tags(text: str, style: str) -> str:
    if style == "strip":
        return strip_tags(text)
    table = {**TAGS[style], **FILLERS}

    def sub(m: re.Match) -> str:
        key = m.group(1).strip().lower()
        return table.get(key, "")  # unknown tags are dropped, never spoken
    return re.sub(r"\s{2,}", " ", TAG_RE.sub(sub, text)).strip()


def join_style(*parts) -> str:
    return "; ".join(p.strip().rstrip(".;") for p in parts if p and str(p).strip())


def directed_text(entry: dict, item: dict, tag_style: str) -> str:
    """Text as sent: contract tags converted, `<breath>` prepended when requested, and `<long pause>`
    appended for dramatic/scene only when the caller asked for pause tags."""
    text = convert_tags(entry["text"], tag_style)
    if entry.get("breath"):
        text = f"<breath> {text}"
    if item.get("pause_tags") and entry.get("pause_class") in ("dramatic", "scene"):
        text = f"{text} <long pause>"
    return text


def directed_chars(item: dict, tag_style: str) -> int:
    """`chars`: the worker's own count of what it sent, on the DIRECTED text, so the angle tags the worker
    adds (<breath>, <long pause>) count as the words the engine may speak (contract "chars and tag counting")."""
    entries = item["turns"] if "turns" in item else [item]
    return sum(norm_len(directed_text(e, item, tag_style)) for e in entries)


# ----------------------------------------------------------------------------- request builders

def build_interactions(model: str, item: dict, tag_style: str) -> tuple[dict, int]:
    """Return (body, n_speakers)."""
    if "turns" not in item:
        p = item.get("params", {})
        ann = {"type": "speech_metadata"}
        st = join_style(p.get("persona"), p.get("style"), p.get("mood"), p.get("pace_style"),
                        p.get("direction"), item.get("direction_en"))
        if st:
            ann["style"] = st
        content = [{"type": "text", "text": directed_text(item, item, tag_style), "annotations": [ann]}]
        speech = [{"voice": p["voice"]}]
        n = 1
    else:
        names = speaker_names(item["turns"])
        scene = (item.get("dialogue_params") or {}).get("scene_prompt")
        content, seen = [], set()
        for i, t in enumerate(item["turns"]):
            p = t.get("params", {})
            name = names[i]
            # persona once per character (first turn), scene prompt on the first turn only:
            # the docs warn that long, repeated style blocks cause voice drift.
            st = join_style(scene if i == 0 else None, p.get("persona") if name not in seen else None,
                            p.get("style"), p.get("mood"), p.get("pace_style"), p.get("direction"),
                            t.get("direction_en"))
            seen.add(name)
            ann = {"type": "speech_metadata", "speaker": name}
            if st:
                ann["style"] = st
            content.append({"type": "text", "text": directed_text(t, item, tag_style), "annotations": [ann]})
        voices = voice_map(item["turns"], names)
        n = len(voices)
        speech = {"speakers": [{"speaker": k, "voice": v} for k, v in voices.items()]} if n == 2 else \
            [{"voice": next(iter(voices.values()))}]
        if n == 1:  # one character only: plain single-speaker request, drop speaker names
            for c in content:
                c["annotations"][0].pop("speaker", None)
    gen = {"speech_config": speech}
    if item.get("seed") is not None:
        gen["seed"] = int(item["seed"])  # accepted, but output is NOT deterministic (tested 2026-12-05)
    return {"model": model, "input": [{"type": "user_input", "content": content}],
            "response_format": {"type": "audio"}, "generation_config": gen}, n


def build_generate_content(item: dict, tag_style: str) -> tuple[dict, int]:
    if "turns" not in item:
        p = item.get("params", {})
        notes = join_style(p.get("persona"), p.get("style"), p.get("mood"), p.get("pace_style"),
                           p.get("direction"), item.get("direction_en"))
        text = directed_text(item, item, tag_style)
        lang = language_label()
        head = []
        if lang or notes:
            head.append(f"Read the following {lang} line aloud." if lang else "Read the following line aloud.")
        if notes:
            head.append(f"Delivery: {notes}.")
        prompt = (" ".join(head) + "\n\n" + text) if head else text
        speech = {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": p["voice"]}}}
        n = 1
    else:
        names = speaker_names(item["turns"])
        voices = voice_map(item["turns"], names)
        n = len(voices)
        scene = (item.get("dialogue_params") or {}).get("scene_prompt")
        lang = language_label()
        head = [f"TTS the following{' ' + lang if lang else ''} conversation between {' and '.join(voices)}."]
        if scene:
            head.append(f"Scene: {scene}.")
        personas = {}
        for t, nm in zip(item["turns"], names):
            personas.setdefault(nm, join_style(t["params"].get("persona")))
        head += [f"{nm}: {pp}." for nm, pp in personas.items() if pp]
        dirs = [f"line {i + 1} ({nm}): {d}" for i, (t, nm) in enumerate(zip(item["turns"], names))
                if (d := join_style(t["params"].get("style"), t["params"].get("mood"),
                                    t["params"].get("pace_style"), t["params"].get("direction"),
                                    t.get("direction_en")))]
        if dirs:
            head.append("Delivery per line: " + "; ".join(dirs) + ".")
        lines = [f"{nm}: {directed_text(t, item, tag_style)}" for t, nm in zip(item["turns"], names)]
        prompt = "\n".join(head) + "\n\n" + "\n".join(lines)
        if n == 2:
            speech = {"multiSpeakerVoiceConfig": {"speakerVoiceConfigs": [
                {"speaker": k, "voiceConfig": {"prebuiltVoiceConfig": {"voiceName": v}}} for k, v in voices.items()]}}
        else:
            speech = {"voiceConfig": {"prebuiltVoiceConfig": {"voiceName": next(iter(voices.values()))}}}
    gen = {"responseModalities": ["AUDIO"], "speechConfig": speech}
    if item.get("seed") is not None:
        gen["seed"] = int(item["seed"])
    return {"contents": [{"parts": [{"text": prompt}]}], "generationConfig": gen}, n


def speaker_names(turns: list[dict]) -> list[str]:
    """speaker_name per turn; falls back to Speaker1/Speaker2 by order of first appearance of each voice."""
    auto: dict[str, str] = {}
    out = []
    for t in turns:
        p = t.get("params", {})
        nm = p.get("speaker_name")
        if not nm:
            nm = auto.setdefault(p["voice"], f"Speaker{len(auto) + 1}")
        out.append(nm)
    return out


def voice_map(turns: list[dict], names: list[str]) -> dict[str, str]:
    vm: dict[str, str] = {}
    for t, nm in zip(turns, names):
        v = t["params"]["voice"]
        if vm.setdefault(nm, v) != v:
            raise ValueError(f"speaker '{nm}' is mapped to two voices ({vm[nm]}, {v})")
    if len(vm) > 2:
        raise ValueError(f"Gemini multi-speaker supports at most 2 speakers, got {list(vm)}")
    if len(vm) == 2 and len(set(vm.values())) == 1:
        log("warning: both speakers use the same voice")
    return vm


# ----------------------------------------------------------------------------- response handling

def extract_audio(api: str, body: dict) -> tuple[bytes, str, str]:
    """Return (raw bytes, mime type, finish reason)."""
    if api == "interactions":
        for step in body.get("steps", []):
            for c in step.get("content", []):
                if c.get("type") == "audio" and c.get("data"):
                    return base64.b64decode(c["data"]), c.get("mime_type", ""), body.get("status", "")
        raise RuntimeError(f"no audio in response (status={body.get('status')!r})")
    cands = body.get("candidates") or []
    if not cands:
        raise RuntimeError(f"no candidates (promptFeedback={json.dumps(body.get('promptFeedback'))[:200]})")
    fr = cands[0].get("finishReason", "")
    for part in (cands[0].get("content") or {}).get("parts", []):
        d = part.get("inlineData")
        if d and d.get("data"):
            return base64.b64decode(d["data"]), d.get("mimeType", ""), fr
        if part.get("text"):
            raise RuntimeError(f"model returned text instead of audio: {part['text'][:120]!r}")
    raise RuntimeError(f"no audio in response (finishReason={fr})")


def decode_audio(raw: bytes, mime: str) -> tuple[np.ndarray, int]:
    if raw[:4] == b"RIFF":
        a, sr = sf.read(io.BytesIO(raw), dtype="float32", always_2d=False)
        return (a.mean(axis=1) if a.ndim > 1 else a), sr
    m = re.search(r"rate=(\d+)", mime or "")  # e.g. audio/L16;codec=pcm;rate=24000 (headerless s16le)
    sr = int(m.group(1)) if m else 24000
    return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0, sr


def usage_tokens(api: str, body: dict) -> tuple[int, int]:
    if api == "interactions":
        u = body.get("usage") or {}
        return int(u.get("total_input_tokens", 0)), int(u.get("total_output_tokens", 0))
    u = body.get("usageMetadata") or {}
    return int(u.get("promptTokenCount", 0)), int(u.get("candidatesTokenCount", 0))


def estimate_segments(audio: np.ndarray, sr: int, turns: list[dict]) -> list[dict] | None:
    """Per-turn spans from silence gaps. Returns None unless exactly len(turns)-1 gaps are found at some
    gap threshold AND every resulting span has a plausible duration for its text (0.03-0.4 s/char)."""
    n = len(turns)
    hop = int(sr * 0.01)
    frames = audio[: len(audio) // hop * hop].reshape(-1, hop)
    db = 20 * np.log10(np.sqrt((frames ** 2).mean(axis=1)) + 1e-9)
    speech = db > (np.percentile(db, 95) - 35)
    idx = np.where(speech)[0]
    if idx.size == 0:
        return None
    first, last = idx[0], idx[-1]
    runs, i = [], first  # silent runs strictly inside the speech span: (start_frame, end_frame)
    while i <= last:
        if not speech[i]:
            j = i
            while j <= last and not speech[j]:
                j += 1
            runs.append((i, j))
            i = j
        else:
            i += 1
    for min_gap in (0.6, 0.5, 0.4, 0.33, 0.27, 0.22, 0.18, 0.15, 0.12):
        gaps = [r for r in runs if (r[1] - r[0]) * 0.01 >= min_gap]
        if len(gaps) != n - 1:
            continue
        bounds = [first] + [x for g in gaps for x in g] + [last + 1]
        segs = []
        for k, t in enumerate(turns):
            s, e = bounds[2 * k] * 0.01, bounds[2 * k + 1] * 0.01
            c = max(1, norm_len(t["text"]))
            if not 0.03 <= (e - s) / c <= 0.4:
                segs = None
                break
            segs.append({"scene_id": t.get("scene_id"), "start": round(s, 2), "end": round(e, 2)})
        if segs:
            return segs
    return None


def build_chunk_timeline(entries: list[dict], segments: list[dict] | None, audio_sec: float
                         ) -> tuple[list[dict] | None, int, int | None]:
    """Result fields (chunk_timeline, requested_pauses, emitted_pauses).

    - single item -> one row spanning the wav; requested 0 (a pause can only exist between two rows).
    - multi-turn -> rows from the measured segment spans; `emitted_pauses` counts measured inter-turn gaps
      >= 0.15 s. Without usable segments the timeline and emitted count are None, as the contract allows.
    `text_chars` is the tag-stripped character count, and none of this enters the cache key."""
    # Only a row with a following turn can have a pause after it: the last row's pause cannot exist.
    requested = sum(1 for k, e in enumerate(entries) if k + 1 < len(entries)
                    and (e.get("pause_class") or int(e.get("pause_ms") or 0) > 0))
    if len(entries) == 1:
        e = entries[0]
        rows = [{"chunk_index": 0, "start": 0.0, "end": round(audio_sec, 3), "text_chars": norm_len(e["text"]),
                 "pause_ms": 0, "pause_class": e.get("pause_class")}]
        return rows, requested, 0
    if not segments or len(segments) != len(entries):
        return None, requested, None
    rows, emitted = [], 0
    for k, (e, s) in enumerate(zip(entries, segments)):
        start, end = s.get("start"), s.get("end")
        if start is None or end is None:
            return None, requested, None
        if k + 1 < len(entries):
            nxt = segments[k + 1].get("start")
            if nxt is None:
                return None, requested, None
            gap = max(0, round((float(nxt) - float(end)) * 1000))
            if gap >= 150:
                emitted += 1
        else:
            gap = 0
        rows.append({"chunk_index": k, "start": round(float(start), 3), "end": round(float(end), 3),
                     "text_chars": norm_len(e["text"]), "pause_ms": gap, "pause_class": e.get("pause_class")})
    return rows, requested, emitted


def plausible_duration(sec: float, chars: int) -> str | None:
    """Detect truncated (too short) or runaway/garbage (too long) output from audio length vs text length."""
    if chars < 8:
        return None
    spc = sec / chars
    if spc < 0.035:
        return f"suspected truncation: {sec:.1f}s audio for {chars} chars ({spc:.3f} s/char)"
    if spc > 0.35:
        return f"suspected runaway/garbled audio: {sec:.1f}s for {chars} chars ({spc:.3f} s/char)"
    return None


# ----------------------------------------------------------------------------- main

def main() -> None:
    job = json.load(open(sys.argv[1]))
    m = job.get("model") or {}
    global LANGUAGE_NAME, FILLERS
    LANGUAGE_NAME = str(m.get("language_name") or "")
    FILLERS = {str(k).strip().lower(): str(v) for k, v in (m.get("filler") or {}).items()}
    model = m.get("model", "gemini-3.8-flash-tts")
    api = m.get("api") or ("interactions" if model.startswith("gemini-3.8") else "generate_content")
    tag_style = m.get("tag_style") or ("angle" if api == "interactions" else "square")
    price = m.get("price") or {}
    p_in, p_out = float(price.get("in_per_m", 0)), float(price.get("out_per_m", 0))
    max_usd = float(m.get("max_usd", 1e9))
    max_retries, q_retries = int(m.get("max_retries", 4)), int(m.get("quality_retries", 1))
    key = os.environ.get("GEMINI_API_KEY")
    if not key:
        log("GEMINI_API_KEY is not set")
        sys.exit(2)
    client = httpx.Client(base_url=BASE, timeout=float(m.get("timeout_sec", 240)),
                          headers={"x-goog-api-key": key, "Content-Type": "application/json"})
    del key
    url = "/interactions" if api == "interactions" else f"/models/{model}:generateContent"
    max_wait = float(m.get("max_wait_sec", 90))
    quota_limit = int(m.get("quota_per_day") or 0)
    quota_reset = m.get("quota_reset_local")
    qst = quota_state()
    qm = quota_for(qst, model)
    spent, n_req, results, quota_error = 0.0, 0, [], None
    log(f"model={model} api={api} tags={tag_style} items={len(job['items'])} "
        f"quota={qm['requests']}{('/' + str(quota_limit)) if quota_limit else ''} used today")
    blocked = quota_blocked(qm, model, quota_limit)
    if blocked:
        # A model that answered 429 today is not retried until its recorded reset (or the local reset):
        # a request we already know will fail still spends budget and time. The caller sees a quota error
        # and spends the fallback model instead.
        log(f"{blocked}; skipping {len(job['items'])} item(s) without a request")

    for it in job["items"]:
        is_dlg = "turns" in it
        chars = sum(norm_len(t["text"]) for t in it["turns"]) if is_dlg else norm_len(it["text"])
        res = {"id": it["id"], "ok": False, "out": it.get("out"), "sr": None, "gen_sec": 0.0, "chars": chars,
               "error": None, "model": model, "api": api, "attempts": 0, "usage": {"in": 0, "out": 0},
               "cost_usd": 0.0, "warnings": []}
        if is_dlg:
            res["segments"] = None
        blocked = quota_blocked(qm, model, quota_limit)
        if blocked:
            # The counter is PER MODEL: another model keeps its own daily headroom (that is what the fallback
            # spends). Fail without sending: a 429 for a request we knew we could not afford is still quota.
            res["error"] = blocked
            quota_error = blocked
            results.append(res)
            continue
        try:
            body, n_spk = (build_interactions(model, it, tag_style) if api == "interactions"
                           else build_generate_content(it, tag_style))
            # `chars` counts what was actually directed: the angle tags this worker adds (<breath>,
            # <long pause>) are words the engine may speak, so they count. Square-bracket contract tags
            # are converted/stripped by directed_text() before the count.
            chars = directed_chars(it, tag_style)
            res["chars"] = chars
            res["speakers"] = n_spk
            t0 = time.time()
            audio = sr = None
            for q in range(q_retries + 1):
                if quota_error:
                    raise RuntimeError(quota_error + " (not requested)")
                if spent >= max_usd:
                    raise RuntimeError(f"job budget exhausted (${spent:.4f} >= max_usd ${max_usd})")
                for attempt in range(max_retries + 1):
                    res["attempts"] += 1
                    n_req += 1
                    try:
                        r = client.post(url, json=body)
                    except httpx.TransportError as e:  # timeouts, resets: message has no key (header only)
                        err = f"transport: {type(e).__name__}"
                        r = None
                    if r is not None and r.status_code == 200:
                        break
                    if r is not None:
                        try:
                            msg = r.json()["error"]["message"]
                        except Exception:  # noqa: BLE001
                            msg = r.text
                        err = f"HTTP {r.status_code}: {' '.join(msg.split())[:400]}"
                        if r.status_code not in RETRY_STATUS:
                            raise RuntimeError(err)
                    if attempt == max_retries:
                        raise RuntimeError(f"gave up after {attempt + 1} attempts: {err}")
                    ra = r.headers.get("retry-after") if r is not None else None
                    wait = float(ra) if ra and ra.replace(".", "").isdigit() else min(60.0, 2.0 * 2 ** attempt)
                    full = r.text if r is not None else ""
                    if wait > max_wait or "per day" in full or "PerDay" in full or "limit: 0" in full \
                            or "check your plan and billing" in full:
                        # daily quota (free tier: 10 requests/day/model) -> Retry-After is hours. Record the
                        # model as exhausted until the reset the vendor named (else the configured daily
                        # reset), then fail fast and skip the rest of the batch instead of sleeping.
                        until = quota_until(err, ra, reset_local=quota_reset)
                        qm["exhausted_until"] = until
                        quota_error = f"quota exhausted until {until} for {model}: {err}"
                        log(f"quota exhausted until {until} for {model} -> no more requests today on this model")
                        raise RuntimeError(quota_error)
                    log(f"{it['id']}: {err[:120]} -> retry in {wait:.0f}s")
                    time.sleep(wait)
                data = r.json()
                ti, to = usage_tokens(api, data)
                cost = ti * p_in / 1e6 + to * p_out / 1e6
                spent += cost
                res["usage"]["in"] += ti
                res["usage"]["out"] += to
                res["cost_usd"] = round(res["cost_usd"] + cost, 6)
                raw, mime, finish = extract_audio(api, data)
                audio, sr = decode_audio(raw, mime)
                res["finish_reason"] = finish
                problem = plausible_duration(len(audio) / sr, chars)
                if finish and finish not in ("STOP", "completed"):
                    problem = (problem + "; " if problem else "") + f"finish={finish}"
                if not problem:
                    break
                res["warnings"].append(f"take {q + 1}: {problem}")
                log(f"{it['id']}: {problem}" + (" -> regenerating" if q < q_retries else ""))
            res["gen_sec"] = round(time.time() - t0, 2)
            Path(it["out"]).parent.mkdir(parents=True, exist_ok=True)
            sf.write(it["out"], audio, sr, subtype="PCM_16")
            res.update(ok=True, sr=sr, audio_sec=round(len(audio) / sr, 2))
            if is_dlg and m.get("estimate_segments", True) and n_spk >= 1 and len(it["turns"]) > 1:
                res["segments"] = estimate_segments(audio, sr, it["turns"])
            entries = it["turns"] if is_dlg else [it]
            rows, req, emitted = build_chunk_timeline(entries, res.get("segments"), len(audio) / sr)
            res["requested_pauses"], res["emitted_pauses"], res["chunk_timeline"] = req, emitted, rows
            log(f"{it['id']}: ok {res['audio_sec']}s audio, {res['gen_sec']}s, tokens in/out "
                f"{res['usage']['in']}/{res['usage']['out']}, ${res['cost_usd']:.4f}"
                f", pauses {req} requested / {emitted} emitted"
                + (f", segments={'yes' if res.get('segments') else 'null'}" if is_dlg else ""))
        except Exception as e:  # noqa: BLE001 - one failed item must not stop the batch
            res["error"] = str(e)[:500]
            log(f"{it['id']}: FAILED {res['error'][:200]}")
        qm["requests"] += int(res["attempts"])
        qm["ok" if res["ok"] else "failed"] += 1
        if res.get("error") and "quota" in str(res["error"]).lower():
            qm["quota_errors"] += 1
        res["quota"] = {"model": model, "used_today": qm["requests"], "limit_per_day": quota_limit or None,
                       "exhausted_until": qm.get("exhausted_until")}
        results.append(res)

    quota_save(qst)
    json.dump(results, open(job["results"], "w"), ensure_ascii=False, indent=1)
    log(f"done: {sum(r['ok'] for r in results)}/{len(results)} ok, {n_req} requests, est. ${spent:.4f}; "
        f"quota {model}: {qm['requests']}{('/' + str(quota_limit)) if quota_limit else ''} used today")


if __name__ == "__main__":
    main()
