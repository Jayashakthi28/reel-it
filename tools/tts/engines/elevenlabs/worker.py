"""ElevenLabs cloud TTS worker (worker protocol: see ttslib.run_engine and this docstring).

    uv run --quiet --project engines/elevenlabs python engines/elevenlabs/worker.py job.json [--dry-run]

Endpoints (https://elevenlabs.io/docs/api-reference):
  single line : POST /v1/text-to-speech/{voice_id}/with-timestamps
  dialogue    : POST /v1/text-to-dialogue/with-timestamps   (per-turn `voice_segments` -> results `segments`)

job["model"] (engines.elevenlabs.model in voices.yaml; every key optional):
  model_id                  "eleven_v4" (default) | "eleven_v3" | ...   (GET /v1/models lists what the key can use)
  language_code             ISO 639-1. From the voices config (`defaults.language.code`, or the model
                            block when a pack mixes languages); unset = let the API auto-detect.
  output_format             "pcm_24000" (default). Only pcm_* / wav_* (44.1 kHz needs the Pro plan).
  apply_text_normalization  "auto" | "on" | "off"
  tags                      true (default): inline [laughs]-style tags go to the model as audio tags;
                            false: they are stripped.
  direction                 "tag" (default): params.direction becomes a leading free-form audio tag,
                            e.g. "amused, teasing" -> "[amused, teasing] <text>"; "off": ignored.
  direction_max_chars       60 (default): longer directions are cut at a comma/word boundary (tags are billed).
  voice_settings_keys       which params go into voice_settings. Default for eleven_v3/v4:
                            [stability, similarity_boost]; other models also get style, speed, use_speaker_boost.
                            (v4 docs: "Style and Speed sliders are not available in Eleven v4".)
  dialogue_max_chars        1900 (default; the API's reliable limit is 2000 per request). Longer dialogues are
                            split at turn boundaries and concatenated.
  api_base, timeout_sec (120), max_retries (3)

params (voices.yaml voices.<speaker>.params, per item or per dialogue turn):
  voice_id (required), model_id, language_code, stability, similarity_boost, style, speed, use_speaker_boost,
  direction, previous_text, next_text
Dialogue: the API takes ONE settings block for the whole request ({stability, similarity}); it is taken from
item.dialogue_params (stability / similarity_boost) or else from the first turn's params. Per-turn delivery comes
from text, inline tags and the direction tag. dialogue_params.scene_prompt has no API equivalent and is ignored.

Secrets: ELEVENLABS_API_KEY from the environment only. It is sent as the `xi-api-key` header and is never
logged; errors report only the HTTP status and the API's error message.
"""

from __future__ import annotations

import base64
import io
import json
import os
import re
import sys
import time
import wave

import httpx

TAG_RE = re.compile(r"\[[^\]]*\]")
V3V4 = ("eleven_v3", "eleven_v4")


def log(msg: str) -> None:
    print(f"[elevenlabs] {msg}", file=sys.stderr, flush=True)


def billable(text: str) -> int:
    return len(text)


def strip_tags(text: str) -> str:
    return re.sub(r"\s{2,}", " ", TAG_RE.sub("", text)).strip()


def direction_tag(direction: str | None, max_chars: int) -> str:
    d = (direction or "").replace("[", "").replace("]", "").strip().rstrip(".")
    if not d:
        return ""
    if len(d) > max_chars:
        cut = d[:max_chars]
        d = cut[: cut.rfind(",")] if "," in cut else cut[: cut.rfind(" ")] if " " in cut else cut
    return f"[{d.strip(' ,')}] "


def prepare_text(text: str, params: dict, mcfg: dict) -> str:
    t = text.strip()
    if not mcfg.get("tags", True):
        t = strip_tags(t)
    if mcfg.get("direction", "tag") == "tag":
        t = direction_tag(params.get("direction"), int(mcfg.get("direction_max_chars", 60))) + t
    return t


def voice_settings(params: dict, model_id: str, mcfg: dict) -> dict:
    keys = mcfg.get("voice_settings_keys")
    if keys is None:
        keys = ["stability", "similarity_boost"]
        if not model_id.startswith(V3V4):
            keys += ["style", "speed", "use_speaker_boost"]
    vs = {k: params[k] for k in keys if params.get(k) is not None}
    dropped = [k for k in ("style", "speed", "use_speaker_boost") if params.get(k) is not None and k not in keys]
    if dropped:
        log(f"  note: {dropped} not sent ({model_id} does not support them; pace is applied in post)")
    return vs


def fmt_sr(output_format: str) -> int:
    m = re.fullmatch(r"(pcm|wav)_(\d+)", output_format)
    if not m:
        raise ValueError(f"output_format must be pcm_<sr> or wav_<sr>, got {output_format!r}")
    return int(m.group(2))


