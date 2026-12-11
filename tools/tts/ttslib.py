"""Shared helpers for the voice stage: config, secrets, engine dispatch + cache + budget, audio
post-processing (ffmpeg), dialogue alignment, mixing/loudness, QA metrics.

Engines run in their own uv sub-projects (engines/<name>/) because their pinned dependencies
conflict (parler-tts needs transformers==4.46.1, mlx-lm needs transformers>=5). The main env
only orchestrates, post-processes (ffmpeg) and does ASR QA (mlx-whisper).
Worker protocol: the engine worker docstrings (top of each engines/<name>/worker.py), driven by
`run_engine()` below.

Language: nothing here assumes a language. `defaults.language.code` / `.name` in the voices config
drive the ASR language and the engine prompts; roles are whatever the pack's config lists under
`defaults.roles`, never a hard-coded pair of names.
"""

from __future__ import annotations

import copy
import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import unicodedata
from pathlib import Path

import numpy as np
import soundfile as sf
import yaml

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]

# The renderer this repo ships (templates/remotion-project). A project that renders from its own
# checkout points REEL_IT_RENDER_DIR at it; the tools only ever read/write its `public/` dir.
RENDER_ROOT = Path(os.environ.get("REEL_IT_RENDER_DIR") or (REPO / "templates" / "remotion-project"))


# ----------------------------------------------------------------------------- secrets

_SECRET_VALUES: set[str] = set()
_SECRET_NAME = re.compile(r"(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)", re.I)
_KEYLIKE_KV = re.compile(
    r"(?i)(\b(?:[a-z0-9_-]*api[_-]?key|xi-api-key|api-subscription-key|access[_-]?token|token|secret|password|authorization)"
    r"[\"']?\s*[:=]\s*[\"']?)(?:bearer\s+)?[^\s\"'&,;}]+")
_KEYLIKE_URL = re.compile(r"(?i)([?&](?:key|api_key|apikey|token|access_token)=)[^&\s\"']+")
_KEYLIKE_RAW = [re.compile(r"(?i)\bbearer\s+[a-z0-9._~+/=-]{8,}"),
                re.compile(r"\bAIza[0-9A-Za-z_-]{20,}"),
                re.compile(r"\bsk_[0-9A-Za-z]{16,}"),
                re.compile(r"\bhf_[0-9A-Za-z]{20,}")]


def redact(s: str) -> str:
    """Mask every known secret value and anything that looks like a key/token in a log line."""
    if not s:
        return s
    for v in sorted(_SECRET_VALUES, key=len, reverse=True):
        s = s.replace(v, "***")
    s = _KEYLIKE_KV.sub(lambda m: m.group(1) + "***", s)
    s = _KEYLIKE_URL.sub(lambda m: m.group(1) + "***", s)
    for pat in _KEYLIKE_RAW:
        s = pat.sub("***", s)
    return s


def _register_secret_env() -> None:
    for k, v in os.environ.items():
        if v and len(v) >= 8 and _SECRET_NAME.search(k):
            _SECRET_VALUES.add(v)


_DOTENV: dict[str, str] | None = None


def load_dotenv(path: Path | None = None) -> dict[str, str]:
    """Parse the repo-root .env (KEY=VALUE, optional `export`, quotes, # comments). Values are never
    printed; they are registered for redaction. Real env vars win over .env. Returns the parsed dict."""
    global _DOTENV
    if _DOTENV is not None and path is None:
        return _DOTENV
    default = path is None
    path = path or REPO / ".env"
    vals: dict[str, str] = {}
    if path.exists():
        for line in path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip().removeprefix("export ").strip()
            v = v.strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
                v = v[1:-1]
            elif " #" in v:
                v = v.split(" #", 1)[0].rstrip()
            if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k):
                vals[k] = v
                if v and len(v) >= 6:
                    _SECRET_VALUES.add(v)
    _register_secret_env()
    if default:
        _DOTENV = vals
    return vals


def worker_env() -> dict[str, str]:
    env = {**load_dotenv(), **os.environ}  # real environment overrides .env
    env.update(HF_HUB_DISABLE_TELEMETRY="1", TOKENIZERS_PARALLELISM="false", PYTORCH_ENABLE_MPS_FALLBACK="1",
               TRANSFORMERS_VERBOSITY="error", DO_NOT_TRACK="1")
    return env


# ----------------------------------------------------------------------------- config

def _merge(base: dict, over: dict, path: tuple = ()) -> dict:
    """Deep-merge `over` onto `base`. Exception: each character under `voices:` is replaced as a whole,
    so a preset never inherits another engine's params/emotion tables."""
    out = copy.deepcopy(base)
    for k, v in (over or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict) and path != ("voices",):
            out[k] = _merge(out[k], v, path + (k,))
        else:
            out[k] = copy.deepcopy(v)
    return out


def load_config(path: Path | str | None = None, _seen: tuple = ()) -> dict:
    """Load voices.yaml (or an alternative). `extends: <file>` (relative to this file) inherits another
    config: defaults/engines deep-merge, characters under `voices:` are replaced whole."""
    path = Path(path).resolve() if path else HERE / "voices.yaml"
    if path in _seen:
        raise ValueError(f"circular `extends` at {path}")
    with open(path) as f:
        cfg = yaml.safe_load(f) or {}
    parent = cfg.pop("extends", None)
    if parent:
        p = Path(parent)
        p = p if p.is_absolute() else path.parent / p
        cfg = _merge(load_config(p, _seen + (path,)), cfg)
    return cfg


ENGINE_DEFAULTS = {"dialogue": False, "tags": False, "native_speed": False, "cloud": False,
                   "cost_per_1k_chars": 0.0, "currency": "USD", "takes": None, "post": {}, "timeout_sec": None}


def engine_cfg(cfg: dict, name: str) -> dict:
    if name not in cfg.get("engines", {}):
        raise KeyError(f"engine '{name}' is not registered under `engines:` in the voices config")
    return {**ENGINE_DEFAULTS, **cfg["engines"][name]}


def is_cloud(ecfg: dict) -> bool:
    return bool(ecfg.get("cloud")) or float(ecfg.get("cost_per_1k_chars") or 0) > 0


# ----------------------------------------------------------------------------- language

DEFAULT_LANGUAGE = {"code": "en", "name": "English"}


def language_cfg(cfg: dict) -> dict:
    """`defaults.language` (code, name) merged over the English defaults, plus the ASR language.

    One place decides the language: the ASR transcribe call, the worker prompts and the vendor
    `language_code` all read it. A character or engine may still override `language_code` in its
    own `model:`/`params:` block when a pack mixes languages inside one reel."""
    lang = dict(DEFAULT_LANGUAGE)
    lang.update((cfg.get("defaults") or {}).get("language") or {})
    qa = (cfg.get("defaults") or {}).get("qa") or {}
    lang["asr_language"] = qa.get("asr_language") or lang["code"]
    return lang


def model_with_language(model: dict, cfg: dict) -> dict:
    """The model block a worker runs with: the config's block plus the run's language.

    The language is part of the audio, so it belongs in the model block that enters the cache key.
    A pack that pins `language_code` (or `language_name`) in the model block keeps it."""
    lang = language_cfg(cfg)
    out = dict(model or {})
    out.setdefault("language_code", lang["code"])
    out.setdefault("language_name", lang["name"])
    return out


# ----------------------------------------------------------------------------- reel format (script v0.4)

PAUSE_CLASSES = {"comma": 250, "beat": 600, "dramatic": 1200, "scene": 1800}

# Cut safety. A cut is placed at an energy minimum inside the
# inter-word gap, never mid-word, and leaves at least `tail` after the last word of the earlier turn and
# at least `pre` before the first word of the later one. `defaults.cut_margins_ms` overrides.
CUT_MARGINS_MS = {"pre": 60, "tail": 80}
CLIP_GATE = {"edge_ms": 20, "max_ratio": 0.04}   # RMS of the first/last 20 ms vs the clip's peak


def cut_margins_ms(defaults: dict | None) -> tuple[float, float]:
    m = {**CUT_MARGINS_MS, **((defaults or {}).get("cut_margins_ms") or {})}
    return float(m.get("pre", 60)), float(m.get("tail", 80))


def clip_gate_cfg(defaults: dict | None) -> tuple[float, float]:
    """(edge window seconds, max RMS/peak) for the clip gate."""
    g = {**CLIP_GATE, **((defaults or {}).get("clip_gate") or {})}
    return float(g.get("edge_ms", 20)) / 1000.0, float(g.get("max_ratio", 0.04))


def format_entry(cfg: dict, name: str | None) -> dict:
    """The `formats.<name>` block (v0.4) or {}. Engine/voice choice stays in YAML; this only states
    which preset serves the format plus its loudness, pause and room-tone overrides."""
    return dict((cfg.get("formats") or {}).get(name or "") or {})


def pause_class_ms(cfg: dict) -> dict:
    """Pause-class targets: the contract defaults, overridable under defaults.pause_class_ms."""
    return {**PAUSE_CLASSES, **((cfg.get("defaults") or {}).get("pause_class_ms") or {})}


def pause_ms_for(scene: dict, cfg: dict) -> int:
    """Designed pause after a scene: an explicit pause_after_ms wins, else the pause_class target, else 0."""
    pm = scene.get("pause_after_ms")
    if pm is not None:
        return int(pm)
    pc = scene.get("pause_class")
    classes = pause_class_ms(cfg)
    return int(classes[pc]) if pc in classes else 0


