"""Voice stage CLI: content/reels/<id>/script.json -> <out>/dialogue.wav + <scene-id>.wav + timing.json (v2)

    cd tools/tts && uv run synth.py ../../content/reels/<id>/script.json --out ../../video/public/reels/<id>/
    cd tools/tts && uv run synth.py <script.json> --dry-run [--plan-out plan.json]     # no key, no engine call

Script format: docs/architecture.md (scenes, meta.format/series, mode, pause_class, breath_before,
direction_en; the older `text_ta`/`caption_ta` field names are still read).
Worker protocol: ttslib.run_engine and each engines/<name>/worker.py docstring.
Voices/engines: voices.yaml (or --voices <file>); `formats.<meta.format>` names a preset and its
loudness/room-tone overrides, so engine choice stays in YAML (AGENTS.md rule 3).

Modes
- dialogue: every voiced character resolves to the same engine with `dialogue: true` -> consecutive voiced
  scenes are sent as dialogue items (<= dialogue_max_chars each) so the engine performs the conversation
  with context. serial-narrated sends ONE item for the whole part (pauses are inserted later, by design).
  Per-scene clips are cut from the result using the engine's `segments`, else ASR word timestamps, else an
  energy split (N-1 cuts at the largest gaps); each cut is validated by per-scene CER. If alignment fails
  a comic chunk falls back to single-line mode; a serial-narrated part FAILS (exit 1, no timing.json)
  instead, because the fallback would spend one request per scene against the free tier's 10/day. The
  deliberate case needs --allow-single-line-fallback, which logs the request count it will spend.
- single-line: one item per scene (always used for mixed engines and for engines without dialogue support).

Dialogue grouping is the configured strategy: `per-speaker` (the Gemini preset's default)
sends ONE single-speaker request per speaker; `chunked` caps turns per request; `multi-speaker` is the
historical grouping; `merge_same_speaker` merges consecutive same-speaker scenes and splits the audio back
at the known scene boundaries. EVERY dialogue take passes the TURN-COVERAGE GATE: its ASR words are
fuzzy-aligned per scene (character-level, tolerant of dialect/ASR spelling) and a take with a
missing or garbled turn is rejected, never shipped. `--patch` spends ONE extra request for the missing
turns (with neighbouring context) and splices them in.

Every take is post-processed (trim, high-pass, optional tempo/warmth, de-ess; NO per-line loudnorm), scored
(reject CER > qa.max_cer; otherwise prefer low CER, then high pitch SD, then ECAPA similarity to an optional
reference), and the chosen clips are placed on ONE dialogue track (0.3 s lead-in, pause_after_ms gaps or
clamped natural dialogue gaps, negative values overlap/mix), levelled per speaker, then loudness-normalised
once (two-pass loudnorm). serial-narrated inserts the designed pause classes exactly (no clamp), keeps a
decay tail scaled to the smallest designed pause around each clip (so a tail plus the next clip's head cannot
fill a comma break) and
lays deterministic room tone under the track (-14 LUFS / -1.0 dBTP; comic stays -16 / -1.5). Engine outputs are
cached (keyed by everything that changes the audio); cloud character use is budgeted (--max-chars) and costed.
A run with failed scenes exits non-zero and does NOT write timing.json.
Exit codes: 0 ok, 1 failed scenes, 2 bad input/config, 3 character budget exceeded.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import json
import math
import sys
import time
from pathlib import Path

import numpy as np
import soundfile as sf

import ttslib
import word_times

REPO = ttslib.REPO
MIN_PAUSE_MS = -350
XFADE_SEC = 0.01  # 10 ms crossfade where two clips are one continuous sentence (their edge fades overlap exactly)


def log(msg: str) -> None:
    print(ttslib.redact(msg), file=sys.stderr, flush=True)


def scene_text(scene: dict, field: str = "text") -> str:
    """A scene's spoken text (`text`), with the older `text_ta` spelling accepted."""
    return str(scene.get(field) or scene.get(f"{field}_ta") or "")


def seed_for(key: str, attempt: int, take: int) -> int:
    h = int(hashlib.sha1(key.encode()).hexdigest()[:6], 16)
    return h + 1000 * attempt + take


def _num(x):
    """JSON-safe number (NaN/inf -> None)."""
    if x is None:
        return None
    x = float(x)
    return round(x, 4) if math.isfinite(x) else None


class Ctx:
    def __init__(self, cfg: dict, args, work: Path, runner: ttslib.EngineRunner):
        self.cfg, self.args, self.work, self.runner = cfg, args, work, runner
        self.d = cfg["defaults"]
        self.qa = not args.no_qa
        self.asr_repo = self.d["qa"]["asr_repo"]
        self.lang = ttslib.language_cfg(cfg)
        self.max_cer = float(self.d["qa"].get("max_cer", 0.5))
        self.weights = self.d.get("selection") or {}
        self.fmt = cfg.get("format") or {}
        self.fmt_name = self.fmt.get("name") or "comic"
        self.designed = self.fmt_name == "serial-narrated"
        self.room_tone = (self.fmt.get("room_tone") or {}) if self.designed else {}
        self.pacing = cfg.get("pacing") or {}

    def takes_for(self, engine: str) -> int:
        return takes_for(self.cfg, self.args, engine)


def takes_for(cfg: dict, args, engine: str) -> int:
    """Takes (= API requests for a cloud engine, one per take) for this engine."""
    if args.takes:
        return max(1, args.takes)
    e = ttslib.engine_cfg(cfg, engine)
    return max(1, int(e.get("takes") or cfg["defaults"].get("takes", 1)))


def request_range(cfg: dict, args, jobs: list[dict]) -> tuple[int, int]:
    """Honest request range for sending these items as single-line items.

    The low end is `takes` per scene; the high end also counts the caller's one retry of a scene that
    produced no acceptable take and the worker's own retries per item (`max_retries` re-sends x
    `quality_retries` regenerates), because a rejected take still spends a request."""
    low = high = 0
    for j in jobs:
        t = takes_for(cfg, args, j["engine"])
        m = ttslib.engine_cfg(cfg, j["engine"]).get("model") or {}
        per_item = t * (int(m.get("max_retries", 4)) + 1) * (int(m.get("quality_retries", 1)) + 1)
        low += t
        high += 2 * per_item  # single_line() retries a failed scene once with new seeds
    return low, max(low, high)