def write_wav(path: str, audio: bytes, output_format: str) -> tuple[int, float]:
    """Write API audio bytes as a mono 16-bit WAV. Returns (sr, duration_sec)."""
    if output_format.startswith("wav_"):
        with wave.open(io.BytesIO(audio)) as w:
            sr, frames = w.getframerate(), w.readframes(w.getnframes())
            ch, sw = w.getnchannels(), w.getsampwidth()
    else:
        sr, frames, ch, sw = fmt_sr(output_format), audio, 1, 2
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    with wave.open(path, "wb") as w:
        w.setnchannels(ch)
        w.setsampwidth(sw)
        w.setframerate(sr)
        w.writeframes(frames)
    return sr, len(frames) / (sr * ch * sw)


class Api:
    def __init__(self, mcfg: dict):
        key = os.environ.get("ELEVENLABS_API_KEY", "").strip()
        if not key:
            raise SystemExit("ELEVENLABS_API_KEY is not set")
        self.client = httpx.Client(base_url=mcfg.get("api_base", "https://api.elevenlabs.io"),
                                   headers={"xi-api-key": key, "accept": "application/json"},
                                   timeout=float(mcfg.get("timeout_sec", 120)))
        self.retries = int(mcfg.get("max_retries", 3))

    def post(self, path: str, query: dict, body: dict) -> tuple[dict, int | None]:
        """POST with retry on 429/5xx/network errors. Returns (json, billed chars from header or None)."""
        for attempt in range(self.retries + 1):
            try:
                r = self.client.post(path, params=query, json=body)
            except httpx.HTTPError as e:  # never include request details (headers carry the key)
                err = f"network error: {type(e).__name__}"
            else:
                if r.status_code == 200:
                    cost = r.headers.get("character-cost") or r.headers.get("x-character-count")
                    return r.json(), int(cost) if cost and cost.isdigit() else None
                try:
                    d = r.json().get("detail")
                    msg = d.get("message") or d.get("status") if isinstance(d, dict) else json.dumps(d)[:300]
                except Exception:
                    msg = r.text[:300]
                err = f"HTTP {r.status_code}: {msg}"
                if r.status_code not in (429, 500, 502, 503, 504):
                    raise RuntimeError(err)
            if attempt < self.retries:
                wait = 2 * 2 ** attempt
                log(f"  {err}; retry in {wait}s")
                time.sleep(wait)
        raise RuntimeError(err)


def run_single(api: Api, it: dict, mcfg: dict, dry: bool) -> dict:
    p = it.get("params", {})
    model_id = p.get("model_id") or mcfg.get("model_id", "eleven_v4")
    fmt = mcfg.get("output_format", "pcm_24000")
    text = prepare_text(it["text"], p, mcfg)
    body = {"text": text, "model_id": model_id,
            "language_code": p.get("language_code") or mcfg.get("language_code") or None,
            "voice_settings": voice_settings(p, model_id, mcfg),
            "apply_text_normalization": mcfg.get("apply_text_normalization", "auto")}
    if it.get("seed") is not None:
        body["seed"] = int(it["seed"]) % 4294967296
    for k in ("previous_text", "next_text"):
        if p.get(k):
            body[k] = p[k]
    if not p.get("voice_id"):
        raise ValueError("params.voice_id is required")
    log(f"{it['id']}: {model_id} voice={p['voice_id']} chars={billable(text)} text={text[:80]!r}")
    if dry:
        return {"chars": billable(text), "dry_run": True}
    data, cost = api.post(f"/v1/text-to-speech/{p['voice_id']}/with-timestamps", {"output_format": fmt}, body)
    sr, dur = write_wav(it["out"], base64.b64decode(data["audio_base64"]), fmt)
    return {"sr": sr, "audio_sec": round(dur, 3), "chars": cost if cost is not None else billable(text)}


def chunk_turns(turns: list[dict], texts: list[str], limit: int) -> list[list[int]]:
    chunks, cur, n = [], [], 0
    for i, t in enumerate(texts):
        if cur and n + len(t) > limit:
            chunks.append(cur)
            cur, n = [], 0
        cur.append(i)
        n += len(t)
    if cur:
        chunks.append(cur)
    return chunks