def pacing_profile(cfg: dict, script: dict) -> dict | None:
    """The selected pacing profile, or None.

    Selection: script `meta.pace_profile`, else `meta.pacing` (a name or {"profile": name}), else
    `defaults.pace_profile`. Profiles live under `defaults.pacing.<name>`; an unknown name selects
    nothing (the caller may warn), so an old script without the field keeps the old behaviour."""
    d = cfg.get("defaults") or {}
    meta = script.get("meta") or {}
    sel = meta.get("pace_profile")
    if not sel:
        mp = meta.get("pacing")
        sel = mp.get("profile") if isinstance(mp, dict) else mp
    if not sel:
        sel = d.get("pace_profile")
    profiles = d.get("pacing") or {}
    if not sel or sel not in profiles:
        return None
    return {"name": sel, **(profiles[sel] or {})}


def scene_mode(scene: dict, fmt: str | None, cfg: dict | None = None) -> str | None:
    """Which delivery a scene gets when the script does not say.

    1. An explicit `mode` always wins; a `none` scene has no mode.
    2. A designed (narration) format asks `defaults.roles.<speaker>.default_mode`; a role that is not
       listed is narration there, because a narrated part is mostly narrator lines.
    3. Any other format is dialogue for every role.
    Roles are pack data (`speaker_a`, `speaker_b`, or whatever names the pack writes), never code."""
    m = scene.get("mode")
    if m in ("narration", "dialogue"):
        return m
    spk = scene.get("speaker", "none")
    if spk == "none":
        return None
    if fmt != "serial-narrated":
        return "dialogue"
    role = ((cfg or {}).get("defaults") or {}).get("roles", {}).get(spk) or {}
    dm = role.get("default_mode") if isinstance(role, dict) else None
    return dm if dm in ("narration", "dialogue") else "narration"


def resolve_voice(cfg: dict, speaker: str, emotion: str | None, pace: str | None) -> tuple[str, dict, dict]:
    """Return (engine_name, engine_params, post_params) for a character + delivery.

    voices.<speaker>.params is the base; voices.<speaker>.emotion[<emotion>] and .pace[<pace>] are
    dicts merged on top. String params may reference other params as {name} (used to build
    Parler's free-text description). Keys under `post:` go to post-processing, not the engine.
    Post precedence: defaults < engines.<engine>.post < voices.<speaker>.post < emotion/pace post.
    """
    if speaker not in cfg["voices"]:
        raise KeyError(f"no voice configured for speaker '{speaker}' in voices.yaml")
    v = cfg["voices"][speaker]
    ecfg = engine_cfg(cfg, v["engine"])
    params: dict = copy.deepcopy(v.get("params", {}))
    post: dict = {**copy.deepcopy(ecfg.get("post") or {}), **copy.deepcopy(v.get("post", {}))}
    for table, key in (("emotion", emotion or "warm"), ("pace", pace or "normal")):
        entry = (v.get(table) or {}).get(key)
        if entry is None:
            entry = (v.get(table) or {}).get("default", {})
        entry = copy.deepcopy(entry or {})
        post.update(entry.pop("post", {}) or {})
        params.update(entry)
    for _ in range(3):  # resolve {placeholders} (nested at most 3 deep)
        for k, val in list(params.items()):
            if isinstance(val, str) and "{" in val:
                params[k] = val.format(**params)
    return v["engine"], params, post


def voice_reference(cfg: dict, speaker: str) -> Path | None:
    """Optional per-character reference wav (voices.<speaker>.reference) for ECAPA take scoring."""
    ref = (cfg["voices"].get(speaker) or {}).get("reference")
    if not ref:
        return None
    p = Path(ref)
    for cand in ([p] if p.is_absolute() else [HERE / p, REPO / p]):
        if cand.exists():
            return cand
    return None


# ----------------------------------------------------------------------------- model selection

def model_for(cfg: dict, engine: str, script: dict | None = None, profile: dict | None = None) -> dict:
    """The engine's model block for THIS run (audio-changing, so it enters the cache key).

    Selection order: `script.meta.tts_model` (per reel), else the pacing profile's `model` (per profile),
    else the engine's `model_choice`. A name must exist under `engines.<engine>.models`; its keys merge
    over `engines.<engine>.model`. No name, or a name with no choice entry, returns the base block
    UNCHANGED — an unchanged config must keep its cache keys (a paid/narrated take is never re-billed).
    `engines.<engine>.fallback_model` is deliberately NOT part of this block: it changes which model is
    asked only after a quota error, so it must not move the cache key of a healthy take."""
    e = (cfg.get("engines") or {}).get(engine) or {}
    base = copy.deepcopy(e.get("model") or {})
    name = ((script or {}).get("meta") or {}).get("tts_model") or (profile or {}).get("model") \
        or e.get("model_choice")
    if not name:
        return base
    choice = (e.get("models") or {}).get(name)
    if not isinstance(choice, dict):
        return base
    return {**base, **copy.deepcopy(choice)}


def is_quota_error(err: str | None) -> bool:
    """True for a daily/metered quota rejection (429 / 'quota exhausted' / 'exceeded your current quota')."""
    s = (err or "").lower()
    return any(k in s for k in ("quota", "429", "rate limit", "resource_exhausted", "too many requests"))


# ----------------------------------------------------------------------------- text / tags

TAG_RE = re.compile(r"\[[^\]]*\]")
KNOWN_TAGS = {"[laughs]", "[chuckles]", "[sighs]", "[gasps]", "[whispers]", "[clears throat]", "[hmm]"}


def find_tags(s: str) -> list[str]:
    return TAG_RE.findall(s or "")


def strip_tags(s: str) -> str:
    s = TAG_RE.sub(" ", s or "")
    s = re.sub(r"\s+([,.!?;:…])", r"\1", s)
    return re.sub(r"\s{2,}", " ", s).strip()


def text_for_engine(text: str, ecfg: dict) -> str:
    if ecfg.get("tags") or not TAG_RE.search(text or ""):
        return (text or "").strip()
    return strip_tags(text)


def plain_len(text: str) -> int:
    return len(strip_tags(text))


# A line that ends a thought: . ? ! … ; (and the danda). A comma, colon, dash or nothing means the next
# scene continues the same sentence, so the voice must not be cut and re-gapped there.
_SENTENCE_END = re.compile(r"[.?!…;।]\s*[\"'”’)\]]*\s*$")


def ends_sentence(text: str) -> bool:
    """True when the line closes a sentence, so a designed pause after it is a real break.

    `;` counts as a strong break because the story scripts use it as one (a full thought on each side);
    `,` `:` `-` and no punctuation continue the sentence. Tags are ignored."""
    return bool(_SENTENCE_END.search(strip_tags(text or "").strip()))


# ----------------------------------------------------------------------------- engines

def run_engine(cfg: dict, engine: str, items: list[dict], workdir: Path, log=None, env: dict | None = None,
               job_name: str | None = None, model: dict | None = None) -> dict[str, dict]:
    """Run one engine worker on a batch of items in its isolated env. Returns {item_id: result}.
    `model` overrides `engines.<engine>.model` for this batch (the quota fallback model).
    Worker stderr is streamed through `redact()`; stdout (library noise) is discarded."""
    log = log or sys.stderr
    ecfg = engine_cfg(cfg, engine)
    project = (HERE / ecfg["project"]).resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    for it in items:
        if it.get("out"):
            # Defensive: a worker that forgets to mkdir its own output dir fails the whole batch
            # (Sarvam, 2026-12-08: 9 billed calls lost). Cheap here, still fixed in each worker.
            Path(it["out"]).parent.mkdir(parents=True, exist_ok=True)
    name = job_name or engine
    job = workdir / f"job_{name}.json"
    res = workdir / f"results_{name}.json"
    if res.exists():
        res.unlink()
    with open(job, "w") as f:
        json.dump({"model": model if model is not None else ecfg.get("model", {}), "items": items,
                   "results": str(res)}, f, ensure_ascii=False, indent=1)
    cmd = ["uv", "run", "--quiet", "--project", str(project), "python", str(project / "worker.py"), str(job)]
    proc = subprocess.Popen(cmd, env=env or worker_env(), stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                            text=True, errors="replace", bufsize=1)
    timer = None
    if ecfg.get("timeout_sec"):
        timer = threading.Timer(float(ecfg["timeout_sec"]), proc.kill)
        timer.start()
    try:
        for line in proc.stderr:
            log.write(redact(line))
            log.flush()
        proc.wait()
    finally:
        if timer:
            timer.cancel()
    if not res.exists():
        raise RuntimeError(f"engine '{engine}' crashed (exit {proc.returncode}); see log above")
    with open(res) as f:
        return {r["id"]: r for r in json.load(f)}


class BudgetExceeded(RuntimeError):
    pass


def item_chars(item: dict) -> int:
    """Billable-character estimate for an item: the text actually sent (tags included)."""
    if item.get("turns"):
        return sum(len(t.get("text", "")) for t in item["turns"])
    return len(item.get("text", ""))


NARRATION_ITEM_FIELDS = ("pause_class", "breath", "pause_explicit", "pause_tags", "direction_en",
                         "pace_curve", "room_tone")