def keep_edges_ms(neighbours: list[tuple[int, bool]]) -> int:
    """Kept edge silence (head AND tail) for one designed clip.

    A clip's kept tail and the next clip's kept head both sit in the SAME designed gap, so both are sized
    from the SMALLEST designed pause touching the clip — its own and the pauses of the voiced scenes on
    either side. (Sizing by its own pause and the next one alone is not enough: the clip's HEAD sits in the
    previous gap, so s5 comma 250 -> s6 beat 600 would keep 200 ms of head inside a 250 ms break.)
    `neighbours` holds (resolved pause_ms, has_a_designed_pause) for the clip and each side that exists.
    80 ms when any of them has no designed pause (nothing to protect); 240 ms cap."""
    if not all(designed for _, designed in neighbours):
        return 80
    return min(240, max(80, min(ms for ms, _ in neighbours) // 3))


# ----------------------------------------------------------------------------- take evaluation

def evaluate(ctx: Ctx, job: dict, raw: Path, final: Path, cand: dict,
             pad_edges: tuple[bool, bool] = (True, True)) -> dict:
    cand.update(ttslib.process_clip(raw, final, ctx.d, job["post"], keep_ms=job.get("keep_ms"),
                                    pad_edges=pad_edges))
    cand["final"] = str(final)
    # CLIP GATE: the processed clip that would ship must start and end in silence.
    edge_sec, max_ratio = ttslib.clip_gate_cfg(ctx.d)
    audio, sr = ttslib.read_mono(final)
    g = ttslib.clip_gate(audio, sr, max_ratio=max_ratio, edge_sec=edge_sec)
    cand["edges"] = {"head": round(g["head"], 4), "tail": round(g["tail"], 4)}
    if not g["ok"]:
        cand["clip_gate"] = "fail: " + str(g["reason"])
        log(f"   !! clip gate {job['id']}: {g['reason']} (onset/decay chopped at the segment edge)")
    else:
        cand["clip_gate"] = "pass"
    if ctx.qa:
        cand["asr"] = ttslib.transcribe(final, ctx.asr_repo, ctx.lang["asr_language"])
        cand["cer"] = round(ttslib.cer(job["text_plain"], cand["asr"]), 4)
        cand["pitch_sd"] = _num(ttslib.pitch_sd(final))
    else:
        cand["cer"] = 0.0
    return cand


def add_similarity(ctx: Ctx, pairs: list[tuple[dict, dict]]) -> None:
    """ECAPA cosine to the character's reference wav, only where there is a choice to make."""
    if not ctx.qa:
        return
    by_ref: dict[Path, list[dict]] = {}
    for job, cand in pairs:
        if job.get("reference"):
            by_ref.setdefault(job["reference"], []).append(cand)
    for ref, cands in by_ref.items():
        sims = ttslib.ecapa_similarity(ref, [Path(c["final"]) for c in cands], log=sys.stderr)
        for c in cands:
            if c["final"] in sims:
                c["similarity"] = _num(sims[c["final"]])


def select(ctx: Ctx, cands: list[dict]) -> dict | None:
    """Pick a take. A take that fails the CLIP GATE is only used when nothing else exists: assembly then
    fails the build and lists the scene, which is better than silently shipping a chopped onset."""
    if not cands:
        return None
    clean = [c for c in cands if not str(c.get("clip_gate", "")).startswith("fail")]
    pool = clean or cands
    if not ctx.qa:
        return pool[0]
    ok = []
    for c in pool:
        if c["cer"] > ctx.max_cer:
            c["rejected"] = f"CER {c['cer']:.2f} > {ctx.max_cer}"
        else:
            c["score"] = round(ttslib.take_score(c, ctx.weights), 4)
            ok.append(c)
    return max(ok, key=lambda c: c["score"]) if ok else None


def summary(c: dict) -> dict:
    keys = ("take", "attempt", "method", "seed", "cached", "chars", "gen_sec", "duration", "speech_sec", "cer", "asr",
            "pitch_sd", "similarity", "score", "rejected", "error", "final", "edges", "clip_gate",
            "cut_pre_margin_ms", "cut_tail_margin_ms", "cut_margins_ok")
    return {k: c[k] for k in keys if k in c}


# ----------------------------------------------------------------------------- single-line mode

def narration_fields(ctx: Ctx, j: dict) -> dict:
    """Item/turn fields from reel-script v0.4. Comic (and v0.3) runs add none, so their items stay byte-identical."""
    if not ctx.designed:
        return {}
    f = {"mode": j.get("mode"), "pause_class": j.get("pause_class"), "breath": bool(j.get("breath")),
         "pause_ms": int(j.get("pause_ms") or 0)}
    if not f["pause_class"]:
        f.pop("pause_class")
    if not f["breath"]:
        f.pop("breath")
    return f


def single_line(ctx: Ctx, jobs: list[dict], chosen: dict, qa: dict) -> list[dict]:
    """Synthesise each scene on its own (takes + one retry). Fills `chosen`; returns failed jobs."""
    pending = jobs
    for attempt in (0, 1):  # first try + one retry with fresh seeds
        if not pending:
            break
        by_engine: dict[str, list[tuple[dict, dict]]] = {}
        for j in pending:
            for t in range(ctx.takes_for(j["engine"])):
                iid = f"{j['id']}__a{attempt}t{t}"
                item = {"id": iid, "text": j["text_engine"], "params": j["params"], "seed": seed_for(j["id"], attempt, t),
                        "out": str(ctx.work / "raw" / f"{iid}.wav"), **narration_fields(ctx, j)}
                if ctx.designed:
                    item["pause_tags"] = bool(ctx.d.get("pause_tags", False))
                by_engine.setdefault(j["engine"], []).append((j, item))
        cands: dict[str, list[dict]] = {j["id"]: [] for j in pending}
        pairs = []
        for engine, lst in by_engine.items():
            log(f"-- {engine}: {len(lst)} single-line take(s), attempt {attempt}")
            try:
                res = ctx.runner.run(engine, [it for _, it in lst])
            except ttslib.BudgetExceeded:
                raise
            except Exception as e:
                log(f"!! engine {engine} crashed: {e}")
                res = {}
            for j, it in lst:
                r = res.get(it["id"], {"ok": False, "error": "engine crashed"})
                take = int(it["id"].rsplit("t", 1)[1])
                c = {"take": take, "attempt": attempt, "seed": it["seed"], "cached": r.get("cached", False),
                     "chars": r.get("chars"), "gen_sec": r.get("gen_sec")}
                qa["scenes"].setdefault(j["id"], {"mode": "single", "engine": j["engine"], "takes": []})
                if not r.get("ok"):
                    c["error"] = r.get("error")
                    log(f"   {j['id']} a{attempt} take {take}: FAILED {c['error']}")
                    qa["scenes"][j["id"]]["takes"].append(c)
                    continue
                evaluate(ctx, j, Path(it["out"]), ctx.work / "takes" / f"{it['id']}.wav", c)
                if ctx.qa:
                    log(f"   {j['id']} a{attempt} take {take}: {c['speech_sec']:.2f}s CER {c['cer']:.2f} "
                        f"pitchSD {c.get('pitch_sd')} | {c['asr']}")
                cands[j["id"]].append(c)
                pairs.append((j, c))
        if any(len(v) > 1 for v in cands.values()):
            add_similarity(ctx, [(j, c) for j, c in pairs if len(cands[j["id"]]) > 1])
        still = []
        for j in pending:
            best = select(ctx, cands[j["id"]])
            qa["scenes"][j["id"]]["takes"].extend(summary(c) for c in cands[j["id"]])
            if best:
                chosen[j["id"]] = best
                qa["scenes"][j["id"]].update(mode="single", chosen={"attempt": attempt, "take": best["take"]})
            else:
                log(f"!! {j['id']}: no acceptable take" + (" - retrying once with new seeds" if attempt == 0 else ""))
                still.append(j)
        pending = still
    return pending


# ----------------------------------------------------------------------------- dialogue mode

def make_chunks(script: dict, jobs_by_id: dict, max_chars: int) -> list[list[dict]]:
    """Consecutive voiced scenes (a `none` scene breaks the run), split so each chunk <= max_chars (tags stripped)."""
    groups, cur = [], []
    for sc in script["scenes"]:
        if sc["id"] in jobs_by_id:
            cur.append(jobs_by_id[sc["id"]])
        elif cur:
            groups.append(cur)
            cur = []
    if cur:
        groups.append(cur)
    chunks = []
    for g in groups:
        c, n = [], 0
        for j in g:
            ln = ttslib.plain_len(j["text"])
            if c and n + ln > max_chars:
                chunks.append(c)
                c, n = [], 0
            c.append(j)
            n += ln
        if c:
            chunks.append(c)
    return chunks


def find_cuts(ctx: Ctx, method: str, r: dict, wav: Path, audio: np.ndarray, sr: int, jobs: list[dict],
              words: list[dict] | None = None) -> tuple[list[float] | None, list[dict]]:
    """(cuts, cut_spans). ASR cuts carry their measured margins (tail after the earlier word, pre-roll
    before the later one) so the build can prove a cut did not chop a word."""
    ids = [j["id"] for j in jobs]
    if method == "segments":
        return ttslib.cuts_from_segments(r.get("segments"), ids, len(audio) / sr), []
    if method == "asr":
        ws = words if words is not None else ttslib.transcribe_words(wav, ctx.asr_repo, ctx.lang["asr_language"])
        pre, tail = ttslib.cut_margins_ms(ctx.d)
        got = ttslib.cuts_from_words_detailed(ws, [j["text_plain"] for j in jobs], audio, sr, pre, tail)
        return (got[0], got[1]) if got else (None, [])
    return ttslib.cuts_from_energy(audio, sr, len(jobs), floor_db=float(ctx.d.get("energy_split_floor_db", -35))), []


# ----------------------------------------------------------------------------- dialogue planning

def dialogue_settings(cfg: dict, args) -> dict:
    """Strategy + modifiers: CLI wins, then the voices config, then the historical behaviour.

    Config keys are `defaults.dialogue.{strategy,merge_same_speaker,max_turns,coverage_min}`; the
    older flat spellings (`dialogue_strategy`, ...) are still read so a preset need not be rewritten."""
    d = cfg["defaults"]
    dg = d.get("dialogue") or {}
    strategy = (getattr(args, "strategy", None) or dg.get("strategy") or d.get("dialogue_strategy")
                or "multi-speaker")
    merge = getattr(args, "merge_same_speaker", None)
    if merge is None:
        merge = dg.get("merge_same_speaker", d.get("dialogue_merge_same_speaker", False))
    max_turns = (getattr(args, "max_turns", None) or dg.get("max_turns") or d.get("dialogue_max_turns") or 12)
    coverage = float(dg.get("coverage_min", d.get("dialogue_coverage_min", 0.75)))
    return {"strategy": strategy, "merge": bool(merge), "max_turns": int(max_turns), "coverage": coverage}


def _turn(jobs: list[dict]) -> dict:
    """One turn of a request: one scene, or several consecutive same-speaker scenes merged."""
    params = copy.deepcopy(jobs[0]["params"])
    dirs = []
    for j in jobs:
        dr = j["params"].get("direction")
        if dr and dr not in dirs:
            dirs.append(dr)
    if dirs:
        params["direction"] = "; ".join(dirs)
    return {"scene_ids": [j["id"] for j in jobs], "jobs": jobs,
            "text_engine": " ".join(j["text_engine"] for j in jobs), "params": params}


def _turn_groups(chunk: list[dict], merge: bool) -> list[list[dict]]:
    if not merge:
        return [[j] for j in chunk]
    out: list[list[dict]] = []
    for j in chunk:
        if out and out[-1][-1]["speaker"] == j["speaker"]:
            out[-1].append(j)
        else:
            out.append([j])
    return out


def plan_dialogue_requests(cfg: dict, designed: bool, fmt: dict, script: dict, jobs: list[dict],
                           settings: dict) -> list[dict]:
    """Group scenes into dialogue requests for the chosen strategy.

    per-speaker: one request per speaker (2 for a two-hander), whatever the reel's length.
    chunked:     consecutive voiced runs split every `max_turns` scenes.
    multi-speaker: the historical grouping (whole serial part, else <= dialogue_max_chars chunks).
    `merge_same_speaker` merges consecutive same-speaker scenes into one turn (not for
    per-speaker, which is already one speaker per request)."""
    if not jobs:
        return []
    jobs_by_id = {j["id"]: j for j in jobs}
    strategy = settings["strategy"]
    groups: list[list[dict]] = []
    if strategy == "per-speaker":
        order: list[str] = []
        for j in jobs:
            if j["speaker"] not in order:
                order.append(j["speaker"])
        groups = [[j for j in jobs if j["speaker"] == spk] for spk in order]
    elif strategy == "chunked":
        cur: list[dict] = []
        for sc in script["scenes"]:
            if sc["id"] in jobs_by_id:
                cur.append(jobs_by_id[sc["id"]])
                if len(cur) >= settings["max_turns"]:
                    groups.append(cur)
                    cur = []
            elif cur:
                groups.append(cur)
                cur = []
        if cur:
            groups.append(cur)
    else:
        if designed:
            groups = [jobs]
        else:
            ecfg = ttslib.engine_cfg(cfg, jobs[0]["engine"])
            cap = int(fmt.get("dialogue_max_chars") or ecfg.get("dialogue_max_chars")
                      or cfg["defaults"].get("dialogue_max_chars", 1200))
            groups = make_chunks(script, jobs_by_id, cap)
    reqs = []
    merge = settings["merge"] and strategy != "per-speaker"  # per-speaker already has one speaker per request
    for g in groups:
        turns = [_turn(t) for t in _turn_groups(g, merge)]
        scenes = [sid for t in turns for sid in t["scene_ids"]]
        reqs.append({"id": f"dlg{len(reqs):02d}", "strategy": strategy + ("+merge" if merge else ""),
                     "turns": turns, "scenes": scenes, "targets": set(scenes), "takes": None})
    return reqs


def _asr_words(ctx: Ctx, engine: str, r: dict, wav: Path) -> list[dict] | None:
    """ASR words for the coverage gate: the worker's own report only for an engine that opts in (the
    fake test engine), otherwise the real local Whisper when QA is on. --no-qa disables the gate."""
    ecfg = ttslib.engine_cfg(ctx.cfg, engine)
    if r.get("asr_words") and ecfg.get("accept_worker_asr_words"):
        return r["asr_words"]
    if ctx.qa:
        return ttslib.transcribe_words(wav, ctx.asr_repo, ctx.lang["asr_language"])
    return None


def slice_take(ctx: Ctx, audio: np.ndarray, sr: int, present: list[dict], cuts: list[float],
               spans: list[dict], prefix: str, work: Path, method: str, extra: dict | None = None) -> dict[str, dict]:
    """Cut ONE take into its scenes, post-process each slice and gate it.

    Two consecutive scenes of the SAME speaker inside one take are one continuous performance: both slices
    are kept whole (keep_ms -1, no re-trim) so the take's own gap survives the seam and assembly can place
    them butted instead of re-gapping them. Every slice records its cut margins (tail after the earlier word,
    pre-roll before the later one) so the whole-take-ASR CER rescue can require them."""
    dur = len(audio) / sr
    edges = [0.0, *cuts, dur]
    n = len(present)
    inner: set[int] = set()
    for k in range(n - 1):
        if present[k]["speaker"] == present[k + 1]["speaker"]:
            inner.update((k, k + 1))
    pre_ms, tail_ms = ttslib.cut_margins_ms(ctx.d)
    scenes: dict[str, dict] = {}
    for k, j in enumerate(present):
        a, b = edges[k], edges[k + 1]
        seg = audio[int(a * sr): int(b * sr)]
        bnd = ttslib.speech_bounds(seg, sr) or (0, len(seg))
        stem = f"{prefix}__{j['id']}"
        raw = work / "raw" / f"{stem}.wav"
        sf.write(str(raw), seg, sr, subtype="FLOAT")
        # The TAIL of a slice that runs into the next scene of the same speaker is kept to the cut, so the
        # take's own gap survives; its head is trimmed normally (trimming only removes pre-speech silence).
        same_next = k < n - 1 and k in inner
        base_keep = j.get("keep_ms")
        keep = (base_keep if base_keep is not None else ctx.d.get("keep_silence_ms", 80), -1) if same_next else base_keep
        c = {"method": method, "abs_start": a + bnd[0] / sr, "abs_end": a + bnd[1] / sr,
             "seam_left": "same_take" if k in inner else "boundary",
             "seam_right": "same_take" if k in inner else "boundary", **(extra or {})}
        if spans and k > 0:
            c["cut_pre_margin_ms"] = spans[k - 1]["pre_margin_ms"]
        if spans and k < n - 1:
            c["cut_tail_margin_ms"] = spans[k]["tail_margin_ms"]
        c["cut_margins_ok"] = bool(
            (k == 0 or not spans or spans[k - 1]["pre_margin_ms"] >= pre_ms)
            and (k == n - 1 or not spans or spans[k]["tail_margin_ms"] >= tail_ms))
        jj = {**j, "keep_ms": keep}
        # Pad only a TAKE edge (the slice's outer side). A cut edge is never padded, so the clip gate can
        # still see a chopped onset/decay there.
        evaluate(ctx, jj, raw, work / "takes" / f"{stem}.wav", c,
                 pad_edges=(k == 0, k == n - 1))
        scenes[j["id"]] = c
    return scenes


def dialogue_chunk(ctx: Ctx, ci: int, req: dict, qa: dict) -> dict | None:
    """Synthesise one planned request. Returns {scenes, gaps, missing} or None.

    Every take passes the TURN-COVERAGE GATE first: its ASR words are fuzzy-aligned to the original
    scene texts (character-level, so dialect/ASR spelling variation is tolerated) and a take with a
    missing or garbled scene is rejected. With --patch the covered scenes are kept and the missing
    ones are returned for one repair request (patch_request)."""
    turns = req["turns"]
    engine = turns[0]["jobs"][0]["engine"]
    ecfg = ttslib.engine_cfg(ctx.cfg, engine)
    flat = [j for t in turns for j in t["jobs"]]
    ids = [j["id"] for j in flat]
    takes = req.get("takes") or ctx.takes_for(engine)
    items = []
    for t in range(takes):
        iid = f"dlg{ci:02d}{'p' if req.get('patch') else ''}__t{t}"
        item_turns = []
        for k, turn in enumerate(turns):
            f = narration_fields(ctx, turn["jobs"][0])
            last = narration_fields(ctx, turn["jobs"][-1])
            f.update({key: last.get(key) for key in ("pause_class", "pause_ms") if last.get(key) is not None})
            if not f.get("pause_class"):
                f.pop("pause_class", None)
            text = turn["text_engine"]
            if req["strategy"].startswith("per-speaker") and k < len(turns) - 1:
                text += "\n"  # a clear separator between one speaker's lines; ASR/counting ignore it
            item_turns.append({"scene_id": turn["scene_ids"][0], "text": text,
                               "params": turn["params"], **f})
        item = {"id": iid, "out": str(ctx.work / "raw" / f"{iid}.wav"),
                "seed": seed_for("dlg:" + "+".join(req["scenes"]), 0, t),
                "turns": item_turns, "dialogue_params": ecfg.get("dialogue_params") or {}}
        if ctx.designed:
            item["pause_tags"] = bool(ctx.d.get("pause_tags", False))
        items.append(item)
    qc = {"chunk": ci, "engine": engine, "strategy": req["strategy"], "scenes": ids, "turns": len(turns),
          "chars_plain": sum(ttslib.plain_len(j["text"]) for j in flat), "takes": []}
    qa["chunks"].append(qc)
    log(f"-- {engine}: dialogue request {ci} [{req['strategy']}] ({len(turns)} turns, {qc['chars_plain']} chars), "
        f"{len(items)} take(s)")
    try:
        res = ctx.runner.run(engine, items)
    except ttslib.BudgetExceeded:
        raise
    except Exception as e:
        log(f"!! engine {engine} crashed on dialogue request {ci}: {e}")
        qc["error"] = str(e)
        return None
    lo, hi = ctx.d.get("dialogue_plausible_ratio", [0.3, 3.0])
    dg = ctx.d.get("dialogue") or {}
    cov_min = float(dg.get("coverage_min", ctx.d.get("dialogue_coverage_min", 0.75)))
    good = []
    for t, it in enumerate(items):
        r = res.get(it["id"], {"ok": False, "error": "missing result"})
        tq = {"take": t, "seed": it["seed"], "cached": r.get("cached", False), "chars": r.get("chars"),
              "segments_from_engine": r.get("segments") is not None, "methods": []}
        qc["takes"].append(tq)
        if not r.get("ok"):
            tq["error"] = r.get("error")
            log(f"   dlg{ci} take {t}: FAILED {tq['error']}")
            continue
        wav = Path(it["out"])
        audio, sr = ttslib.read_mono(wav)
        dur = len(audio) / sr
        words = _asr_words(ctx, engine, r, wav)
        bad: set[str] = set()
        if words:
            cov = ttslib.turn_coverage(words, [j["text_plain"] for j in flat])
            if cov:
                tq["coverage"] = {j["id"]: c["ratio"] for j, c in zip(flat, cov)}
                bad = {j["id"] for j, c in zip(flat, cov) if c["ratio"] < cov_min}
        targets = req.get("targets") or set(ids)
        bad_targets = [sid for sid in ids if sid in bad and sid in targets]
        if bad_targets:
            tq["fail"] = "turn coverage: missing/garbled " + ", ".join(
                f"{sid} ({tq['coverage'][sid]:.2f})" for sid in bad_targets)
            log(f"   dlg{ci} take {t}: {tq['fail']}")
            if not ctx.args.patch:
                continue
        present = [j for j in flat if j["id"] not in bad]
        if not present:
            tq["fail"] = "turn coverage: no scene left"
            continue
        merged = any(len(t["jobs"]) > 1 for t in turns)
        methods = (["segments"] if r.get("segments") and len(present) == len(turns) and not merged else []) \
            + (["asr"] if words else []) + ["energy"]
        for m in methods:
            cuts, spans = find_cuts(ctx, m, r, wav, audio, sr, present, words)
            mq = {"method": m, "cuts": [round(c, 3) for c in cuts] if cuts else cuts}
            if spans:
                mq["margins"] = spans
            tq["methods"].append(mq)
            if not cuts and len(present) > 1:
                mq["fail"] = "no cut points"
                continue
            cuts = cuts or []
            if not ttslib.valid_cuts(cuts, dur):
                mq["fail"] = "segment too short / not increasing"
                continue
            if not ttslib.plausible_cuts(cuts, dur, [ttslib.plain_len(j["text"]) for j in present], lo, hi):
                mq["fail"] = "segment lengths implausible for the turn texts"
                continue
            scenes = slice_take(ctx, audio, sr, present, cuts, spans, f"dlg{ci:02d}__t{t}__{m}", ctx.work, m,
                                {"take": t, "seed": it["seed"], "cached": tq["cached"]})
            for j in present:
                c = scenes[j["id"]]
                if ctx.qa and words and c.get("cer", 0) > ctx.max_cer:
                    # Whole-take-ASR CER rescue. Isolated-segment ASR can degenerate into a repetition loop
                    # on a mid-stream cut. The rescue is only trusted
                    # for a segment whose cut kept its margins AND whose edge energy passed: it can never
                    # paper over a chopped word or a bad cut timestamp again.
                    if c.get("cut_margins_ok") and c.get("clip_gate") == "pass":
                        hyp = " ".join(w.get("word", "") for w in words
                                       if w.get("end", 0) > c["abs_start"] and w.get("start", 0) < c["abs_end"])
                        if hyp.strip():
                            alt = ttslib.cer(j["text_plain"], hyp)
                            if alt < c["cer"]:
                                c["asr_whole_take"] = hyp.strip()
                                c["cer"] = round(alt, 4)
            mq["scenes"] = {sid: summary(c) for sid, c in scenes.items()}
            bad_cer = [sid for sid, c in scenes.items() if ctx.qa and c["cer"] > ctx.max_cer]
            if bad_cer:
                mq["fail"] = "CER > max_cer for " + ", ".join(f"{s} ({scenes[s]['cer']:.2f})" for s in bad_cer)
                log(f"   dlg{ci} take {t} [{m}]: {mq['fail']}")
                continue
            log(f"   dlg{ci} take {t}: aligned by {m}" + (
                "; CER " + " ".join(f"{s}={c['cer']:.2f}" for s, c in scenes.items()) if ctx.qa else ""))
            good.append((tq, mq, scenes, bad_targets))
            break
    if not good:
        return None
    if len(good) > 1:
        add_similarity(ctx, [(next(j for j in flat if j["id"] == sid), c)
                             for _, _, sc, _ in good for sid, c in sc.items()])
    for tq, mq, scenes, missing in good:
        for c in scenes.values():
            c["score"] = round(ttslib.take_score(c, ctx.weights), 4) if ctx.qa else 0.0
        mq["score"] = round(float(np.mean([c["score"] for c in scenes.values()])), 4)
        mq["scenes"] = {sid: summary(c) for sid, c in scenes.items()}
    # Prefer the take with the fewest missing target turns, then the score.
    tq, mq, scenes, missing = min(good, key=lambda g: (len(g[3]), -g[1]["score"]))
    qc["chosen"] = {"take": tq["take"], "method": mq["method"]}
    if missing:
        qc["missing"] = missing
    gaps = {}
    if not req.get("patch"):
        for a, b in zip(ids, ids[1:]):
            if a in scenes and b in scenes:
                gaps[a] = (b, scenes[b]["abs_start"] - scenes[a]["abs_end"])
    for sid, c in scenes.items():
        qa["scenes"][sid] = {"mode": "dialogue", "engine": engine, "chunk": ci, "chosen": summary(c)}
    return {"scenes": scenes, "gaps": gaps, "missing": missing}


def patch_request(ctx: Ctx, ci: int, req: dict, missing: list[str], chosen: dict, qa: dict) -> list[str]:
    """One repair request for the missing scenes plus their neighbouring lines as context.

    Returns the scene ids still missing (empty on success). Only called with --patch."""
    idx = {sid: i for i, sid in enumerate(req["scenes"])}
    want = sorted(set(missing), key=lambda s: idx.get(s, 0))
    pos = [idx[s] for s in want if s in idx]
    if not pos:
        return want
    lo, hi = max(0, min(pos) - 1), min(len(req["scenes"]) - 1, max(pos) + 1)
    window = req["scenes"][lo: hi + 1]
    jobs_by_id = {j["id"]: j for t in req["turns"] for j in t["jobs"]}
    turns = [_turn([jobs_by_id[sid]]) for sid in window if sid in jobs_by_id]
    prep = {"id": f"dlg{ci:02d}p", "strategy": "patch", "turns": turns,
            "scenes": [sid for t in turns for sid in t["scene_ids"]],
            "targets": set(want), "takes": 1, "patch": True}
    log(f"!! patching {len(want)} turn(s) in ONE request: {', '.join(want)} (context {len(turns) - len(want)} line(s))")
    got = dialogue_chunk(ctx, ci, prep, qa)
    if not got:
        return want
    for sid, c in got["scenes"].items():
        if sid in want:
            chosen[sid] = c
    return [s for s in want if s not in got["scenes"]]


# ----------------------------------------------------------------------------- pacing

class PacingError(RuntimeError):
    pass


class ClipGateError(RuntimeError):
    pass


def _turn_gap_sec(profile: dict) -> float:
    lo, hi = (float(x) for x in profile.get("turn_gap_clamp_ms", [120, 250]))
    return min(max(float(profile.get("turn_gap_ms", 180)) / 1000.0, lo / 1000.0), hi / 1000.0)


def _is_ordinary(entry: dict) -> bool:
    """A turn whose pause is not a deliberate beat: no class, or the ordinary comma/beat classes,
    and no explicit pause_after_ms. Only those are replaced by the profile's turn gap."""
    return entry.get("pause_class") in (None, "beat", "comma") and not entry.get("pause_explicit")


def _designed_pair(prev_job: dict) -> bool:
    """True when the script deliberately designs the pause after this turn (dramatic/scene class or an
    explicit pause_after_ms). Those survive; an ordinary beat/comma between two scenes of one take does not."""
    return prev_job.get("pause_class") in ("dramatic", "scene") or bool(prev_job.get("pause_explicit"))


def plan_gaps(script: dict, jobs_by_id: dict, cfg: dict, designed: bool) -> list[dict]:
    """Planned speech-to-speech gaps for --dry-run (no audio), mirroring assemble's rules.

    At a speaker change under a pacing profile the turn gap replaces an ordinary beat/comma;
    two scenes of one speaker from one take keep the take's own gap (0 ms inserted);
    a continued sentence stays continuous; otherwise the line's own class is used."""
    prof = cfg.get("pacing") or {}
    tg = _turn_gap_sec(prof) if prof else None
    out, prev = [], None
    for sc in script["scenes"]:
        if prev is not None:
            pj, cj = jobs_by_id.get(prev["id"]), jobs_by_id.get(sc["id"])
            same_take = bool(pj and cj and pj.get("speaker") == cj.get("speaker") and not _designed_pair(pj))
            if same_take:
                ms, how = 0, "same_take (the take's own gap is kept)"
            elif designed and pj and cj and not ttslib.ends_sentence(scene_text(prev)):
                ms, how = 0, "continuous"
            elif pj and cj and tg is not None and pj["speaker"] != cj["speaker"] and _is_ordinary(pj):
                ms, how = int(round(tg * 1000)), "turn_gap"
            elif pj and (pj.get("pause_class") or pj.get("pause_explicit")):
                ms, how = int(pj["pause_ms"]), (pj.get("pause_class") or "pause_after_ms")
            elif pj:
                gmin = float(cfg["defaults"].get("dialogue_gap_clamp", [0.12, 0.9])[0])
                ms, how = int(round(gmin * 1000)), "natural (min clamp)"
            else:
                ms, how = int(prev.get("pause_after_ms", 0) or 0), "pause_after_ms"
            out.append({"from": prev["id"], "to": sc["id"], "ms": ms, "how": how})
        prev = sc
    return out


def pacing_metrics(script: dict, timeline: list[dict], profile: dict) -> dict:
    """Speed, silence and pause-budget metrics of an assembled timeline against a profile's gate."""
    speech = sum(float(e["dur"]) for e in timeline if e["voiced"])
    total = float(timeline[-1]["end"]) if timeline else 0.0
    words = sum(ttslib.spoken_word_count(scene_text(sc))
                for sc in script["scenes"] if sc.get("speaker", "none") != "none")
    wps = words / speech if speech > 0 else 0.0
    non_speech = 100.0 * (total - speech) / total if total > 0 else 0.0
    silences = [(float(timeline[0]["start"]), "lead-in")] if timeline else []
    for a, b in zip(timeline, timeline[1:]):
        s = max(0.0, float(b["start"]) - float(a["end"]))
        if not a["voiced"]:
            s += float(a["dur"])
        silences.append((s, b["how"]))
    designed_kinds = ("pause_class", "pause_after_ms")
    longest = max([s for s, _ in silences] + [0.0])
    longest_non = max([s for s, k in silences if k not in designed_kinds] + [0.0])
    budget = profile.get("pause_budget") or {}
    min_ms = int(budget.get("min_ms", 400))
    long_designed = sum(1 for s, k in silences if k in designed_kinds and s * 1000 >= min_ms)
    gate = profile.get("gate") or {}
    wmin, wwarn = float(gate.get("words_per_sec_min", 2.0)), float(gate.get("words_per_sec_warn", 2.2))
    wmax = gate.get("words_per_sec_max")
    wrush = gate.get("words_per_sec_rushed")
    nsm, msi = float(gate.get("non_speech_max_pct", 12)), float(gate.get("max_silence_ms", 700))
    max_count = budget.get("max_count")
    fails, warns = [], []
    if wps < wmin:
        fails.append(f"speech rate {wps:.2f} words/s < {wmin:.2f}")
    elif wmin < wps < wwarn:
        warns.append(f"speech rate {wps:.2f} words/s < target {wwarn:.2f}")
    # Two-sided: a rushed take is as wrong as a slow one (a listener hears "sped up", not "lively").
    if wmax is not None and wps > float(wmax):
        fails.append(f"speech rate {wps:.2f} words/s > {float(wmax):.2f} (rushed)")
    elif wrush is not None and wps > float(wrush):
        warns.append(f"speech rate {wps:.2f} words/s > {float(wrush):.2f} (rushed)")
    if non_speech > nsm:
        fails.append(f"non-speech {non_speech:.1f}% > {nsm:.1f}%")
    if longest_non * 1000 > msi:
        fails.append(f"longest non-designed silence {longest_non * 1000:.0f} ms > {msi:.0f} ms")
    if max_count is not None and long_designed > int(max_count):
        fails.append(f"pause budget: {long_designed} designed pause(s) >= {min_ms} ms (max {max_count})")
    return {"profile": profile.get("name"), "words": words, "speech_sec": round(speech, 3),
            "total_sec": round(total, 3), "words_per_sec": round(wps, 3),
            "target_words_per_sec": [wmin, wwarn],
            "words_per_sec_max": float(wmax) if wmax is not None else None,
            "words_per_sec_rushed": float(wrush) if wrush is not None else None,
            "non_speech_pct": round(non_speech, 2), "longest_silence_ms": round(longest * 1000, 1),
            "longest_non_designed_silence_ms": round(longest_non * 1000, 1),
            "designed_pauses_ge_min": long_designed, "pause_min_ms": min_ms,
            "warnings": warns, "failures": fails, "verdict": "fail" if fails else ("warn" if warns else "pass")}


# ----------------------------------------------------------------------------- assembly

def assemble(ctx: Ctx, script: dict, jobs_by_id: dict, chosen: dict, nat_gaps: dict, out_dir: Path, qa: dict) -> dict:
    d = ctx.d
    sr = int(d.get("sample_rate", 48000))
    lead = float(d.get("lead_in_sec", 0.3))
    gmin, gmax = (float(x) for x in d.get("dialogue_gap_clamp", [0.12, 0.9]))
    min_adv = float(d.get("min_scene_advance_sec", 0.2))
    none_sec = float(d.get("none_scene_sec", 1.5))
    designed = ctx.designed
    prof = ctx.pacing
    turn_gap = _turn_gap_sec(prof) if prof else None

    by_id = {sc["id"]: sc for sc in script["scenes"]}
    timeline, prev = [], None
    continuous_pairs = []
    same_take_pairs = []
    for sc in script["scenes"]:
        sid = sc["id"]
        voiced = sid in chosen
        job = jobs_by_id.get(sid)
        if job is not None:
            pause_ms, pc = int(job["pause_ms"]), job.get("pause_class")
            explicit = bool(job.get("pause_explicit"))
            mode = job.get("mode")
        else:
            pause_ms = ttslib.pause_ms_for(sc, ctx.cfg) if designed else int(sc.get("pause_after_ms", 0) or 0)
            pc = sc.get("pause_class") if designed else None
            explicit = "pause_after_ms" in sc
            mode = None
        pause_target_ms = None
        if prev is None:
            start, how, gap, gap_before = lead, "lead-in", None, None
        else:
            pause = max(MIN_PAUSE_MS, int(prev["pause_ms"])) / 1000
            ng = nat_gaps.get(prev["id"])
            # A sentence continued in the next scene is never cut and re-gapped: the take is continuous
            # there, so keep its own speech-to-speech gap and ignore the script's pause_class. The scene
            # boundary stays a caption/visual timing point (the ASR word onset), not an audio edit.
            # The kept gap is capped (continuous_gap_cap_sec, default 20 ms): a speaker handover inside one
            # sentence ("...she said, [475 ms] ...") carries the take's own turn pause, which reads as a
            # hole mid-sentence. Capping only removes inserted silence between the trimmed clips (their kept
            # pads are silence); speech contents never overlap (the 10 ms edge crossfade joins them).
            continues = (designed and prev["voiced"] and voiced
                         and not ttslib.ends_sentence(scene_text(by_id.get(prev["id"]) or {})))
            prev_job, cur_job = jobs_by_id.get(prev["id"]) or {}, jobs_by_id.get(sid) or {}
            speaker_change = (prev["voiced"] and voiced and prev_job.get("speaker") != cur_job.get("speaker"))
            # LINE CONTINUITY. Two scenes of the SAME speaker that are
            # adjacent slices of ONE take are one continuous performance: keep the take's own gap (capped at
            # its natural length) and insert NOTHING. Pause classes therefore apply only at a speaker change
            # or where the script explicitly designs a pause (dramatic/scene/explicit pause_after_ms).
            designed_pair = _designed_pair(prev)
            same_take = bool(prev["voiced"] and voiced and ng and ng[0] == sid
                             and prev_job.get("speaker") == cur_job.get("speaker"))
            # v0.4: a designed pause class (or an explicit pause_after_ms) is placed exactly, never clamped.
            # Under a pacing profile an ordinary beat/comma AT A SPEAKER CHANGE becomes the profile's turn
            # gap (350 ms for the `natural` profile); deliberate dramatic/scene pauses and explicit pauses
            # are kept.
            # Same-speaker consecutive lines keep their own class. Comic keeps the v0.3 rules untouched.
            if same_take and not designed_pair:
                take_gap = max(0.0, float(ng[1]))
                cap = float(d.get("same_take_gap_cap_sec", 0.6))
                gap = min(take_gap, cap)
                how = "same_take"
                same_take_pairs.append((prev["id"], sid, take_gap, gap))
            elif continues:
                take_gap = max(0.0, float(ng[1])) if ng and ng[0] == sid else 0.0
                gap = min(take_gap, float(d.get("continuous_gap_cap_sec", 0.02)))
                how = "continuous"
                continuous_pairs.append((prev["id"], sid, take_gap, gap))
            elif turn_gap is not None and speaker_change and _is_ordinary(prev):
                gap, how = turn_gap, "turn_gap"
                pause_target_ms = int(round(gap * 1000))
            elif designed and (prev.get("pause_class") or prev.get("pause_explicit")):
                gap, how = pause, ("pause_class" if prev.get("pause_class") else "pause_after_ms")
                pause_target_ms = int(prev["pause_ms"])
            elif ng and ng[0] == sid:
                gap, how = min(max(ng[1], gmin), gmax) + min(pause, 0.0), "dialogue"
            else:
                gap, how = pause, "pause_after_ms"
            if not voiced or not prev["voiced"]:
                gap = max(gap, 0.0)
            start = max(prev["end"] + gap, prev["start"] + min_adv)
            gap_before = start - prev["end"]  # post-max: the gap timing.json will really have
        dur = chosen[sid]["speech_sec"] if voiced else float(sc.get("durationSec", none_sec))
        e = {"id": sid, "voiced": voiced, "start": start, "end": start + dur, "dur": dur, "gap_before": gap_before,
             "how": how, "pause_ms": pause_ms, "pause_class": pc, "mode": mode, "pause_explicit": explicit,
             "continuous_from": prev["id"] if prev is not None and how == "continuous" else None,
             "same_take_from": prev["id"] if prev is not None and how == "same_take" else None,
             "pause_target_ms": pause_target_ms,
             "pause_clamped": bool(pause_target_ms is not None and pause_target_ms < MIN_PAUSE_MS),
             "adv_bound": bool(prev is not None and prev["start"] + min_adv > prev["end"] + gap + 1e-9)}
        timeline.append(e)
        prev = e

    # ---- pacing: metrics on the placed timeline; optional pitch-preserving atempo of the mix ----
    pacing_pre = pacing_metrics(script, timeline, prof) if prof else None
    atempo_factor = 1.0
    if prof:
        acfg = prof.get("atempo") or {}
        gate = prof.get("gate") or {}
        wmin, wwarn = float(gate.get("words_per_sec_min", 2.0)), float(gate.get("words_per_sec_warn", 2.2))
        if acfg.get("enabled") and pacing_pre["words_per_sec"] < wmin:
            atempo_factor = min(float(acfg.get("max", 1.12)),
                                wwarn / max(pacing_pre["words_per_sec"], 1e-6))
            atempo_factor = max(1.0, round(atempo_factor, 4))
            log(f"pacing: {pacing_pre['words_per_sec']:.2f} words/s < {wmin:.2f}; "
                f"atempo x{atempo_factor:.3f} enabled (max {float(acfg.get('max', 1.12)):.2f})")

    clips = {}
    for e in timeline:
        if e["voiced"]:
            audio, csr = ttslib.read_mono(chosen[e["id"]]["final"])
            assert csr == sr, f"clip sample rate {csr} != {sr}"
            clips[e["id"]] = {"speaker": jobs_by_id[e["id"]]["speaker"], "audio": audio, "sr": sr}

    # ---- CLIP GATE: a segment may never start or end with speech energy. This is
    # the gate that would have stopped the 2026-12-09 reel, whose cuts chopped word onsets/tails.
    edge_sec, max_ratio = ttslib.clip_gate_cfg(d)
    gate_rows, gate_fail = {}, []
    for e in timeline:
        if not e["voiced"]:
            continue
        g = ttslib.clip_gate(clips[e["id"]]["audio"], sr, max_ratio=max_ratio, edge_sec=edge_sec)
        gate_rows[e["id"]] = {"head": round(g["head"], 4), "tail": round(g["tail"], 4), "ok": g["ok"]}
        e["clip_gate"] = gate_rows[e["id"]]
        if not g["ok"]:
            gate_fail.append(f"{e['id']} ({g['reason']})")
    qa["clip_gate"] = {"edge_ms": round(edge_sec * 1000, 1), "max_ratio": max_ratio,
                       "segments": gate_rows, "failures": gate_fail}
    if gate_fail:
        raise ClipGateError("clip gate: speech inside the first/last "
                            f"{edge_sec * 1000:.0f} ms (RMS/peak > {max_ratio}) of " + ", ".join(gate_fail))
    log(f"clip gate: {len(gate_rows)} segment(s) pass (first/last {edge_sec * 1000:.0f} ms RMS/peak "
        f"<= {max_ratio})")

    levels = ttslib.level_speakers(clips, d)

    # ---- JITTER CHECK: the level (dB) and pitch (semitones) step across every seam. A same-speaker seam
    # above the threshold is what a listener hears as "jittering"; it is reported per seam
    # and flagged, so a bad seam is visible in qa.json instead of only to the ear.
    jthr = float(d.get("jitter_gate_db", 3.0))
    jitter = {"threshold_db": jthr, "seams": [], "flagged": []}
    last = None
    for e in timeline:
        if not e["voiced"]:
            continue
        if last is not None:
            a = clips[last["id"]]["audio"] * 10 ** (clips[last["id"]]["gain_db"] / 20)
            b = clips[e["id"]]["audio"] * 10 ** (clips[e["id"]]["gain_db"] / 20)
            j = ttslib.seam_jump(a, b, sr)
            same = clips[last["id"]]["speaker"] == clips[e["id"]]["speaker"]
            row = {"from": last["id"], "to": e["id"], "same_speaker": same, "how": e["how"],
                   "gap_ms": round(float(e["gap_before"] or 0) * 1000, 1), **j}
            row["flagged"] = bool(same and j["level_jump_db"] is not None and abs(j["level_jump_db"]) > jthr)
            jitter["seams"].append(row)
            if row["flagged"]:
                jitter["flagged"].append(f"{row['from']}->{row['to']} ({j['level_jump_db']:+.1f} dB)")
        last = e
    jumps = [abs(s["level_jump_db"]) for s in jitter["seams"] if s["level_jump_db"] is not None]
    jitter["max_abs_jump_db"] = round(max(jumps), 2) if jumps else None
    qa["jitter"] = jitter
    for row in jitter["seams"]:
        log(f"seam {row['from']}->{row['to']}: level {row['level_jump_db']:+.1f} dB, pitch "
            f"{row['pitch_jump_st'] if row['pitch_jump_st'] is not None else 'n/a'} st, gap {row['gap_ms']:.0f} ms"
            f"{' [same speaker]' if row['same_speaker'] else ''}{'  !! JITTER' if row['flagged'] else ''}")
    if jitter["flagged"]:
        log(f"!! jitter: {len(jitter['flagged'])} same-speaker seam(s) above {jthr:.1f} dB: "
            + ", ".join(jitter["flagged"]))

    placements = []
    for e in timeline:
        if not e["voiced"]:
            continue
        a = clips[e["id"]]["audio"] * 10 ** (clips[e["id"]]["gain_db"] / 20)
        p0 = e["start"] - chosen[e["id"]]["pad_start"]
        if e.get("continuous_from"):
            # The two clips are adjacent slices of one take: overlap their 10 ms edge fades so the seam
            # is a crossfade, not a fade-out followed by a fade-in (a notch/click).
            p0 -= XFADE_SEC
        if p0 < 0:  # only padding can fall before t=0
            a, p0 = a[int(round(-p0 * sr)):], 0.0
        placements.append((p0, a))
    min_len = max([e["end"] for e in timeline if not e["voiced"]] + [0.0])
    track = ttslib.mix(placements, sr, min_len_sec=min_len)
    if ctx.room_tone.get("enabled"):
        # Continuous, deterministic bed under the narration: no scene break is digital zero. Never for comic.
        bed, rt_report = ttslib.room_tone_bed(len(track) / sr, sr, ctx.room_tone)
        track = track + bed[: len(track)]
        qa["room_tone"] = {"enabled": True, **rt_report}
    else:
        qa["room_tone"] = {"enabled": False}
    mix_wav = ctx.work / "dialogue_mix.f32.wav"
    sf.write(str(mix_wav), track, sr, subtype="FLOAT")

    if atempo_factor > 1.0:
        fast = ctx.work / "dialogue_mix.atempo.f32.wav"
        ttslib.atempo_file(mix_wav, fast, atempo_factor, sr)
        mix_wav = fast
        inv = 1.0 / atempo_factor
        for e in timeline:  # the whole mix was sped up, so every time scales by 1/factor
            for k in ("start", "end", "dur"):
                e[k] = round(float(e[k]) * inv, 6)
            if e.get("gap_before") is not None:
                e["gap_before"] = round(float(e["gap_before"]) * inv, 6)
            if e.get("pause_target_ms") is not None:
                e["pause_target_ms"] = int(round(e["pause_target_ms"] * inv))

    starts = [e["start"] for e in timeline]
    assert all(b > a for a, b in zip(starts, starts[1:])), "startSec must increase"
    for e in timeline[1:]:
        if e["pause_target_ms"] is None:
            continue
        # The designed-pause guarantee is on timing.json's SPEECH SPANS: start - previous end. Measure it on
        # the actually placed start (post min_scene_advance_sec), not on the requested gap.
        e["pause_error_ms"] = round(e["gap_before"] * 1000 - e["pause_target_ms"], 1) + 0.0  # no -0.0
        if abs(e["pause_error_ms"]) > 80 and not e["adv_bound"] and not e["pause_clamped"]:
            log(f"!! scene {e['id']}: designed pause {e['pause_target_ms']} ms but the speech gap is "
                f"{e['gap_before'] * 1000:.0f} ms ({e['pause_error_ms']:+.1f} ms)")
    qa["timeline"] = [{k: (round(v, 3) if isinstance(v, float) else v) for k, v in e.items()} for e in timeline]

    if prof:
        pm = pacing_metrics(script, timeline, prof)
        pm["atempo_factor"] = atempo_factor
        qa["pacing"] = pm
        log(f"pacing [{pm['profile']}]: {pm['words_per_sec']:.2f} words/s, non-speech {pm['non_speech_pct']:.1f}%, "
            f"longest non-designed silence {pm['longest_non_designed_silence_ms']:.0f} ms, "
            f"{pm['designed_pauses_ge_min']} designed pause(s) >= {pm['pause_min_ms']} ms -> {pm['verdict']}")
        for w in pm["warnings"]:
            log(f"!! pacing warning: {w}")
        if pm["failures"]:
            raise PacingError("pacing gate [" + str(pm["profile"]) + "]: " + "; ".join(pm["failures"]))

    out_dir.mkdir(parents=True, exist_ok=True)
    norm = ttslib.normalise_track(mix_wav, out_dir / "dialogue.wav", d)
    overall_db = norm["output"]["I"] - norm["input"]["I"]
    tp_lin = 10 ** (float(d.get("true_peak_db", -1.5)) / 20)
    for e in timeline:
        if not e["voiced"]:
            continue
        a = clips[e["id"]]["audio"] * 10 ** ((clips[e["id"]]["gain_db"] + overall_db) / 20)
        pk = float(np.max(np.abs(a))) if a.size else 0.0
        if pk > tp_lin:
            a = a * (tp_lin / pk)
        sf.write(str(out_dir / f"{e['id']}.wav"), a, sr, subtype="PCM_16")

    total = sf.info(str(out_dir / "dialogue.wav")).duration
    if same_take_pairs:
        log("continuity: " + "; ".join(
            f"{a}->{b} same take, natural gap {take * 1000:.0f} ms kept"
            if capped >= take else
            f"{a}->{b} same take, natural gap {take * 1000:.0f} ms capped to {capped * 1000:.0f} ms"
            for a, b, take, capped in same_take_pairs))
    if continuous_pairs:
        log("continuity: " + "; ".join(
            f"{a}->{b} kept continuous ({take * 1000:.0f} ms take gap, designed pause ignored)"
            if capped >= take else
            f"{a}->{b} kept continuous ({take * 1000:.0f} ms take gap capped to {capped * 1000:.0f} ms, designed pause ignored)"
            for a, b, take, capped in continuous_pairs))
    qa["loudness"] = {"targets": {"lufs": float(d.get("loudness_lufs", -16)),
                                  "true_peak_db": float(d.get("true_peak_db", -1.5))},
                      "levelling": levels, "track": norm}
    return {"version": 2, "audio": "dialogue.wav", "totalSec": round(total, 3),
            "scenes": {e["id"]: {"startSec": round(e["start"], 3), "durationSec": round(e["dur"], 3)} for e in timeline}}


# ----------------------------------------------------------------------------- main

def build_jobs(cfg: dict, script: dict) -> tuple[list[dict], list[str]]:
    jobs, problems = [], []
    fmt = (cfg.get("format") or {}).get("name") or (script.get("meta") or {}).get("format") or "comic"
    designed = fmt == "serial-narrated"
    classes = ttslib.pause_class_ms(cfg)
    # A clip's kept tail and the next clip's kept head share one designed gap (and its head shares the
    # previous one), so build_jobs needs the neighbouring voiced scenes' resolved pauses too (keep_edges_ms).
    # Resolved here without logging; the loop below reports an unknown class as before.
    pauses: dict[str, tuple[int, bool]] = {}
    prev_voiced: dict[str, str | None] = {}
    next_voiced: dict[str, str | None] = {}
    if designed:
        prv: str | None = None
        for sc in script["scenes"]:
            prev_voiced[sc["id"]] = prv
            if sc.get("speaker", "none") != "none":
                prv = sc["id"]
        nxt: str | None = None
        for sc in reversed(script["scenes"]):
            next_voiced[sc["id"]] = nxt
            if sc.get("speaker", "none") != "none":
                nxt = sc["id"]
        for sc in script["scenes"]:
            pc0 = sc.get("pause_class")
            pc0 = pc0 if pc0 in classes else None
            pauses[sc["id"]] = (ttslib.pause_ms_for({**sc, "pause_class": pc0}, cfg),
                                bool(pc0) or "pause_after_ms" in sc)
    for sc in script["scenes"]:
        sid, spk = sc["id"], sc.get("speaker", "none")
        if "[" in scene_text(sc, "caption"):
            log(f"!! scene {sid}: caption contains a [tag]; captions must never carry tags")
        pm = int(sc.get("pause_after_ms", 0) or 0)
        if pm < MIN_PAUSE_MS:
            log(f"!! scene {sid}: pause_after_ms {pm} < {MIN_PAUSE_MS}; clamped")
        if spk == "none":
            continue
        text = scene_text(sc).strip()
        if not ttslib.strip_tags(text):
            problems.append(f"scene {sid}: speaker '{spk}' but empty text")
            continue
        unknown = [t for t in ttslib.find_tags(text) if t not in ttslib.KNOWN_TAGS]
        if unknown:
            log(f"!! scene {sid}: tags outside the contract list: {unknown}")
        dl = sc.get("delivery") or {}
        engine, params, post = ttslib.resolve_voice(cfg, spk, dl.get("emotion"), dl.get("pace"))
        prof = cfg.get("pacing") or {}
        # The pacing profile's delivery text is config: it replaces the character's old slow
        # baseline style/pace words for this profile, and is appended after the line's own direction.
        if prof.get("style"):
            params["style"] = prof["style"]
        if prof.get("pace_style"):
            params["pace_style"] = prof["pace_style"]
        # v0.4 direction_en is the preferred spelling and wins over delivery.direction.
        direction = sc.get("direction_en") or dl.get("direction")
        if direction and len(direction) > 120:
            log(f"!! scene {sid}: {'direction_en' if sc.get('direction_en') else 'delivery.direction'} "
                f"longer than 120 chars")
        if prof.get("direction"):
            direction = "; ".join(x for x in (direction, prof["direction"]) if x)
        if direction:
            params["direction"] = direction
        # v0.4 narration fields are honoured only for serial-narrated: comic keeps v0.3 exactly.
        pc = sc.get("pause_class") if designed else None
        if pc is not None and pc not in classes:
            log(f"!! scene {sid}: unknown pause_class {pc!r}; ignored (v0.3 behaviour)")
            pc = None
        pause_ms = ttslib.pause_ms_for({**sc, "pause_class": pc}, cfg) if designed \
            else int(sc.get("pause_after_ms", 0) or 0)
        ecfg = ttslib.engine_cfg(cfg, engine)
        # Kept edge silence: this clip's tail and the next clip's head sit in the SAME designed gap, so all
        # kept edges touching it are sized from the smallest designed pause around it (240 + 240 ms would
        # swallow a 250 ms comma; comma 83 followed by beat 200 would too). Comic keeps the 80 ms default.
        if designed:
            sides = [pauses[sid]]
            for nb in (prev_voiced.get(sid), next_voiced.get(sid)):
                if nb:
                    sides.append(pauses[nb])
            keep_ms = keep_edges_ms(sides)
        else:
            keep_ms = None
        jobs.append({"id": sid, "speaker": spk, "engine": engine, "params": params, "post": post, "text": text,
                     "text_engine": ttslib.text_for_engine(text, ecfg), "text_plain": ttslib.strip_tags(text),
                     "reference": ttslib.voice_reference(cfg, spk), "mode": ttslib.scene_mode(sc, fmt, cfg),
                     "pause_class": pc, "pause_ms": pause_ms, "pause_explicit": "pause_after_ms" in sc,
                     "breath": bool(sc.get("breath_before", False)), "keep_ms": keep_ms})
    return jobs, problems


# ----------------------------------------------------------------------------- format config (v0.4)

def resolve_config(args, script: dict) -> tuple[dict, str]:
    """Load the voices config and apply the script's `meta.format` block.

    With no --voices, a known format loads the preset it names (relative to tools/tts) and applies its
    loudness/room-tone overrides; an absent or unknown format stays comic and keeps the current default.
    The engine itself is still chosen in YAML (AGENTS.md rule 3)."""
    fmt_name = (script.get("meta") or {}).get("format") or "comic"
    cfg = ttslib.load_config(args.voices) if args.voices is not None else ttslib.load_config()
    entry = ttslib.format_entry(cfg, fmt_name)
    cfg = copy.deepcopy(cfg)
    cfg.pop("format", None)
    if not entry:
        return cfg, fmt_name
    if args.voices is None and entry.get("voices"):
        p = Path(entry["voices"])
        cfg = copy.deepcopy(ttslib.load_config(p if p.is_absolute() else ttslib.HERE / p))
        cfg.pop("format", None)
        entry = ttslib.format_entry(cfg, fmt_name) or entry
    cfg["format"] = {"name": fmt_name, **entry}
    d = cfg.setdefault("defaults", {})
    for k in ("loudness_lufs", "true_peak_db"):
        if k in entry:
            d[k] = entry[k]
    # Pacing profile: its pause-class targets replace the script's class targets
    # for this run. An explicit scene.pause_after_ms still wins (ttslib.pause_ms_for).
    prof = ttslib.pacing_profile(cfg, script)
    if prof:
        cfg["pacing"] = prof
        if prof.get("pause_class_ms"):
            d.setdefault("pause_class_ms", {})
            d["pause_class_ms"].update(prof["pause_class_ms"])
    # Model choice: script.meta.tts_model > pacing profile `model` > engine default.
    # Only the resolved, audio-changing model block is replaced, so a run with no selection keeps its keys.
    for eng in list(cfg.get("engines") or {}):
        base = (cfg["engines"][eng] or {}).get("model") or {}
        resolved = ttslib.model_for(cfg, eng, script, prof)
        if resolved != base:
            cfg["engines"][eng]["model"] = resolved
            log(f"model: {eng} -> {resolved.get('model')} "
                f"(selected by {'meta.tts_model' if (script.get('meta') or {}).get('tts_model') else 'pacing profile ' + str(prof.get('name'))})")
    return cfg, fmt_name


def plan_item(cfg: dict, args, item_id: str, jobs: list[dict], dialogue: bool,
              turns: int | None = None, strategy: str | None = None) -> dict:
    """One planned request group for --dry-run (no engine, no key)."""
    engine = jobs[0]["engine"]
    ecfg = ttslib.engine_cfg(cfg, engine)
    model = ecfg.get("model") or {}
    mid = model.get("model") or model.get("name") or model.get("model_id") or "-"
    api = model.get("api") or "-"
    speakers: dict[str, int] = {}
    for j in jobs:
        nm = j["params"].get("speaker_name") or j["speaker"].capitalize()
        speakers[nm] = speakers.get(nm, 0) + 1
    classes: dict[str, int] = {}
    for j in jobs:
        if j.get("pause_class"):
            classes[j["pause_class"]] = classes.get(j["pause_class"], 0) + 1
    return {"id": item_id, "engine": engine, "model": mid, "api": api,
            "requests": takes_for(cfg, args, engine), "turns": turns if turns is not None else (len(jobs) if dialogue else 1),
            "strategy": strategy,
            "scenes": [j["id"] for j in jobs],
            "plain_chars": sum(len(j["text_plain"]) for j in jobs),
            "sent_chars": sum(len(j["text_engine"]) for j in jobs),
            "speakers": speakers, "pause_classes": classes,
            "explicit_pauses": sum(1 for j in jobs if j.get("pause_explicit") and j.get("pause_class"))}


def dry_run(cfg: dict, script: dict, jobs: list[dict], args, fmt_name: str, problems: list[str]) -> int:
    """Print the plan for this script without loading a key, touching the network or writing the reel."""
    for p in problems:
        log("!! " + p)
    d = cfg["defaults"]
    reel = script.get("id") or args.script.parent.name
    fmt = cfg.get("format") or {}
    designed = fmt_name == "serial-narrated"
    jobs_by_id = {j["id"]: j for j in jobs}
    engines = sorted({j["engine"] for j in jobs})
    dialogue = (not args.no_dialogue and len(engines) == 1 and len(jobs) > 1
                and bool(ttslib.engine_cfg(cfg, engines[0]).get("dialogue")))
    items: list[dict] = []
    cap = int(fmt.get("dialogue_max_chars") or (ttslib.engine_cfg(cfg, engines[0]).get("dialogue_max_chars")
                                                if engines else 0) or d.get("dialogue_max_chars", 1200))
    plain_total = sum(len(j["text_plain"]) for j in jobs)
    settings = dialogue_settings(cfg, args)
    if dialogue:
        reqs = plan_dialogue_requests(cfg, designed, fmt, script, jobs, settings)
        for req in reqs:
            flat = [j for t in req["turns"] for j in t["jobs"]]
            if len(req["scenes"]) == 1:
                items.extend(plan_item(cfg, args, f"{j['id']}__single", [j], False) for j in flat)
            else:
                items.append(plan_item(cfg, args, req["id"], flat, True, turns=len(req["turns"]),
                                       strategy=req["strategy"]))
    else:
        items = [plan_item(cfg, args, f"{j['id']}__single", [j], False) for j in jobs]
    if designed and dialogue and len(jobs) > 1 and plain_total > cap and settings["strategy"] == "multi-speaker":
        print(f"!! part is {plain_total} chars > dialogue_max_chars {cap}: still ONE request "
              f"(quota is the budget)")
    if dialogue:
        eff_merge = settings["merge"] and settings["strategy"] != "per-speaker"
        print(f"strategy={settings['strategy']} merge_same_speaker={str(eff_merge).lower()} "
              f"max_turns={settings['max_turns']} patch={'on' if args.patch else 'off'} -> {len(items)} request(s)")
    gap_plan: list[dict] = []
    if cfg.get("pacing"):
        p = cfg["pacing"]
        gaps = plan_gaps(script, jobs_by_id, cfg, designed)
        gap_plan = gaps
        print(f"gap plan ({p.get('name')}): turn gap {round(_turn_gap_sec(p) * 1000)} ms; "
              f"pause classes " + ", ".join(f"{k} {v}" for k, v in (p.get("pause_class_ms") or {}).items())
              + f"; planned gaps {sum(g['ms'] for g in gaps) / 1000:.2f} s")
        for g in gaps:
            print(f"  {g['from']}->{g['to']}: {g['ms']} ms ({g['how']})")

    voices_file = str(Path(args.voices).name) if args.voices else str(fmt.get("voices") or "voices.yaml")
    print(f"reel {reel}: format={fmt_name} voices={voices_file} -> "
          f"{'ONE request for the whole part' if designed and dialogue else 'per-scene/single-line items'}")
    print(f"mode={'dialogue' if dialogue else 'single-line'} scenes={len(jobs)} engines={','.join(engines) or '-'}")
    for it in items:
        print(f"engine={it['engine']} model={it['model']} api={it['api']} -> {it['requests']} request(s)")
        spk = "/".join(f"{k}({v})" for k, v in it["speakers"].items())
        print(f"item {it['id']}: {it['turns']} turns, {it['plain_chars']} plain chars, "
              f"{it['sent_chars']} sent chars, speakers {spk}")
        pc = ", ".join(f"{k} {v}" for k, v in it["pause_classes"].items()) or "none (v0.3 pause_after_ms)"
        print(f"  pause classes: {pc}; explicit pause_after_ms overriding a class: {it['explicit_pauses']}")
    rt = fmt.get("room_tone") or {}
    print(f"room tone: {'ON' if rt.get('enabled') else 'off'}"
          + (f" (target {rt.get('target_lufs')} LUFS, {rt.get('cutoff_hz')} Hz low-pass, seed {rt.get('seed')}, "
             f"fades {rt.get('fade_in_sec')}/{rt.get('fade_out_sec')} s)" if rt.get("enabled") else "")
          + f"; loudness {d.get('loudness_lufs')} LUFS / {d.get('true_peak_db')} dBTP")
    addrs = {}
    for it in items:
        for k, v in it["speakers"].items():
            addrs[k] = addrs.get(k, 0) + v
    requests = sum(it["requests"] for it in items)
    plain = sum(it["plain_chars"] for it in items)
    sent = sum(it["sent_chars"] for it in items)
    guard_chars = sum(it["sent_chars"] * it["requests"] for it in items)
    max_chars = args.max_chars if args.max_chars is not None else d.get("max_chars")
    ok = max_chars is None or guard_chars <= int(max_chars)
    print(f"total: {requests} request(s) over {len(items)} item(s), {plain} plain chars, {sent} sent chars "
          f"(takes included {guard_chars}), speakers {'/'.join(f'{k}({v})' for k, v in addrs.items())}")
    print(f"--max-chars {max_chars}: {guard_chars} sent chars -> {'OK' if ok else 'WOULD EXCEED (exit 3 at run time)'}")

    plan = {"reel": reel, "format": fmt_name, "format_config": fmt, "voices": voices_file,
            "designed": designed, "mode": "dialogue" if dialogue else "single-line", "engines": engines,
            "pacing": cfg.get("pacing") or None, "gap_plan": gap_plan,
            "items": items, "problems": problems, "room_tone": rt if designed else {"enabled": False},
            "loudness": {"lufs": d.get("loudness_lufs"), "true_peak_db": d.get("true_peak_db")},
            "total": {"requests": requests, "items": len(items), "plain_chars": plain, "sent_chars": sent,
                      "takes_included_chars": guard_chars, "speakers": addrs},
            "guard": {"max_chars": max_chars, "verdict": "ok" if ok else "exceeds"}}
    if args.plan_out:
        po = args.plan_out.resolve()
        public = (ttslib.RENDER_ROOT / "public").resolve()
        if po == public or public in po.parents:
            log(f"!! refusing to write a plan into {public}; choose another --plan-out")
            return 2
        po.parent.mkdir(parents=True, exist_ok=True)
        po.write_text(json.dumps(plan, ensure_ascii=False, indent=2) + "\n")
        print(f"plan: {po}")
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("script", type=Path)
    ap.add_argument("--out", type=Path, default=None, help="output dir (required unless --dry-run)")
    ap.add_argument("--voices", type=Path, default=None, help="alternate voices file (e.g. a pack's voices.yaml, or voices.example.yaml); "
                                                              "omit to use tools/tts/voices.yaml")
    ap.add_argument("--takes", type=int, default=None, help="override takes for every engine")
    ap.add_argument("--no-qa", action="store_true", help="skip ASR QA (keeps take 0; dialogue alignment uses segments/energy only)")
    ap.add_argument("--no-dialogue", action="store_true", help="force single-line mode")
    ap.add_argument("--strategy", choices=("multi-speaker", "chunked", "per-speaker"), default=None,
                    help="dialogue grouping: multi-speaker (historical), chunked (max_turns), per-speaker "
                         "(one request per speaker); default from defaults.dialogue.strategy")
    ap.add_argument("--merge-same-speaker", action=argparse.BooleanOptionalAction, default=None,
                    help="merge consecutive same-speaker scenes into one turn, then split the audio back at "
                         "the scene boundaries (default from defaults.dialogue.merge_same_speaker)")
    ap.add_argument("--max-turns", type=int, default=None,
                    help="chunked strategy: scenes per request (default defaults.dialogue.max_turns)")
    ap.add_argument("--patch", action="store_true", default=False,
                    help="if the turn-coverage gate finds missing turns, spend ONE extra request with only "
                         "those turns (plus neighbouring context) and splice them in")
    ap.add_argument("--allow-single-line-fallback", action="store_true", default=False,
                    help="serial-narrated only: if the one dialogue request fails alignment, spend one request "
                         "per scene instead of exiting 1 (logs the request count first)")
    ap.add_argument("--max-chars", type=int, default=None,
                    help="abort before calling a cloud engine if billable chars this run would exceed this "
                         "(default: defaults.max_chars in the voices file)")
    ap.add_argument("--no-cache", action="store_true", help="ignore cached engine outputs (still refreshes the cache)")
    ap.add_argument("--work", type=Path, default=None, help="scratch dir (default renders/voice-work/<reel-id>)")
    ap.add_argument("--cache-dir", type=Path, default=None, help="engine output cache (default renders/voice-work/cache)")
    ap.add_argument("--dry-run", action="store_true",
                    help="print the request/char/pause plan and exit; no key, no engine call, no writes to the reel")
    ap.add_argument("--plan-out", type=Path, default=None, help="--dry-run: also write the plan as JSON here")
    ap.add_argument("--no-words", action="store_true",
                    help="skip the additive timing.json words/wordsVersion pass (local ASR over dialogue.wav)")
    args = ap.parse_args()
    if not args.dry_run and args.out is None:
        ap.error("--out is required unless --dry-run")

    script = json.loads(args.script.read_text())
    cfg, fmt_name = resolve_config(args, script)
    d = cfg["defaults"]
    jobs, problems = build_jobs(cfg, script)
    if args.dry_run:
        return dry_run(cfg, script, jobs, args, fmt_name, problems)

    env = ttslib.load_dotenv()
    if env:
        log(f".env: loaded {len(env)} variable(s): {', '.join(sorted(env))} (values hidden)")
    if problems:
        for p in problems:
            log("!! " + p)
        return 2
    reel = script.get("id") or args.script.parent.name
    work = (args.work or REPO / "renders" / "voice-work" / reel).resolve()
    out_dir = args.out.resolve()
    for sub in ("raw", "takes", "jobs"):
        (work / sub).mkdir(parents=True, exist_ok=True)
    max_chars = args.max_chars if args.max_chars is not None else d.get("max_chars")
    runner = ttslib.EngineRunner(cfg, work, (args.cache_dir or REPO / "renders" / "voice-work" / "cache").resolve(),
                                 max_chars=max_chars, use_cache=not args.no_cache)
    ctx = Ctx(cfg, args, work, runner)
    t_start = time.time()

    jobs_by_id = {j["id"]: j for j in jobs}
    engines = sorted({j["engine"] for j in jobs})
    dialogue = (not args.no_dialogue and len(engines) == 1 and len(jobs) > 1
                and bool(ttslib.engine_cfg(cfg, engines[0]).get("dialogue")))
    settings = dialogue_settings(cfg, args)
    qa: dict = {"reel": reel, "voices": str(args.voices or (ttslib.HERE / (cfg.get("format") or {}).get("voices", "voices.yaml"))),
                "format": fmt_name, "format_config": ctx.fmt, "engines": engines,
                "mode": "dialogue" if dialogue else "single-line", "qa": ctx.qa, "max_chars": max_chars,
                "selection": ctx.weights, "chunks": [], "scenes": {}}
    log(f"reel {reel}: {len(jobs)} voiced scene(s), format {fmt_name}, engine(s) {', '.join(engines)}, "
        f"mode {qa['mode']} -> {out_dir}")

    def finish_failed(code: int, why: str) -> int:
        log(why)
        stale = out_dir / "timing.json"
        # Only after this run really started synthesising: a guard that trips before the first request must
        # not delete a good reel from an earlier run.
        if stale.exists() and runner.calls_started:
            stale.unlink()
            log(f"   removed stale {stale}")
        qa["cost"] = runner.cost_summary()
        (work / "qa.json").write_text(json.dumps(qa, ensure_ascii=False, indent=2, default=str) + "\n")
        for line in runner.cost_lines():
            log("cost: " + line)
        return code

    chosen: dict[str, dict] = {}
    nat_gaps: dict[str, tuple[str, float]] = {}
    if ctx.designed and not dialogue:
        # An explicit path, not a silent fallback: a designed part that cannot send one dialogue item says so,
        # with the number of single-line requests it is about to spend (quota is the budget).
        why = "--no-dialogue" if args.no_dialogue else (
            "mixed engines" if len(engines) > 1 else
            ("one voiced scene" if len(jobs) <= 1 else "engine has no dialogue API"))
        log(f"designed part with {why}: {sum(ctx.takes_for(j['engine']) for j in jobs)} request(s)")
    try:
        single = jobs
        if dialogue:
            ecfg = ttslib.engine_cfg(cfg, engines[0])
            cap = int(ctx.fmt.get("dialogue_max_chars") or ecfg.get("dialogue_max_chars")
                      or d.get("dialogue_max_chars", 1200))
            plain = sum(ttslib.plain_len(j["text"]) for j in jobs)
            if ctx.designed and plain > cap and settings["strategy"] == "multi-speaker":
                log(f"!! part is {plain} chars > dialogue_max_chars {cap}: sending ONE request anyway "
                    f"(quota is the budget)")
            reqs = plan_dialogue_requests(cfg, ctx.designed, ctx.fmt, script, jobs, settings)
            eff_merge = settings["merge"] and settings["strategy"] != "per-speaker"
            log(f"dialogue strategy {settings['strategy']}"
                + (f" + merge_same_speaker" if eff_merge else "")
                + f": {len(reqs)} request(s) planned for {len(jobs)} voiced scene(s)"
                + (f", patch on" if args.patch else ""))
            single = []
            for ci, req in enumerate(reqs):
                if len(req["scenes"]) == 1:
                    # a one-scene request is never worth a dialogue item: it just goes single-line
                    single.extend(jobs_by_id[sid] for sid in req["scenes"] if sid in jobs_by_id)
                    continue
                got = dialogue_chunk(ctx, ci, req, qa)
                if got:
                    chosen.update(got["scenes"])
                    nat_gaps.update(got["gaps"])
                    if got["missing"]:
                        still = patch_request(ctx, ci, req, got["missing"], chosen, qa)
                        if still:
                            return finish_failed(
                                1, f"!! turn-coverage gate: still missing after the patch request: "
                                   f"{', '.join(still)}. Not writing timing.json.")
                    continue
                chunk = [jobs_by_id[sid] for sid in req["scenes"] if sid in jobs_by_id]
                ids = ", ".join(j["id"] for j in chunk)
                lo, hi = request_range(cfg, args, chunk)
                n_req = f"{lo}" if hi == lo else f"{lo}-{hi}"
                if ctx.designed and not args.allow_single_line_fallback:
                    # Quota is the budget: a failed request must not quietly become one
                    # request per scene. Stop here; nothing is written to the reel.
                    return finish_failed(
                        1, f"!! dialogue request {ci}: alignment/QA failed -> refusing to fall back to "
                           f"{n_req} per-scene request(s) for {ids}. Not writing timing.json. Use "
                           f"--allow-single-line-fallback to spend those {n_req} request(s) deliberately.")
                qa["chunks"][-1]["fallback"] = "single-line"
                if ctx.designed:
                    log(f"!! dialogue request {ci}: alignment/QA failed -> --allow-single-line-fallback: "
                        f"fallback would send {n_req} request(s) for {len(chunk)} scene(s) ({ids})")
                else:
                    log(f"!! dialogue request {ci}: alignment/QA failed -> single-line mode for {ids}")
                single.extend(chunk)
        failed = single_line(ctx, single, chosen, qa) if single else []
    except ttslib.BudgetExceeded as e:
        return finish_failed(3, f"!! budget guard: {e}. Not writing timing.json.")
    if failed:
        return finish_failed(1, "FAILED scenes: " + ", ".join(j["id"] for j in failed) + ". Not writing timing.json.")

    try:
        timing = assemble(ctx, script, jobs_by_id, chosen, nat_gaps, out_dir, qa)
    except PacingError as e:
        return finish_failed(1, f"!! {e}. Not writing timing.json.")
    except ClipGateError as e:
        return finish_failed(1, f"!! {e}. Not writing timing.json.")
    if not args.no_words:
        try:
            # Additive per-scene word onsets for caption timing (timing.json v2).
            # Best-effort: local ASR only (no network, no engine, no cache); a missing model leaves timing.json valid.
            timing = word_times.with_words(timing, out_dir / "dialogue.wav", ctx.asr_repo, log=log,
                                           language=ctx.lang["asr_language"])
        except word_times.WordTimesError as e:
            log(f"!! word onsets not written: {e}")
        except Exception as e:  # noqa: BLE001 - the reel must still be written when ASR fails
            log(f"!! word onsets not written: {type(e).__name__}: {e}")
    (out_dir / "timing.json").write_text(json.dumps(timing, ensure_ascii=False, indent=2) + "\n")
    qa["cost"] = runner.cost_summary()
    qa["elapsed_sec"] = round(time.time() - t_start, 1)
    (work / "qa.json").write_text(json.dumps(qa, ensure_ascii=False, indent=2, default=str) + "\n")
    tr = qa["loudness"]["track"]["output"]
    log(f"done in {time.time() - t_start:.0f}s: dialogue.wav ({timing['totalSec']:.2f}s, {tr['I']} LUFS, "
        f"TP {tr['TP']} dBTP, {qa['loudness']['track']['normalization_type']}) + {len(chosen)} scene wav(s) + "
        f"timing.json v2 in {out_dir}; QA log {work / 'qa.json'}")
    for line in runner.cost_lines():
        log("cost: " + line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
