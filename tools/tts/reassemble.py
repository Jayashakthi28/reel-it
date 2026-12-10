"""Offline re-assembly of a reel whose takes are already on disk: no engine, no key, no cost.

    cd tools/tts
    uv run reassemble.py ../../renders/voice-work/<id> \
        --script ../../content/reels/<id>/script.json --out ../../renders/voice-work/<id>/v3-offline \
        [--pace-profile natural] [--voices <a voices config>]

Why: a cut/pace/time-stretch change must be verifiable on audio that was already paid for (or already
free-quota'd), without spending another request. This tool reads the job JSON in `<work>/jobs/` to find the
whole takes the engine produced, re-cuts them with the CURRENT rules (`ttslib.cuts_from_words_detailed`
margins + energy minimum), slices and post-processes each scene exactly as `synth.dialogue_chunk` does, and
re-assembles the track with the CURRENT pacing profile — then reports the clip gate, pacing and seam jitter.

It writes ONLY to `--out` (refuses the renderer's `public/`), never touches the reel, the content or the cache, and
never calls a TTS engine. Local Whisper (already cached) backfills word timings; they are memoised under
`<work>/words/`.
"""

from __future__ import annotations

import argparse
import json
import sys
import types
from pathlib import Path

import numpy as np
import soundfile as sf

import synth
import ttslib


def log(msg: str) -> None:
    print(ttslib.redact(msg), file=sys.stderr, flush=True)


def take_items(work: Path) -> list[dict]:
    """The whole takes named by the worker job files, in request order (patch items are reported, not spliced)."""
    items, skipped = [], []
    for jf in sorted((work / "jobs").glob("job_*.json")):
        job = json.loads(jf.read_text())
        for it in job.get("items", []):
            if not it.get("turns"):
                continue
            wav = Path(it["out"])
            if "p__" in str(it["id"]):  # a patch take would need splicing, not a plain re-cut
                skipped.append(it["id"])
                continue
            if not wav.exists():
                skipped.append(it["id"])
                continue
            items.append({"id": it["id"], "wav": wav, "turns": it["turns"],
                          "model": (job.get("model") or {}).get("model")})
    if skipped:
        log(f"!! skipped take(s) with no cached audio or a patch take: {', '.join(skipped)}")
    return items