def _has_narration_fields(item: dict) -> bool:
    """True when a scene item or turn carries a v0.4 narration field. Comic and v0.3 runs add none
    (`synth.narration_fields` returns {}), so their items keep the pre-2026-12-09 cache key and the paid
    takes already on disk still hit. `mode: "dialogue"` alone is not a narration field: it is the v0.3
    default and asks the engine for exactly the v0.3 audio."""
    if any(item.get(k) for k in NARRATION_ITEM_FIELDS):
        return True
    return item.get("mode") == "narration"


def _legacy_payload(engine: str, model: dict, item: dict) -> dict:
    """The exact pre-2026-12-09 payload, before narration fields entered the key. Do not add or rename a
    key here: any change orphans every comic cache entry and re-bills Sarvam for audio we already own."""
    return {"engine": engine, "model": model, "seed": item.get("seed"), "text": item.get("text"),
            "turns": item.get("turns"), "params": item.get("params"), "dialogue_params": item.get("dialogue_params")}


def _audio_signature(item: dict) -> dict:
    """The part of an item that can change the audio, and nothing else. Narration fields that the worker
    only echoes (`mode`, `pause_ms`, and `pause_class` unless pause tags are sent) stay out, so editing a
    designed pause reuses the cached take instead of spending another quota request. Result metadata
    (`chunk_timeline`, ...) never enters the key."""
    pause_tags = bool(item.get("pause_tags"))
    sig: dict = {"params": item.get("params"), "breath": bool(item.get("breath")),
                 "direction_en": item.get("direction_en")}
    if pause_tags:
        sig["pause_tags"] = True
        sig["pause_class"] = item.get("pause_class")
    if item.get("turns"):
        sig["turns"] = [{"scene_id": t.get("scene_id"), "text": t.get("text"), "params": t.get("params"),
                         "breath": bool(t.get("breath")), "direction_en": t.get("direction_en"),
                         **({"pause_class": t.get("pause_class")} if pause_tags else {})}
                        for t in item["turns"]]
        sig["dialogue_params"] = item.get("dialogue_params")
    else:
        sig["text"] = item.get("text")
    return sig


def cache_key(engine: str, model: dict, item: dict) -> str:
    """Audio-changing identity of an item. Comic/v0.3 items (no v0.4 narration field) reproduce the
    pre-2026-12-09 payload byte for byte, so existing cache entries still hit; only items that carry a
    narration field use the narrower signature."""
    narrated = _has_narration_fields(item) or any(_has_narration_fields(t) for t in (item.get("turns") or []))
    payload = ({"engine": engine, "model": model, "seed": item.get("seed"), **_audio_signature(item)}
               if narrated else _legacy_payload(engine, model, item))
    return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


class EngineRunner:
    """run_engine + output cache (sha256 of engine/model/text-or-turns/params/seed) + cloud char budget + usage.

    Quota is tracked PER MODEL: a result that fails with a quota error (429 / "quota exhausted") is retried
    once against `engines.<engine>.fallback_model`, with its own cache key because a
    different model is different audio. `usage.<engine>.models` holds the per-model item/request counts."""

    def __init__(self, cfg: dict, workdir: Path, cache_dir: Path, max_chars: int | None = None,
                 use_cache: bool = True, log=None):
        self.cfg, self.workdir, self.cache_dir = cfg, workdir, cache_dir
        self.max_chars, self.use_cache = max_chars, use_cache
        self.log = log or sys.stderr
        self.env = worker_env()
        self.usage: dict[str, dict] = {}
        self._calls = 0
        self.calls_started = 0   # incremented only when a worker is really launched (not a budget trip)

    def cloud_chars_spent(self) -> int:
        return sum(u["chars"] for e, u in self.usage.items() if is_cloud(engine_cfg(self.cfg, e)))

    def _u(self, engine: str) -> dict:
        return self.usage.setdefault(engine, {"chars": 0, "chars_estimated": 0, "items": 0, "cached_items": 0,
                                              "cached_chars": 0, "failed_items": 0, "models": {}})

    def _m(self, engine: str, model: dict) -> dict:
        u = self._u(engine)
        key = str(model.get("model") or model.get("name") or model.get("model_id") or "-")
        return u["models"].setdefault(key, {"items": 0, "ok": 0, "failed": 0, "cached": 0, "requests": 0,
                                            "fallback_from": None})

    def _cache_phase(self, engine: str, model: dict, items: list[dict], out: dict) -> list[dict]:
        u, todo = self._u(engine), []
        cdir = self.cache_dir / engine
        for it in items:
            key = cache_key(engine, model, it)
            cw, cj = cdir / f"{key}.wav", cdir / f"{key}.json"
            if self.use_cache and cw.exists() and cj.exists():
                meta = json.loads(cj.read_text())
                Path(it["out"]).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(cw, it["out"])
                out[it["id"]] = {**meta, "id": it["id"], "out": it["out"], "ok": True, "cached": True, "cache_key": key}
                u["cached_items"] += 1
                u["cached_chars"] += int(meta.get("chars") or 0)
                self._m(engine, model)["cached"] += 1
            else:
                todo.append(it)
        return todo

    def _execute(self, engine: str, model: dict, todo: list[dict], out: dict,
                 fallback_from: str | None = None) -> None:
        ecfg = engine_cfg(self.cfg, engine)
        u = self._u(engine)
        cdir = self.cache_dir / engine
        keys = {it["id"]: cache_key(engine, model, it) for it in todo}
        if is_cloud(ecfg) and self.max_chars is not None:
            est = sum(item_chars(it) for it in todo)
            spent = self.cloud_chars_spent()
            if spent + est > self.max_chars:
                raise BudgetExceeded(f"engine '{engine}': {len(todo)} uncached item(s) ~{est} chars + {spent} already "
                                     f"spent > --max-chars {self.max_chars}; not calling the engine")
        for it in todo:
            Path(it["out"]).parent.mkdir(parents=True, exist_ok=True)
        self._calls += 1
        self.calls_started += 1
        env = dict(self.env, TTS_QUOTA_STATE=str(self.workdir / "quota_state.json"))
        res = run_engine(self.cfg, engine, todo, self.workdir / "jobs", log=self.log, env=env,
                         job_name=f"{engine}_{self._calls:02d}", model=model)
        cdir.mkdir(parents=True, exist_ok=True)
        for it in todo:
            key = keys[it["id"]]
            r = dict(res.get(it["id"]) or {"ok": False, "error": "missing result"})
            if r.get("error"):
                r["error"] = redact(str(r["error"]))
            chars = r.get("chars")
            if chars is None and is_cloud(ecfg) and r.get("ok"):
                chars, r["chars_estimated"] = item_chars(it), True
                u["chars_estimated"] += chars
            u["chars"] += int(chars or 0)
            u["items"] += 1
            r["chars"] = chars
            mc = self._m(engine, model)
            mc["items"] += 1
            mc["requests"] += int(r.get("attempts") or 0)
            until = (r.get("quota") or {}).get("exhausted_until")
            if until:
                mc["exhausted_until"] = until
            if fallback_from:
                mc["fallback_from"] = fallback_from
            if r.get("ok"):
                mc["ok"] += 1
                src = Path(r.get("out") or it["out"])
                if src.resolve() != Path(it["out"]).resolve():
                    shutil.copyfile(src, it["out"])
                r["out"] = it["out"]
                shutil.copyfile(it["out"], cdir / f"{key}.wav")
                meta = {k: r.get(k) for k in ("sr", "chars", "segments", "gen_sec", "audio_sec")}
                (cdir / f"{key}.json").write_text(json.dumps(meta, ensure_ascii=False) + "\n")
            else:
                mc["failed"] += 1
                u["failed_items"] += 1
            r["model"] = str(model.get("model") or "-")
            if fallback_from:
                r["fallback_from"] = fallback_from
            out[it["id"]] = {**r, "cached": False, "cache_key": key}

    def run(self, engine: str, items: list[dict]) -> dict[str, dict]:
        ecfg = engine_cfg(self.cfg, engine)
        model = model_with_language(ecfg.get("model", {}), self.cfg)
        out: dict[str, dict] = {}
        todo = self._cache_phase(engine, model, items, out)
        if todo:
            self._execute(engine, model, todo, out)
            fb = ecfg.get("fallback_model")
            if fb and str(fb) != str(model.get("model")):
                failed = [it for it in todo if not (out.get(it["id"]) or {}).get("ok")
                          and is_quota_error((out.get(it["id"]) or {}).get("error"))]
                if failed:
                    self.log.write(redact(
                        f"!! {engine}: quota error on {model.get('model')} -> retrying {len(failed)} item(s) on the "
                        f"fallback model {fb}\n"))
                    self.log.flush()
                    self._execute(engine, {**model, "model": str(fb)}, failed, out, fallback_from=str(model.get("model")))
        return {it["id"]: out[it["id"]] for it in items if it["id"] in out}

    def cost_lines(self) -> list[str]:
        lines = []
        for engine, u in sorted(self.usage.items()):
            e = engine_cfg(self.cfg, engine)
            rate = float(e.get("cost_per_1k_chars") or 0)
            cost = rate * u["chars"] / 1000
            est = " (some chars estimated)" if u["chars_estimated"] else ""
            lines.append(f"{engine}: {u['chars']} billable chars{est} ~ {cost:.4f} {e.get('currency', 'USD')} "
                         f"@ {rate}/1k; {u['items']} item(s) generated, {u['cached_items']} from cache "
                         f"({u['cached_chars']} chars not re-billed)")
            for mid, m in sorted((u.get("models") or {}).items()):
                lines.append(f"  model {mid}: {m['items']} item(s) ({m['ok']} ok, {m['failed']} failed, "
                             f"{m['cached']} cached), {m['requests']} HTTP request(s) attempted"
                             + (f", fallback for {m['fallback_from']}" if m.get("fallback_from") else "")
                             + (f", QUOTA EXHAUSTED until {m['exhausted_until']}" if m.get("exhausted_until") else ""))
        return lines

    def cost_summary(self) -> dict:
        s = {}
        for engine, u in self.usage.items():
            e = engine_cfg(self.cfg, engine)
            rate = float(e.get("cost_per_1k_chars") or 0)
            fb = e.get("fallback_model")
            per_model = e.get("model_quota_per_day") or {}
            default_limit = (e.get("model") or {}).get("quota_per_day")
            quota = {}
            for mid, m in (u.get("models") or {}).items():
                quota[mid] = {"items": m["items"], "ok": m["ok"], "failed": m["failed"], "cached": m["cached"],
                              "requests": m["requests"],
                              "limit_per_day": per_model.get(mid, default_limit),
                              "exhausted_until": m.get("exhausted_until"),
                              "fallback_from": m.get("fallback_from")}
            s[engine] = {k: v for k, v in u.items() if k != "models"}
            s[engine].update({"rate_per_1k": rate, "currency": e.get("currency", "USD"),
                              "cost": round(rate * u["chars"] / 1000, 5),
                              "fallback_model": fb, "models": quota})
        return s