def run_dialogue(api: Api, it: dict, mcfg: dict, dry: bool) -> dict:
    turns = it["turns"]
    dp = it.get("dialogue_params") or {}
    p0 = turns[0].get("params", {})
    model_id = dp.get("model_id") or p0.get("model_id") or mcfg.get("model_id", "eleven_v4")
    fmt = mcfg.get("output_format", "pcm_24000")
    texts = [prepare_text(t["text"], t.get("params", {}), mcfg) for t in turns]
    for t in turns:
        if not t.get("params", {}).get("voice_id"):
            raise ValueError(f"turn {t.get('scene_id')}: params.voice_id is required")
    settings = {}
    stab = dp.get("stability", p0.get("stability"))
    sim = dp.get("similarity_boost", dp.get("similarity", p0.get("similarity_boost")))
    if stab is not None:
        settings["stability"] = stab
    if sim is not None:
        settings["similarity"] = sim
    if dp.get("scene_prompt"):
        log("  note: dialogue_params.scene_prompt ignored (no ElevenLabs equivalent; use per-turn direction)")
    chunks = chunk_turns(turns, texts, int(mcfg.get("dialogue_max_chars", 1900)))
    total = sum(billable(t) for t in texts)
    log(f"{it['id']}: dialogue {model_id} turns={len(turns)} requests={len(chunks)} chars={total}")
    if dry:
        for t, x in zip(turns, texts):
            log(f"   {t.get('scene_id')}: {x}")
        return {"chars": total, "dry_run": True, "segments": None}

    pcm, segments, offset, billed, sr = bytearray(), [], 0.0, 0, None
    for ci, idx in enumerate(chunks):
        body = {"inputs": [{"text": texts[i], "voice_id": turns[i]["params"]["voice_id"]} for i in idx],
                "model_id": model_id,
                "language_code": p0.get("language_code") or mcfg.get("language_code") or None,
                "apply_text_normalization": mcfg.get("apply_text_normalization", "auto")}
        if settings:
            body["settings"] = settings
        if it.get("seed") is not None:
            body["seed"] = (int(it["seed"]) + ci) % 4294967296
        data, cost = api.post("/v1/text-to-dialogue/with-timestamps", {"output_format": fmt}, body)
        billed += cost if cost is not None else sum(billable(texts[i]) for i in idx)
        audio = base64.b64decode(data["audio_base64"])
        if fmt.startswith("wav_"):
            with wave.open(io.BytesIO(audio)) as w:
                sr, audio = w.getframerate(), w.readframes(w.getnframes())
        else:
            sr = fmt_sr(fmt)
        by_turn: dict[int, list[float]] = {}
        for s in data.get("voice_segments") or []:
            k = int(s["dialogue_input_index"])
            se = by_turn.setdefault(k, [s["start_time_seconds"], s["end_time_seconds"]])
            se[0], se[1] = min(se[0], s["start_time_seconds"]), max(se[1], s["end_time_seconds"])
        chunk_sec = len(audio) / (2 * sr)
        for local, gi in enumerate(idx):
            if local in by_turn:
                st, en = (min(max(v, 0.0), chunk_sec) for v in by_turn[local])  # API ends can overshoot by ~0.1 s
                segments.append({"scene_id": turns[gi].get("scene_id"), "start": round(offset + st, 3),
                                 "end": round(offset + en, 3)})
            else:
                segments.append({"scene_id": turns[gi].get("scene_id"), "start": None, "end": None})
        pcm += audio
        offset += len(audio) / (2 * sr)
    write_wav(it["out"], bytes(pcm), f"pcm_{sr}")
    if any(s["start"] is None for s in segments):
        log("  warning: some turns had no voice_segments; returning segments=null so synth.py aligns itself")
        segments = None
    return {"sr": sr, "audio_sec": round(offset, 3), "chars": billed, "segments": segments}


def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    dry = "--dry-run" in sys.argv
    job = json.load(open(args[0]))
    mcfg = job.get("model", {}) or {}
    api = None if dry else Api(mcfg)
    results = []
    for it in job["items"]:
        t0 = time.time()
        res = {"id": it["id"], "ok": False, "out": it["out"], "sr": None, "gen_sec": None, "chars": 0, "error": None}
        if "turns" in it:
            res["segments"] = None
        try:
            r = run_dialogue(api, it, mcfg, dry) if "turns" in it else run_single(api, it, mcfg, dry)
            res.update(r, ok=True, gen_sec=round(time.time() - t0, 2))
            if not dry:
                log(f"  ok: {r['audio_sec']:.2f}s audio in {res['gen_sec']:.1f}s, billed {r['chars']} chars")
        except Exception as e:
            res["error"] = str(e)[:500]
            log(f"  {it['id']} FAILED: {res['error']}")
        results.append(res)
    out = job["results"] + ".dryrun.json" if dry else job["results"]  # a dry run never clobbers real results
    json.dump(results, open(out, "w"), ensure_ascii=False, indent=1)
    log(f"done: {sum(r['ok'] for r in results)}/{len(results)} ok, {sum(r['chars'] or 0 for r in results)} chars")


if __name__ == "__main__":
    main()