def words_for(work: Path, item: dict, repo: str, language: str) -> list[dict]:
    """Word timestamps from the local Whisper, memoised under <work>/words/ (no engine, no network)."""
    cache = work / "words" / f"{item['id']}.json"
    if cache.exists():
        return json.loads(cache.read_text())
    log(f"-- ASR {item['id']}: {item['wav'].name} (local Whisper, cached model)")
    ws = ttslib.transcribe_words(item["wav"], repo, language)
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(ws, ensure_ascii=False))
    return ws


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("work", type=Path, help="voice work dir holding jobs/ and the raw takes (renders/voice-work/<id>)")
    ap.add_argument("--script", type=Path, required=True, help="the script.json the cached takes were made from")
    ap.add_argument("--out", type=Path, required=True, help="output dir (never the renderer's public/<id>)")
    ap.add_argument("--voices", type=Path, default=None, help="voices file (default: meta.format's preset)")
    ap.add_argument("--pace-profile", default=None, help="override meta.pace_profile in memory (the script is not edited)")
    ap.add_argument("--takes-dir", type=Path, default=None, help="scratch dir for slices (default <work>/v3)")
    args = ap.parse_args()

    out_dir = args.out.resolve()
    public = (ttslib.REPO / "video" / "public").resolve()
    if out_dir == public or public in out_dir.parents:
        log(f"!! refusing to write into {public}; choose another --out")
        return 2
    work = args.work.resolve()
    scratch = (args.takes_dir or (work / "v3")).resolve()
    for sub in ("raw", "takes"):
        (scratch / sub).mkdir(parents=True, exist_ok=True)

    script = json.loads(args.script.read_text())
    if args.pace_profile:
        script = {**script, "meta": {**(script.get("meta") or {}), "pace_profile": args.pace_profile}}
    cfg, fmt_name = synth.resolve_config(types.SimpleNamespace(voices=args.voices), script)
    d = cfg["defaults"]
    jobs, problems = synth.build_jobs(cfg, script)
    if problems:
        for p in problems:
            log("!! " + p)
        return 2
    jobs_by_id = {j["id"]: j for j in jobs}
    ctx = synth.Ctx(cfg, types.SimpleNamespace(no_qa=True, takes=None), scratch, runner=None)
    prof = cfg.get("pacing") or {}

    log(f"reel {script.get('id') or args.script.parent.name}: {len(jobs)} voiced scene(s), format {fmt_name}, "
        f"profile {prof.get('name')}, atempo {((prof.get('atempo') or {}).get('enabled'))}, script {args.script.name}")

    takes = take_items(work)
    if not takes:
        log(f"!! no whole takes found under {work / 'jobs'}")
        return 2
    lo, hi = d.get("dialogue_plausible_ratio", [0.3, 3.0])
    pre, tail = ttslib.cut_margins_ms(d)
    chosen: dict[str, dict] = {}
    nat_gaps: dict[str, tuple[str, float]] = {}
    cut_report = []
    for item in takes:
        ids = [t["scene_id"] for t in item["turns"]]
        present = [jobs_by_id[sid] for sid in ids if sid in jobs_by_id]
        missing = [sid for sid in ids if sid not in jobs_by_id]
        if missing:
            log(f"!! {item['id']}: scene(s) not in this script: {', '.join(missing)} (wrong --script?)")
            return 2
        audio, sr = ttslib.read_mono(item["wav"])
        dur = len(audio) / sr
        words = words_for(work, item, ctx.asr_repo, ctx.lang["asr_language"])
        got = ttslib.cuts_from_words_detailed(words, [j["text_plain"] for j in present], audio, sr, pre, tail)
        method = "asr"
        if not got:
            log(f"!! {item['id']}: no safe ASR cut (words run together) -> energy split")
            cuts = ttslib.cuts_from_energy(audio, sr, len(present),
                                           floor_db=float(d.get("energy_split_floor_db", -35)))
            got = (cuts, []) if cuts else None
            method = "energy"
        if not got or not ttslib.valid_cuts(got[0], dur) or \
                not ttslib.plausible_cuts(got[0], dur, [ttslib.plain_len(j["text"]) for j in present], lo, hi):
            log(f"!! {item['id']}: no usable cut points ({dur:.2f}s, {len(present)} scenes)")
            return 1
        cuts, spans = got
        scenes = synth.slice_take(ctx, audio, sr, present, cuts, spans, f"{item['id']}-v3", scratch, method,
                                  {"take": 0, "model": item.get("model"), "cached": True})
        for a, b in zip(present, present[1:]):
            if a["id"] in scenes and b["id"] in scenes:
                nat_gaps[a["id"]] = (b["id"], scenes[b["id"]]["abs_start"] - scenes[a["id"]]["abs_end"])
        chosen.update(scenes)
        cut_report.append({"take": item["id"], "wav": str(item["wav"]), "model": item.get("model"),
                           "duration_sec": round(dur, 3), "method": method,
                           "cuts": [round(c, 3) for c in cuts], "margins": spans,
                           "scenes": [j["id"] for j in present],
                           "wide_cuts": sum(1 for s in spans if s["mode"] != "margins")})
        log(f"-- {item['id']}: {len(present)} scene(s) cut by {method}; "
            f"{sum(1 for s in spans if s['mode'] != 'margins')} cut(s) in a short gap")

    absent = [j["id"] for j in jobs if j["id"] not in chosen]
    if absent:
        log(f"!! no take covers scene(s): {', '.join(absent)}")
        return 1

    qa: dict = {"reel": script.get("id") or args.script.parent.name, "format": fmt_name,
                "profile": prof.get("name"), "script": str(args.script), "offline": True,
                "engine_calls": 0, "chunks": [], "scenes": {}}
    try:
        timing = synth.assemble(ctx, script, jobs_by_id, chosen, nat_gaps, out_dir, qa)
    except (synth.PacingError, synth.ClipGateError) as e:
        log(f"!! {e}")
        (out_dir).mkdir(parents=True, exist_ok=True)
        (out_dir / "qa-v3.json").write_text(json.dumps(qa, ensure_ascii=False, indent=2, default=str) + "\n")
        return 1
    (out_dir / "timing.json").write_text(json.dumps(timing, ensure_ascii=False, indent=2) + "\n")
    gate, pm, jt = qa.get("clip_gate") or {}, qa.get("pacing") or {}, qa.get("jitter") or {}
    report = {"script": str(args.script), "out": str(out_dir), "profile": prof.get("name"),
              "total_sec": timing["totalSec"], "takes": cut_report, "clip_gate": gate, "pacing": pm,
              "jitter": {k: v for k, v in jt.items() if k != "seams"},
              "seams": jt.get("seams", []),
              "cut_margins_ms": {"pre": pre, "tail": tail},
              "same_take_seams": [e["id"] for e in qa["timeline"] if e.get("how") == "same_take"]}
    (out_dir / "report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2, default=str) + "\n")
    (out_dir / "qa-v3.json").write_text(json.dumps(qa, ensure_ascii=False, indent=2, default=str) + "\n")

    log(f"clip gate: {len(gate.get('segments') or {})} segment(s), failures {gate.get('failures')}")
    log(f"pacing [{pm.get('profile')}]: {pm.get('words_per_sec')} words/s, non-speech {pm.get('non_speech_pct')}%, "
        f"total {timing['totalSec']:.2f} s, atempo {pm.get('atempo_factor')}, verdict {pm.get('verdict')}")
    log(f"seams: max |level jump| {jt.get('max_abs_jump_db')} dB, flagged {jt.get('flagged')}")
    log(f"wrote {out_dir}/dialogue.wav + timing.json + report.json + qa-v3.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
