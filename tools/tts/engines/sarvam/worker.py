"""Sarvam AI Bulbul TTS worker (cloud REST API).

Worker protocol: see ttslib.run_engine. Called as:
    uv run --quiet --project engines/sarvam python engines/sarvam/worker.py job.json

API: POST https://api.sarvam.ai/text-to-speech, header `api-subscription-key`
(https://docs.sarvam.ai/api-reference-docs/text-to-speech/convert). The key comes from the env var
SARVAM_API_KEY and is never printed, logged or written anywhere.

job["model"] (engines.sarvam.model in voices.yaml), all optional:
    name                 "bulbul:v3" (default) | "bulbul:v4-flash"
    language_code        BCP-47 tag (default from `defaults.language.code`; unset = the API default)
    speech_sample_rate   48000 (default; REST accepts 8000..48000)
    enable_preprocessing false (default; true normalises digits/English words)
    base_url, timeout_sec (60), max_retries (4)

item["params"] (voices.<character>.params + emotion/pace tables):
    speaker      required, e.g. "kavitha" (v3) or "gokul_ta_narration" (v4-flash); lowercase
    pace         0.5..2.0      pitch -0.5..0.5      loudness 0.1..2.5      temperature 0.01..1.0
    dict_id      optional pronunciation dictionary (p_xxxxxxxx)
    model        optional per-voice override of job["model"]["name"]
    direction    IGNORED: Bulbul has no style prompt or emotion parameter (only the four numeric controls).
                 Map emotions to pace/temperature in voices.yaml instead.
item["seed"] is ignored (the API has no seed). Inline [tags] are stripped: Bulbul documents no
non-verbal tags and reads unknown text aloud. Dialogue items are rejected (dialogue: false).

Writes a WAV per item (as returned by the API, concatenated if the text had to be chunked) and the
results list to job["results"]. `chars` = characters actually sent (Sarvam bills per character).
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
from pathlib import Path

import httpx

API_URL = "https://api.sarvam.ai/text-to-speech"
MAX_CHARS = 2500  # REST limit per request (docs: models/bulbul)
TAG_RE = re.compile(r"\[[^\]]*\]")
API_PARAMS = ("speaker", "pace", "pitch", "loudness", "temperature", "dict_id")


def log(msg: str) -> None:
    print(f"[sarvam] {msg}", file=sys.stderr, flush=True)


def clean_text(text: str) -> str:
    """Strip contract v0.3 inline tags ([laughs] ...) and collapse whitespace."""
    return re.sub(r"\s+", " ", TAG_RE.sub(" ", text)).strip()


def chunk_text(text: str, limit: int = MAX_CHARS) -> list[str]:
    """Split at sentence ends (then commas/spaces) so every request is <= limit characters."""
    if len(text) <= limit:
        return [text]
    parts, cur = [], ""
    for sent in re.split(r"(?<=[.!?।…])\s+", text):
        while len(sent) > limit:  # pathological sentence: cut at the last comma/space before the limit
            cut = max(sent.rfind(",", 0, limit), sent.rfind(" ", 0, limit))
            cut = cut + 1 if cut > 0 else limit
            parts.append(sent[:cut].strip())
            sent = sent[cut:].strip()
        if cur and len(cur) + 1 + len(sent) > limit:
            parts.append(cur)
            cur = sent
        else:
            cur = f"{cur} {sent}".strip()
    if cur:
        parts.append(cur)
    return [p for p in parts if p]


def api_error(r: httpx.Response) -> str:
    try:
        e = r.json().get("error", {})
        return f"HTTP {r.status_code} {e.get('code', '')}: {e.get('message', '')}"[:600]
    except Exception:
        return f"HTTP {r.status_code}: {r.text[:300]}"


def synth_chunk(client: httpx.Client, url: str, body: dict, max_retries: int) -> bytes:
    """One REST call -> decoded WAV bytes. Retries 429/5xx/network errors with backoff."""
    delay = 2.0
    for attempt in range(max_retries + 1):
        try:
            r = client.post(url, json=body)
        except httpx.TransportError as e:
            if attempt == max_retries:
                raise RuntimeError(f"network error: {type(e).__name__}") from None
            log(f"network error ({type(e).__name__}), retry in {delay:.0f}s")
            time.sleep(delay)
            delay *= 2
            continue
        if r.status_code == 200:
            audios = r.json().get("audios") or []
            if not audios:
                raise RuntimeError("API returned no audio")
            blobs = [base64.b64decode(a) for a in audios]
            return blobs[0] if len(blobs) == 1 else _concat_wavs(blobs)
        if r.status_code in (429, 500, 502, 503, 504) and attempt < max_retries:
            log(f"{api_error(r)}; retry in {delay:.0f}s")
            time.sleep(delay)
            delay *= 2
            continue
        raise RuntimeError(api_error(r))
    raise RuntimeError("unreachable")


def _read_wav(data: bytes) -> tuple[wave._wave_params, bytes]:
    with wave.open(io.BytesIO(data)) as w:
        return w.getparams(), w.readframes(w.getnframes())


def _concat_wavs(blobs: list[bytes]) -> bytes:
    params, frames = None, []
    for b in blobs:
        p, f = _read_wav(b)
        if params and (p.nchannels, p.sampwidth, p.framerate) != (params.nchannels, params.sampwidth, params.framerate):
            raise RuntimeError("API returned chunks with different WAV formats")
        params = params or p
        frames.append(f)
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(params.nchannels)
        w.setsampwidth(params.sampwidth)
        w.setframerate(params.framerate)
        w.writeframes(b"".join(frames))
    return out.getvalue()


def main() -> None:
    job = json.load(open(sys.argv[1]))
    mcfg = job.get("model", {}) or {}
    key = os.environ.get("SARVAM_API_KEY", "").strip()
    results = []
    if not key:
        log("SARVAM_API_KEY is not set (synth.py loads it from the repo-root .env)")
        results = [{"id": it["id"], "ok": False, "out": it.get("out"), "error": "SARVAM_API_KEY not set", "chars": 0}
                   for it in job["items"]]
        json.dump(results, open(job["results"], "w"), ensure_ascii=False, indent=1)
        return

    sr = int(mcfg.get("speech_sample_rate", 48000))
    max_retries = int(mcfg.get("max_retries", 4))
    url = mcfg["base_url"].rstrip("/") + "/text-to-speech" if mcfg.get("base_url") else API_URL
    total_chars = 0
    headers = {"api-subscription-key": key, "Content-Type": "application/json"}
    with httpx.Client(headers=headers, timeout=float(mcfg.get("timeout_sec", 60))) as client:
        for it in job["items"]:
            res = {"id": it["id"], "ok": False, "out": it.get("out"), "sr": None, "gen_sec": 0.0,
                   "chars": 0, "error": None}
            t0 = time.time()
            try:
                if "turns" in it:
                    raise ValueError("dialogue items are not supported by sarvam (set dialogue: false)")
                p = dict(it.get("params") or {})
                if p.get("direction"):
                    log(f"{it['id']}: direction ignored (no native style control): {p['direction'][:60]!r}")
                text = clean_text(it["text"])
                if not text:
                    raise ValueError("empty text after stripping tags")
                if not p.get("speaker"):
                    raise ValueError("params.speaker is required")
                body = {
                    "language_code": p.get("language_code") or mcfg.get("language_code") or None,
                    "model": p.get("model") or mcfg.get("name", "bulbul:v3"),
                    "speech_sample_rate": sr,
                    "output_audio_codec": "wav",
                    "enable_preprocessing": bool(p.get("enable_preprocessing", mcfg.get("enable_preprocessing", False))),
                    **{k: p[k] for k in API_PARAMS if p.get(k) is not None},
                }
                chunks = chunk_text(text)
                wavs = []
                for c in chunks:
                    wavs.append(synth_chunk(client, url, {**body, "text": c}, max_retries))
                    res["chars"] += len(c)  # billed per character, counted on what we sent
                data = wavs[0] if len(wavs) == 1 else _concat_wavs(wavs)
                params, frames = _read_wav(data)  # validates the WAV
                # Re-write with a clean header (API WAV headers may carry streaming-style sizes).
                # mkdir first: a missing output dir used to fail AFTER the paid call (2026-12-08, 9 calls).
                Path(it["out"]).parent.mkdir(parents=True, exist_ok=True)
                with wave.open(it["out"], "wb") as w:
                    w.setnchannels(params.nchannels)
                    w.setsampwidth(params.sampwidth)
                    w.setframerate(params.framerate)
                    w.writeframes(frames)
                dur = len(frames) / (params.framerate * params.nchannels * params.sampwidth)
                res.update(ok=True, sr=params.framerate, gen_sec=round(time.time() - t0, 2), audio_sec=round(dur, 2))
                log(f"{it['id']}: {body['model']}/{body['speaker']} {res['chars']} chars -> {dur:.2f}s audio "
                    f"in {res['gen_sec']:.2f}s")
            except Exception as e:  # report per item; caller decides on retry
                res.update(error=str(e)[:600], gen_sec=round(time.time() - t0, 2))
                log(f"{it['id']} FAILED: {res['error']}")
            total_chars += res["chars"]
            results.append(res)
    log(f"total billable chars this job: {total_chars}")
    json.dump(results, open(job["results"], "w"), ensure_ascii=False, indent=1)


if __name__ == "__main__":
    main()