# ----------------------------------------------------------------------------- audio basics

def _ffmpeg(args: list[str]) -> str:
    p = subprocess.run(["ffmpeg", "-hide_banner", "-nostdin", "-y", *args], capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(f"ffmpeg failed: {p.stderr[-800:]}")
    return p.stderr


def read_mono(path: Path | str) -> tuple[np.ndarray, int]:
    audio, sr = sf.read(str(path), dtype="float32", always_2d=False)
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    return audio.astype(np.float32), sr


def decode_audio(path: Path | str, sr: int = 48000) -> np.ndarray:
    """Decode any ffmpeg-readable file (wav, m4a, mp3, ogg) to mono float32 at `sr`. Inputs are always
    local files: a remote URL can go idle mid-render and truncate silently."""
    fd, name = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    tmp = Path(name)
    try:
        _ffmpeg(["-i", str(path), "-ac", "1", "-ar", str(sr), "-c:a", "pcm_s16le", str(tmp)])
        return read_mono(tmp)[0]
    finally:
        tmp.unlink(missing_ok=True)


def atempo_file(in_wav: Path | str, out_wav: Path | str, factor: float, sr: int | None = None) -> float:
    """Pitch-preserving speed-up/slow-down with ffmpeg's atempo. Returns the factor used.

    atempo keeps pitch and formants; 0.5–2.0 is the range one filter instance handles. The mix
    stage calls this only when a pacing profile enables it and the speech is too slow."""
    factor = float(factor)
    if not 0.5 <= factor <= 2.0:
        raise ValueError(f"atempo factor {factor} outside 0.5-2.0")
    out = Path(out_wav)
    out.parent.mkdir(parents=True, exist_ok=True)
    args = ["-i", str(in_wav), "-filter:a", f"atempo={factor:.6f}", "-ac", "1"]
    if sr:
        args += ["-ar", str(int(sr))]
    args += ["-c:a", "pcm_f32le", str(out)]
    _ffmpeg(args)
    return factor


def loop_to_length(a: np.ndarray, sr: int, dur: float, xfade: float = 0.4) -> np.ndarray:
    """Tile `a` to at least `dur` seconds with an equal-power crossfade at every seam (0.4 s, the value
    the sound layer and arm E use). A source longer than `dur` is trimmed, never faded: the caller fades."""
    need = int(math.ceil(dur * sr)) + 1
    if len(a) >= need:
        return a[:need].copy()
    x = max(1, int(xfade * sr))
    out = a.astype(np.float32).copy()
    while len(out) < need:
        if len(out) < x or len(a) < x:
            out = np.concatenate([out, a])
            continue
        ramp = np.linspace(0, 1, x, dtype=np.float32)
        mixed = out[-x:] * np.cos(ramp * np.pi / 2) + a[:x] * np.sin(ramp * np.pi / 2)
        out = np.concatenate([out[:-x], mixed, a[x:]])
    return out[:need]


def count_zero_frames(audio: np.ndarray, sr: int, hop_sec: float = 0.05) -> int:
    """Whole frames that are digital zero — the dead-air check. A part with room tone or ambience must
    measure 0 here; a bare synthetic voice track measures > 0."""
    hop = max(1, int(sr * hop_sec))
    n = len(audio) // hop
    if n == 0:
        return 0
    frames = np.abs(audio[: n * hop].reshape(n, hop))
    return int(np.count_nonzero(frames.max(axis=1) == 0.0))


def _frame_db(audio: np.ndarray, sr: int, hop_sec: float = 0.01) -> tuple[np.ndarray, int]:
    hop = max(1, int(sr * hop_sec))
    n = len(audio) // hop
    if n == 0:
        return np.zeros(0), hop
    frames = audio[: n * hop].reshape(n, hop)
    return 20 * np.log10(np.sqrt((frames ** 2).mean(axis=1)) + 1e-9), hop


def speech_bounds(audio: np.ndarray, sr: int, floor_db: float = -40.0) -> tuple[int, int] | None:
    """(start, end) sample indices of the voiced span (frames within floor_db of the clip's peak frame)."""
    db, hop = _frame_db(audio, sr)
    if db.size == 0:
        return None
    voiced = np.where(db > db.max() + floor_db)[0]
    if voiced.size == 0:
        return None
    return int(voiced[0] * hop), int(min(len(audio), (voiced[-1] + 1) * hop))


def trim_silence(audio: np.ndarray, sr: int, keep_ms: int = 80, floor_db: float = -40.0,
                 keep_head_ms: int | None = None, keep_tail_ms: int | None = None,
                 pad_edges: tuple[bool, bool] = (True, True)) -> np.ndarray:
    """Trim leading/trailing silence relative to the clip's peak, keeping `keep_ms` of padding.

    `keep_head_ms`/`keep_tail_ms` override one side; a NEGATIVE value keeps that side whole (used for the
    tail of a slice that butts against the next scene of the same take, so the take's own gap survives).
    `pad_edges` adds digital silence where a TAKE edge begins/ends on speech, so a legitimate take start has
    its kept margin; a CUT edge is never padded — padding it would hide a chopped word from the clip gate."""
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    b = speech_bounds(audio, sr, floor_db)
    if b is None:
        return audio
    kh = keep_ms if keep_head_ms is None else int(keep_head_ms)
    kt = keep_ms if keep_tail_ms is None else int(keep_tail_ms)
    start = 0 if kh < 0 else max(0, b[0] - int(sr * kh / 1000))
    end = len(audio) if kt < 0 else min(len(audio), b[1] + int(sr * kt / 1000))
    out = np.asarray(audio[start:end].copy(), dtype=np.float32)
    if pad_edges[0] and kh >= 0 and (b[0] - start) < int(sr * kh / 1000):
        need = int(sr * kh / 1000) - (b[0] - start)
        out = np.concatenate([np.zeros(need, np.float32), out])
    if pad_edges[1] and kt >= 0 and (end - b[1]) < int(sr * kt / 1000):
        need = int(sr * kt / 1000) - (end - b[1])
        out = np.concatenate([out, np.zeros(need, np.float32)])
    fade = min(int(sr * 0.01), len(out) // 4)
    if fade > 0:
        out[:fade] *= np.linspace(0, 1, fade)
        out[-fade:] *= np.linspace(1, 0, fade)
    return out


def fade_edges(audio: np.ndarray, sr: int, ms: float = 8.0) -> np.ndarray:
    """Short linear fades at both edges of a clip (default 8 ms, inside the 5-10 ms band).

    Every segment edge is faded, including a seam between two slices of one continuous take: the cut is
    placed at an energy minimum, so a few ms of fade there removes any click without eating a word."""
    out = np.asarray(audio, dtype=np.float32).copy()
    n = min(int(round(sr * float(ms) / 1000.0)), len(out) // 2)
    if n <= 0:
        return out
    out[:n] *= np.linspace(0.0, 1.0, n, dtype=np.float32)
    out[-n:] *= np.linspace(1.0, 0.0, n, dtype=np.float32)
    return out


def edge_energy(audio: np.ndarray, sr: int, edge_sec: float = 0.02) -> dict:
    """RMS of the first and last `edge_sec` of a clip, each as a fraction of the clip's peak.

    This is the CLIP GATE's measurement: a clip whose speech was cut too tight starts (or ends) with
    speech energy inside its first (last) 20 ms. `peak` is over the whole clip, so the ratio does not
    depend on gain; 0.04 is ~-28 dB below the peak, which a clean 80 ms tail never reaches."""
    y = np.asarray(audio, dtype=np.float32)
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    if peak <= 0 or y.size == 0:
        return {"head": 0.0, "tail": 0.0, "peak": peak}
    n = max(1, min(len(y), int(round(sr * edge_sec))))
    head = float(np.sqrt(np.mean(y[:n].astype(np.float64) ** 2))) / peak
    tail = float(np.sqrt(np.mean(y[-n:].astype(np.float64) ** 2))) / peak
    return {"head": head, "tail": tail, "peak": peak}


def clip_gate(audio: np.ndarray, sr: int, max_ratio: float = 0.04, edge_sec: float = 0.02) -> dict:
    """CLIP GATE verdict for one segment: {head, tail, max_ratio, ok, reason}.

    Fails when the first or last `edge_sec` has RMS/peak above `max_ratio` — the signature of a word
    onset or decay chopped off by a cut with too little margin."""
    e = edge_energy(audio, sr, edge_sec)
    head_ok, tail_ok = e["head"] <= max_ratio, e["tail"] <= max_ratio
    reasons = []
    if not head_ok:
        reasons.append(f"head {e['head']:.3f} > {max_ratio:.3f}")
    if not tail_ok:
        reasons.append(f"tail {e['tail']:.3f} > {max_ratio:.3f}")
    return {**e, "edge_ms": round(edge_sec * 1000, 1), "max_ratio": max_ratio,
            "ok": head_ok and tail_ok, "reason": "; ".join(reasons) or None}


def _rms_db(x: np.ndarray) -> float:
    if x.size == 0:
        return float("-inf")
    v = float(np.sqrt(np.mean(np.asarray(x, dtype=np.float64) ** 2)))
    return 20.0 * math.log10(v) if v > 0 else float("-inf")


def f0_autocorr(x: np.ndarray, sr: int, fmin: float = 70.0, fmax: float = 400.0) -> float | None:
    """F0 estimate of a short window by autocorrelation (no model, no network, ~ms)."""
    y = np.asarray(x, dtype=np.float64)
    if y.size < int(sr * 0.02):
        return None
    y = y - y.mean()
    if not np.any(y):
        return None
    ac = np.correlate(y, y, mode="full")[len(y) - 1:]
    lo, hi = int(sr / fmax), min(len(ac) - 1, int(sr / fmin))
    if hi <= lo:
        return None
    k = lo + int(np.argmax(ac[lo:hi + 1]))
    return float(sr / k) if k > 0 and ac[k] > 0 else None


def clip_profile(audio: np.ndarray, sr: int, f0_win: float = 0.06) -> dict:
    """Level and pitch of a clip's voiced part: what a listener hears from that segment.

    Level = RMS over the frames within 25 dB of the loudest frame (so a padded tail or a soft word decay
    does not drag it down). Pitch = median F0 of the voiced 60 ms windows."""
    b = speech_bounds(audio, sr) or (0, len(audio))
    seg = np.asarray(audio[b[0]:b[1]], dtype=np.float32)
    db, hop = _frame_db(seg, sr)
    if db.size == 0:
        return {"level_db": None, "f0_hz": None}
    voiced = db > (float(db.max()) - 25.0)
    frames = seg[: len(db) * hop].reshape(len(db), hop)
    rms = np.sqrt((frames.astype(np.float64) ** 2).mean(axis=1))
    rms_v = rms[voiced]
    level = 20.0 * math.log10(float(rms_v.mean())) if rms_v.size and rms_v.mean() > 0 else None
    n = max(1, int(round(sr * f0_win)))
    f0s = []
    for i in range(0, max(1, len(seg) - n + 1), n):
        part = seg[i: i + n]
        pdb, _ = _frame_db(part, sr)
        if pdb.size and float(pdb.max()) > float(db.max()) - 25.0:
            f = f0_autocorr(part, sr)
            if f:
                f0s.append(f)
    f0 = float(np.median(f0s)) if f0s else None
    return {"level_db": round(level, 2) if level is not None else None,
            "f0_hz": round(f0, 1) if f0 else None}


def speech_edge_stats(audio: np.ndarray, sr: int, win_sec: float = 0.06) -> dict:
    """Level (RMS dB) of the first and last `win_sec` of the SPEECH span (diagnostic, not the jitter gate:
    a word's natural decay into a pause is easily 20 dB and is not a defect)."""
    b = speech_bounds(audio, sr) or (0, len(audio))
    n = max(1, int(round(sr * win_sec)))
    return {"head_db": round(_rms_db(audio[b[0]: min(len(audio), b[0] + n)]), 2),
            "tail_db": round(_rms_db(audio[max(0, b[1] - n): b[1]]), 2)}


def seam_jump(prev_audio: np.ndarray, next_audio: np.ndarray, sr: int) -> dict:
    """Level jump (dB) and pitch jump (semitones) between two placed segments: previous line -> next line.

    This is the jitter check's measurement. Comparing whole voiced segments (not their last/first 60 ms)
    is what tells a level discontinuity from the normal decay of a final word into a pause."""
    a, b = clip_profile(prev_audio, sr), clip_profile(next_audio, sr)
    level = (b["level_db"] - a["level_db"]) if a["level_db"] is not None and b["level_db"] is not None else None
    pitch = None
    if a["f0_hz"] and b["f0_hz"]:
        pitch = 12.0 * math.log2(b["f0_hz"] / a["f0_hz"])
    ea, eb = speech_edge_stats(prev_audio, sr), speech_edge_stats(next_audio, sr)
    return {"level_jump_db": round(level, 2) if level is not None else None,
            "pitch_jump_st": round(pitch, 2) if pitch is not None else None,
            "prev_level_db": a["level_db"], "next_level_db": b["level_db"],
            "prev_f0_hz": a["f0_hz"], "next_f0_hz": b["f0_hz"],
            "prev_tail_db": ea["tail_db"], "next_head_db": eb["head_db"]}


def _filter_chain(defaults: dict, post: dict) -> str:
    filters = ["highpass=f=70"]
    tempo = float(post.get("tempo", 1.0)) * float(post.get("emotion_tempo", 1.0))  # pace x emotion nuance
    if abs(tempo - 1.0) > 1e-3:
        filters.append(f"atempo={tempo:.4f}")
    warmth = float(post.get("warmth_db", defaults.get("warmth_db", 0.0)))
    if warmth:
        filters.append(f"lowshelf=f=220:g={warmth}:w=0.7")        # body / chest warmth
        filters.append(f"equalizer=f=3200:t=q:w=1.2:g={-warmth / 2:.2f}")  # soften harsh presence
    if post.get("deess", defaults.get("deess", True)):
        filters.append("deesser=i=0.35:m=0.5:f=0.5")
    return ",".join(filters)


def process_clip(raw_wav: Path, out_wav: Path, defaults: dict, post: dict, keep_ms: int | tuple | None = None,
                 pad_edges: tuple[bool, bool] = (True, True)) -> dict:
    """Production per-line chain, NO loudness normalisation (that happens once on dialogue.wav):
    trim -> high-pass -> atempo (if any) -> warmth EQ (if any) -> de-ess -> 48 kHz mono float32 -> edge fades.
    `keep_ms` overrides how much edge silence survives the trim: narration keeps a tail sized to the designed
    pause so decays are not hard-cut; a NEGATIVE value means "keep that whole side" and a (head, tail) pair
    keeps the sides independently (a slice whose tail runs into the next scene of the same take is kept to
    the cut, so re-trimming cannot replace the take's own gap with inserted silence).
    Every clip ends with `defaults.edge_fade_ms` (default 8 ms) fades on both edges. The designed-pause
    guarantee is on timing.json's SPEECH SPANS (startSec - previous endSec), not on audible silence.
    Returns {duration, pad_start, pad_end, speech_sec} where pads are the silence around the speech span."""
    audio, sr = read_mono(raw_wav)
    keep = defaults.get("keep_silence_ms", 80) if keep_ms is None else keep_ms
    if isinstance(keep, (tuple, list)):
        head_keep, tail_keep = int(keep[0]), int(keep[1])
    else:
        head_keep = tail_keep = int(keep)
    if not (head_keep < 0 and tail_keep < 0):
        audio = trim_silence(audio, sr, keep_ms=0, keep_head_ms=head_keep, keep_tail_ms=tail_keep,
                             pad_edges=pad_edges)
    fd, tmpname = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    tmp = Path(tmpname)
    sf.write(str(tmp), audio, sr, subtype="FLOAT")
    sr_out = int(defaults.get("sample_rate", 48000))
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    _ffmpeg(["-i", str(tmp), "-af", f"{_filter_chain(defaults, post)},aresample={sr_out}:filter_size=64:cutoff=0.97",
             "-ac", "1", "-ar", str(sr_out), "-c:a", "pcm_f32le", str(out_wav)])
    tmp.unlink(missing_ok=True)
    y, _ = read_mono(out_wav)
    y = fade_edges(y, sr_out, float(defaults.get("edge_fade_ms", 8)))
    sf.write(str(out_wav), y, sr_out, subtype="FLOAT")
    b = speech_bounds(y, sr_out) or (0, len(y))
    return {"duration": len(y) / sr_out, "pad_start": b[0] / sr_out, "pad_end": (len(y) - b[1]) / sr_out,
            "speech_sec": (b[1] - b[0]) / sr_out}


def postprocess(raw_wav: Path, out_wav: Path, defaults: dict, post: dict) -> float:
    """Legacy per-line chain WITH two-pass loudnorm (kept for like-for-like comparisons between engines).
    Trim -> tempo -> warmth EQ -> de-ess -> loudnorm -> 48 kHz mono s16. Returns duration (s)."""
    audio, sr = read_mono(raw_wav)
    audio = trim_silence(audio, sr, keep_ms=int(defaults.get("keep_silence_ms", 80)))
    fd, tmpname = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    tmp = Path(tmpname)
    sf.write(str(tmp), audio, sr)
    chain = _filter_chain({"warmth_db": 2.0, **defaults}, post)
    I = float(defaults.get("loudness_lufs", -16))
    TP = float(defaults.get("true_peak_db", -1.5))
    LRA = float(defaults.get("lra", 11))
    err = _ffmpeg(["-i", str(tmp), "-af", f"{chain},loudnorm=I={I}:TP={TP}:LRA={LRA}:print_format=json", "-f", "null", "-"])
    m = json.loads(err[err.rindex("{"): err.rindex("}") + 1])
    ln = (f"loudnorm=I={I}:TP={TP}:LRA={LRA}:measured_I={m['input_i']}:measured_TP={m['input_tp']}:"
          f"measured_LRA={m['input_lra']}:measured_thresh={m['input_thresh']}:offset={m['target_offset']}:linear=true")
    sr_out = int(defaults.get("sample_rate", 48000))
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    _ffmpeg(["-i", str(tmp), "-af", f"{chain},{ln},aresample={sr_out}:filter_size=64:cutoff=0.97",
             "-ac", "1", "-ar", str(sr_out), "-c:a", "pcm_s16le", str(out_wav)])
    tmp.unlink(missing_ok=True)
    return sf.info(str(out_wav)).duration


# ----------------------------------------------------------------------------- loudness

def ebur128(path: Path | str) -> dict:
    """Integrated loudness (LUFS), loudness range (LU) and true peak (dBTP) via ffmpeg's ebur128."""
    err = _ffmpeg(["-i", str(path), "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"])
    tail = err[err.rfind("Summary:"):]

    def grab(label: str) -> float:
        m = re.search(rf"{label}:\s+(-?[\d.]+|-inf)", tail)
        return float(m.group(1)) if m and m.group(1) != "-inf" else float("-inf")

    return {"I": grab("I"), "LRA": grab("LRA"), "TP": grab("Peak")}


def lufs(audio: np.ndarray, sr: int) -> float:
    fd, name = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    try:
        sf.write(name, audio, sr, subtype="FLOAT")
        return ebur128(name)["I"]
    finally:
        os.unlink(name)


# ----------------------------------------------------------------------------- room tone (v0.4)

def brown_noise(seconds: float, sr: int, seed: int = 7, highpass_hz: float = 30.0,
                cutoff_hz: float = 500.0) -> np.ndarray:
    """Original, self-contained brown-noise bed: seeded white noise shaped as 1/f, then a high-pass
    at `highpass_hz` and a low-pass at `cutoff_hz` (both 2nd-order-shaped). No asset, reproducible
    for a given (seconds, sr, seed); peak-normalised, so callers set the level."""
    n = max(1, int(math.ceil(seconds * sr)))
    rng = np.random.default_rng(int(seed))
    spec = np.fft.rfft(rng.standard_normal(n))
    f = np.fft.rfftfreq(n, 1.0 / sr)
    pos = np.maximum(f, 1e-9)
    amp = np.where(f > 0, 1.0 / np.maximum(f, 1.0), 0.0)          # brown: |X| ~ 1/f
    hp = 1.0 / np.sqrt(1.0 + (highpass_hz / pos) ** 4)           # 30 Hz high-pass
    lp = 1.0 / np.sqrt(1.0 + (f / max(cutoff_hz, 1e-6)) ** 4)    # 500 Hz low-pass
    y = np.fft.irfft(spec * amp * hp * lp, n=n).astype(np.float32)
    y -= float(y.mean())
    peak = float(np.max(np.abs(y))) if y.size else 0.0
    return y / peak if peak > 0 else y


def room_tone_bed(seconds: float, sr: int, cfg: dict) -> tuple[np.ndarray, dict]:
    """Continuous room tone under a narration track, set to `cfg.target_lufs` (measured with ebur128)
    and faded in/out. Deterministic for a given seed. Returns (audio, report)."""
    cfg = cfg or {}
    tone = brown_noise(seconds, sr, int(cfg.get("seed", 7)), float(cfg.get("highpass_hz", 30.0)),
                       float(cfg.get("cutoff_hz", 500.0)))
    target = float(cfg.get("target_lufs", -48.0))
    source = lufs(tone, sr)
    gain = (target - source) if math.isfinite(source) else 0.0
    tone = tone * 10 ** (gain / 20)
    landed = lufs(tone, sr)  # steady-state bed level, before the edge fades
    sr_ = sr
    fi = min(len(tone), int(float(cfg.get("fade_in_sec", 0.5)) * sr_))
    fo = min(len(tone), int(float(cfg.get("fade_out_sec", 0.8)) * sr_))
    if fi:
        tone[:fi] *= np.linspace(0.0, 1.0, fi, dtype=np.float32)
    if fo:
        tone[-fo:] *= np.linspace(1.0, 0.0, fo, dtype=np.float32)
    return tone, {"target_lufs": target, "source_lufs": round(source, 3) if math.isfinite(source) else None,
                  "gain_db": round(gain, 2), "landed_lufs": round(landed, 3) if math.isfinite(landed) else None,
                  "seed": int(cfg.get("seed", 7)),
                  "highpass_hz": float(cfg.get("highpass_hz", 30.0)),
                  "cutoff_hz": float(cfg.get("cutoff_hz", 500.0)),
                  "fade_in_sec": float(cfg.get("fade_in_sec", 0.5)),
                  "fade_out_sec": float(cfg.get("fade_out_sec", 0.8))}


def _line_lufs(clip: dict) -> float:
    """Integrated loudness of a line's SPEECH span, not of its padding.

    A kept tail (up to 600 ms of silence at a same-take seam) must not make the line look quieter and pull a
    levelling correction that then shows up as a level step at the seam."""
    y, sr = clip["audio"], clip["sr"]
    b = speech_bounds(y, sr)
    return lufs(y[b[0]:b[1]] if b else y, sr)


def level_speakers(clips: dict[str, dict], defaults: dict) -> dict:
    """Per-speaker levelling that keeps dynamics. clips: {scene_id: {"speaker", "audio", "sr"}}.
    1) a line whose loudness is more than `line_dev_max_db` from its speaker's median line is pulled back
       to that bound (fixes take-to-take level jumps, keeps natural within/between-line dynamics);
    2) ONE gain per speaker brings the concatenation of that speaker's lines to `speaker_level_lufs`.
    Returns a report and sets clips[*]["gain_db"]."""
    target = float(defaults.get("speaker_level_lufs", -20))
    dev_max = float(defaults.get("line_dev_max_db", 4))
    by_spk: dict[str, list[str]] = {}
    for sid, c in clips.items():
        by_spk.setdefault(c["speaker"], []).append(sid)
    report: dict = {"target_lufs": target, "line_dev_max_db": dev_max, "speakers": {}}
    for spk, sids in by_spk.items():
        line_i = {sid: _line_lufs(clips[sid]) for sid in sids}
        valid = [v for v in line_i.values() if v > -60]
        med = float(np.median(valid)) if valid else None
        corr = {}
        for sid in sids:
            d = line_i[sid] - med if (med is not None and line_i[sid] > -60) else 0.0
            corr[sid] = -(abs(d) - dev_max) * np.sign(d) if abs(d) > dev_max else 0.0
        cat = np.concatenate([clips[s]["audio"] * 10 ** (corr[s] / 20) for s in sids])
        before = lufs(cat, clips[sids[0]]["sr"])
        g = (target - before) if math.isfinite(before) else 0.0
        for s in sids:
            clips[s]["gain_db"] = float(corr[s] + g)
        after = lufs(np.concatenate([clips[s]["audio"] * 10 ** (clips[s]["gain_db"] / 20) for s in sids]),
                     clips[sids[0]]["sr"])
        report["speakers"][spk] = {"lines": len(sids), "median_line_lufs": round(med, 2) if med is not None else None,
                                   "line_corrections_db": {s: round(float(v), 2) for s, v in corr.items() if v},
                                   "lufs_before": round(before, 2), "gain_db": round(g, 2), "lufs_after": round(after, 2),
                                   "line_lufs": {s: round(v, 2) for s, v in line_i.items()}}
    return report


def normalise_track(in_wav: Path, out_wav: Path, defaults: dict) -> dict:
    """ONE two-pass loudnorm over the whole dialogue track (default -16 LUFS / -1.5 dBTP), linear mode.
    A pre-gain to the target plus a look-ahead peak limiter (latency-compensated) keeps loudnorm linear,
    so the speakers' relative levels and the line dynamics survive."""
    I = float(defaults.get("loudness_lufs", -16))
    TP = float(defaults.get("true_peak_db", -1.5))
    sr_out = int(defaults.get("sample_rate", 48000))
    m0 = ebur128(in_wav)
    pre = (I - m0["I"]) if math.isfinite(m0["I"]) else 0.0
    limit = 10 ** ((TP - 0.5) / 20)
    head = f"volume={pre:.3f}dB,alimiter=limit={limit:.4f}:attack=2:release=60:level=false:latency=true"
    err = _ffmpeg(["-i", str(in_wav), "-af", f"{head},loudnorm=I={I}:TP={TP}:LRA=50:print_format=json", "-f", "null", "-"])
    m = json.loads(err[err.rindex("{"): err.rindex("}") + 1])
    lra = min(50.0, max(float(defaults.get("lra", 11)), float(m["input_lra"]) + 1))
    ln = (f"loudnorm=I={I}:TP={TP}:LRA={lra}:measured_I={m['input_i']}:measured_TP={m['input_tp']}:"
          f"measured_LRA={m['input_lra']}:measured_thresh={m['input_thresh']}:offset={m['target_offset']}:"
          f"linear=true:print_format=json")
    out_wav.parent.mkdir(parents=True, exist_ok=True)
    err2 = _ffmpeg(["-i", str(in_wav), "-af", f"{head},{ln},aresample={sr_out}:filter_size=64:cutoff=0.97",
                    "-ac", "1", "-ar", str(sr_out), "-c:a", "pcm_s16le", str(out_wav)])
    m2 = json.loads(err2[err2.rindex("{"): err2.rindex("}") + 1])
    return {"input": m0, "pre_gain_db": round(pre, 2), "normalization_type": m2.get("normalization_type"),
            "output": ebur128(out_wav)}


def mix(placements: list[tuple[float, np.ndarray]], sr: int, min_len_sec: float = 0.0) -> np.ndarray:
    """Sum clips at their start times (seconds). Overlaps are mixed, never truncated."""
    end = max([min_len_sec] + [st + len(a) / sr for st, a in placements])
    track = np.zeros(int(math.ceil(end * sr)) + 1, dtype=np.float32)
    for st, a in placements:
        i = max(0, int(round(st * sr)))
        track[i: i + len(a)] += a[: len(track) - i]
    return track


# ----------------------------------------------------------------------------- dialogue alignment

def valid_cuts(cuts: list[float], dur: float, min_seg: float = 0.25) -> bool:
    edges = [0.0, *cuts, dur]
    return all(b - a >= min_seg for a, b in zip(edges, edges[1:]))


def plausible_cuts(cuts: list[float], dur: float, weights: list[int], lo: float = 0.3, hi: float = 3.0) -> bool:
    """Each segment's share of the audio should be within [lo, hi] x its share of the characters."""
    edges = [0.0, *cuts, dur]
    tot = float(sum(weights)) or 1.0
    for (a, b), w in zip(zip(edges, edges[1:]), weights):
        exp = dur * w / tot
        if exp > 0 and not (lo <= (b - a) / exp <= hi):
            return False
    return True


def _quiet_run(db: np.ndarray, a: int, b: int, thr: float) -> tuple[int, int] | None:
    """(start, end) frames of the longest run with db <= thr inside [a, b)."""
    best, i = None, a
    while i < b:
        if db[i] <= thr:
            j = i
            while j < b and db[j] <= thr:
                j += 1
            if best is None or (j - i) > (best[1] - best[0]):
                best = (i, j)
            i = j
        else:
            i += 1
    return best


def _speech_level_db(audio: np.ndarray, sr: int) -> float:
    db, _ = _frame_db(audio, sr)
    return float(np.percentile(db, 95)) if db.size else 0.0


def safe_cut(audio: np.ndarray, sr: int, t: float, window: float = 0.25,
             pre_ms: float = 60.0, tail_ms: float = 80.0, min_drop_db: float = 25.0) -> dict | None:
    """Place one turn cut near the ASR/word boundary `t`, at an energy minimum, and measure its margins.

    ASR word timings are contiguous (`prev_end == next_start`), so a cut cannot be placed "between two
    timestamps": the real silence lives around the boundary. The cut goes to the middle of the longest run
    at least `min_drop_db` below the take's speech level within ±`window` of `t`. 25 dB is real silence,
    not a breath or a decay: a run only 10 dB down is still audible, and cutting there is exactly the
    "losses/jitter" a listener hears. Never inside a word, because a run that quiet contains
    no word. `tail_margin_ms`/`pre_margin_ms` are measured against the nearest frame above the threshold on
    each side. Returns None when there is no quiet point at all near `t` (the words ran together or the
    take has no real pauses): the caller then tries another method instead of chopping a word."""
    dur = len(audio) / sr if sr else 0.0
    db, hop = _frame_db(audio, sr)
    if db.size == 0:
        return None
    thr = _speech_level_db(audio, sr) - min_drop_db
    a = max(0, int(math.floor((t - window) * sr / hop)))
    b = min(len(db), int(math.ceil((t + window) * sr / hop)) + 1)
    if b <= a:
        return None
    run = _quiet_run(db, a, b, thr)
    if run is None:
        return None
    mid = (run[0] + run[1]) / 2 * hop / sr
    # Keep the margins where the silence allows it: the midpoint is the energy minimum, but slide it inside
    # the quiet run far enough to leave >= tail_ms after the earlier speech and >= pre_ms before the later.
    lo_cut, hi_cut = run[0] * hop / sr + tail_ms / 1000.0, run[1] * hop / sr - pre_ms / 1000.0
    cut = min(max(mid, lo_cut), hi_cut) if hi_cut >= lo_cut else mid
    cut = max(0.0, min(dur, cut))
    # true margins: distance to the nearest frame that is NOT silence, searched over the whole take
    prev_speech = np.where(db[: run[0]] > thr)[0]
    next_speech = np.where(db[run[1]:] > thr)[0]
    tail_ms_real = (cut - (prev_speech[-1] + 1) * hop / sr) * 1000 if prev_speech.size else cut * 1000
    pre_ms_real = (((run[1] + next_speech[0]) * hop / sr) - cut) * 1000 if next_speech.size else (dur - cut) * 1000
    return {"t": cut, "mode": "margins" if (tail_ms_real >= tail_ms and pre_ms_real >= pre_ms) else "short_gap",
            "tail_margin_ms": round(tail_ms_real, 1), "pre_margin_ms": round(pre_ms_real, 1),
            "silence_ms": round((run[1] - run[0]) * hop / sr * 1000, 1)}


def cuts_from_segments(segments: list[dict], scene_ids: list[str], dur: float) -> list[float] | None:
    seg = {s.get("scene_id"): s for s in segments or []}
    if any(sid not in seg or seg[sid].get("start") is None or seg[sid].get("end") is None for sid in scene_ids):
        return None
    cuts = []
    for a, b in zip(scene_ids, scene_ids[1:]):
        e, s = float(seg[a]["end"]), float(seg[b]["start"])
        cuts.append((e + s) / 2 if s >= e else s)
    return cuts


def turn_coverage(words: list[dict], turn_texts: list[str]) -> list[dict] | None:
    """Per-turn character coverage from a fuzzy alignment of the ASR words to the turn texts.

    Returns one row per turn: {"chars", "matched", "ratio"}. Matching is character-level Levenshtein
    (equal AND replace count), so dialect spelling and ASR normalisation do not look
    like a missing turn. A turn that was dropped by the engine has almost none of its characters in
    the hypothesis and a low ratio. None when there are no words or no reference text."""
    from rapidfuzz.distance import Levenshtein

    if not words:
        return None
    refs = [normalise_ta(t) for t in turn_texts]
    ref_s = "".join(refs)
    if not ref_s:
        return None
    hyp_s = "".join(normalise_ta(w.get("word", "")) for w in words)
    matched = [False] * len(ref_s)
    for op in Levenshtein.opcodes(ref_s, hyp_s):
        if op.tag in ("equal", "replace"):
            for k in range(op.src_end - op.src_start):
                matched[op.src_start + k] = True
    rows, pos = [], 0
    for r in refs:
        n = len(r)
        m = sum(matched[pos: pos + n])
        pos += n
        rows.append({"chars": n, "matched": m, "ratio": round(m / n, 4) if n else 1.0})
    return rows


def cuts_from_words_detailed(words: list[dict], turn_texts: list[str], audio: np.ndarray, sr: int,
                             pre_ms: float = 60.0, tail_ms: float = 80.0,
                             window: float = 0.25) -> tuple[list[float], list[dict]] | None:
    """Turn cuts plus their measurements: ([cut...], [{boundary, cut, tail_margin_ms, pre_margin_ms, ...}]).

    Words are matched to the turn texts by character alignment of the normalised strings. Each ASR boundary
    is only a target: `safe_cut` puts the real cut at an energy minimum near it, with the required margins.
    A boundary that maps INSIDE an ASR token (the recogniser merged two words) searches the token's own
    length, so the cut still lands in silence — never through a word."""
    from rapidfuzz.distance import Levenshtein

    if not words or len(turn_texts) < 2:
        return None
    hyp, owner, wstart = [], [], []
    for wi, w in enumerate(words):
        nw = normalise_ta(w.get("word", ""))
        wstart.append(len(hyp))
        hyp.extend(nw)
        owner.extend([wi] * len(nw))
    hyp_s = "".join(hyp)
    refs = [normalise_ta(t) for t in turn_texts]
    ref_s = "".join(refs)
    if not hyp_s or not ref_s:
        return None
    m = np.full(len(ref_s) + 1, -1, dtype=int)
    for op in Levenshtein.opcodes(ref_s, hyp_s):
        if op.tag in ("equal", "replace"):
            n1, n2 = op.src_end - op.src_start, op.dest_end - op.dest_start
            for k in range(n1):
                m[op.src_start + k] = op.dest_start + min(n2 - 1, int(k * n2 / max(1, n1)))
        elif op.tag == "delete":
            m[op.src_start: op.src_end] = op.dest_start
    m[len(ref_s)] = len(hyp_s)
    for i in range(len(m) - 2, -1, -1):  # fill gaps from the right
        if m[i] < 0:
            m[i] = m[i + 1]
    cuts, spans, pos = [], [], 0
    for r in refs[:-1]:
        pos += len(r)
        h = int(min(max(m[pos], 0), len(hyp_s) - 1))
        wi = owner[h]
        win = window
        if h == wstart[wi] and wi > 0:
            # boundary at a word start: aim at the middle of the gap the recogniser reports around it
            t = (float(words[wi - 1]["end"]) + float(words[wi]["start"])) / 2
        else:
            # Inside a token: the recogniser merged the two words. Interpolate, then let the energy search
            # find the real silence near that point — the cut never lands inside speech. The window is the
            # token's own length, because the true pause may sit at either end of a merged token.
            tok = words[wi]
            nlen = max(1, len(normalise_ta(tok.get("word", ""))))
            frac = (h - wstart[wi]) / nlen
            t = float(tok["start"]) + frac * (float(tok["end"]) - float(tok["start"]))
            win = max(win, float(tok["end"]) - float(tok["start"]))
        placed, used, short = None, None, None
        for wtry in (win, win * 1.6, win * 2.4):
            got = safe_cut(audio, sr, t, wtry, pre_ms, tail_ms)
            if got is None:
                continue
            if got["mode"] == "margins":
                placed, used = got, wtry
                break
            if short is None:
                short, used = got, wtry
        if placed is None:
            placed = short
        if placed is None:
            return None  # words run together near this boundary: no safe cut, never chop
        cuts.append(placed["t"])
        spans.append({"boundary": round(t, 4), "cut": round(placed["t"], 4),
                      "tail_margin_ms": placed["tail_margin_ms"], "pre_margin_ms": placed["pre_margin_ms"],
                      "silence_ms": placed["silence_ms"], "mode": placed["mode"],
                      "window_sec": round(used, 3)})
    if any(b <= a for a, b in zip(cuts, cuts[1:])):
        return None
    return cuts, spans


def cuts_from_words(words: list[dict], turn_texts: list[str], audio: np.ndarray, sr: int,
                    pre_ms: float = 60.0, tail_ms: float = 80.0) -> list[float] | None:
    """Match ASR word timestamps to the turn texts, then cut between turns at an energy minimum with
    >= `pre_ms` before the later turn's first word and >= `tail_ms` after the earlier one's last word."""
    got = cuts_from_words_detailed(words, turn_texts, audio, sr, pre_ms, tail_ms)
    return got[0] if got else None


def cuts_from_energy(audio: np.ndarray, sr: int, n_turns: int, floor_db: float = -35.0,
                     min_gap_sec: float = 0.06) -> list[float] | None:
    """Exactly n_turns-1 cut points at the midpoints of the longest internal silences."""
    if n_turns < 2:
        return []
    db, hop = _frame_db(audio, sr)
    if db.size == 0:
        return None
    silent = db < db.max() + floor_db
    runs, i = [], 0
    while i < len(silent):
        if silent[i]:
            j = i
            while j < len(silent) and silent[j]:
                j += 1
            if i > 0 and j < len(silent) and (j - i) * hop / sr >= min_gap_sec:  # internal runs only
                runs.append((j - i, i, j))
            i = j
        else:
            i += 1
    if len(runs) < n_turns - 1:
        return None
    best = sorted(runs, key=lambda r: -r[0])[: n_turns - 1]
    return sorted(((a + b) / 2 * hop / sr) for _, a, b in best)


# ----------------------------------------------------------------------------- QA

_ASR_CACHE: dict = {}
_PUNCT = re.compile(r"[\s​-‍\.,!?;:'\"“”‘’()\[\]{}\-–—…।|<>/\\*_~`]+")


def normalise_ta(s: str) -> str:
    s = unicodedata.normalize("NFC", s or "")
    s = TAG_RE.sub("", s)          # inline non-verbal tags like [laughs]
    s = re.sub(r"<[^>]+>", "", s)  # engine tags like <happy>
    return _PUNCT.sub("", s)


_WORD_SPLIT = re.compile(r"[\s\.,!?;:…।\"'“”‘’()\[\]{}\-–—|/\\*_~`]+")
_WORD_CHAR = re.compile(r"[^\W_]")   # any Unicode letter or digit, in any script


def spoken_word_count(s: str) -> int:
    """Spoken-word count for pacing: tokens holding at least one letter or digit.

    Script-agnostic on purpose: Unicode categories decide, so Latin, Indic, Arabic, CJK and every
    other script count the same way. Punctuation, tags and bare symbols are not words. Used by the
    pacing gate on script text."""
    s = strip_tags(s or "")
    return sum(1 for tok in _WORD_SPLIT.split(s) if _WORD_CHAR.search(tok))


def cer(ref: str, hyp: str) -> float:
    from rapidfuzz.distance import Levenshtein

    r, h = normalise_ta(ref), normalise_ta(hyp)
    if not r:
        return 0.0 if not h else 1.0
    return Levenshtein.distance(r, h) / len(r)


def transcribe(wav: Path, repo: str, language: str) -> str:
    import mlx_whisper

    r = mlx_whisper.transcribe(str(wav), path_or_hf_repo=repo, language=language, task="transcribe",
                               temperature=0.0, condition_on_previous_text=False, verbose=None)
    return r.get("text", "").strip()


def transcribe_words(wav: Path, repo: str, language: str) -> list[dict]:
    """ASR with word timestamps: [{"word", "start", "end"}...]."""
    import mlx_whisper

    r = mlx_whisper.transcribe(str(wav), path_or_hf_repo=repo, language=language, task="transcribe",
                               temperature=0.0, condition_on_previous_text=False, word_timestamps=True,
                               verbose=None)
    return [{"word": w["word"], "start": float(w["start"]), "end": float(w["end"])}
            for seg in r.get("segments", []) for w in seg.get("words", [])]


def pitch_sd(wav: Path) -> float:
    """Pitch variability in semitones (expressiveness proxy)."""
    import librosa

    y, sr = librosa.load(str(wav), sr=16000, mono=True)
    f0, voiced, _ = librosa.pyin(y, fmin=60, fmax=400, sr=sr, frame_length=1024, hop_length=160)
    f0v = f0[voiced & ~np.isnan(f0)]
    if f0v.size <= 5:
        return float("nan")
    return float(np.std(12 * np.log2(f0v / np.median(f0v))))


def prosody_metrics(wav: Path, text: str) -> dict:
    """Rough 'monotony' proxies: pitch variability (semitones), pause ratio, speaking rate."""
    import librosa

    y, sr = librosa.load(str(wav), sr=16000, mono=True)
    f0, voiced, _ = librosa.pyin(y, fmin=60, fmax=400, sr=sr, frame_length=1024, hop_length=160)
    f0v = f0[voiced & ~np.isnan(f0)]
    if f0v.size > 5:
        st = 12 * np.log2(f0v / np.median(f0v))
        pitch_std = float(np.std(st))
        pitch_range = float(np.percentile(st, 95) - np.percentile(st, 5))
        f0_median = float(np.median(f0v))
    else:
        pitch_std = pitch_range = f0_median = float("nan")
    rms = librosa.feature.rms(y=y, frame_length=400, hop_length=160)[0]
    db = 20 * np.log10(rms + 1e-9)
    pause_ratio = float((db < db.max() - 35).mean())
    dur = len(y) / sr
    return {"duration_sec": round(dur, 2), "f0_median_hz": round(f0_median, 1),
            "pitch_std_st": round(pitch_std, 2), "pitch_range_st": round(pitch_range, 2),
            "pause_ratio": round(pause_ratio, 3), "chars_per_sec": round(len(normalise_ta(text)) / dur, 1)}


def ecapa_similarity(ref: Path, wavs: list[Path], log=None) -> dict[str, float]:
    """Cosine similarity of each wav's ECAPA embedding to the reference (runs speaker_check.py in its own env)."""
    if not wavs:
        return {}
    fd, name = tempfile.mkstemp(suffix=".json")
    os.close(fd)
    cmd = ["uv", "run", "--quiet", "--script", str(HERE / "speaker_check.py"), "--ref", str(ref), "--json", name,
           "--files", *map(str, wavs)]
    p = subprocess.run(cmd, env=worker_env(), capture_output=True, text=True)
    try:
        if p.returncode != 0:
            (log or sys.stderr).write(redact(p.stderr[-600:]) + "\n")
            return {}
        return json.loads(Path(name).read_text())
    finally:
        os.unlink(name)


def take_score(c: dict, weights: dict) -> float:
    """Higher is better. Rejection (CER > max_cer) happens before scoring."""
    s = -float(weights.get("cer", 1.0)) * float(c.get("cer") or 0.0)
    p = c.get("pitch_sd")
    if p is not None and math.isfinite(p):
        s += float(weights.get("pitch_sd", 0.03)) * p
    if c.get("similarity") is not None:
        s += float(weights.get("similarity", 0.2)) * float(c["similarity"])
    return s


def have(cmd: str) -> bool:
    return shutil.which(cmd) is not None
