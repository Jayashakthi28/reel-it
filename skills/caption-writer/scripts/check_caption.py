#!/usr/bin/env python3
"""Deterministic checker for a published post caption (reel-it caption-writer).

Mechanical checks only — editorial quality (hook honesty, ask discipline,
plain-word feel) is scored by the different-model reviewer in
references/review-rubric.md. This script never passes or fails taste.

Two platform profiles share the same pack:

  * Instagram (`--platform instagram`, the default): <=2,200 chars, the first
    line <=125 chars, 3-8 hashtags (pack cap wins).
  * YouTube Shorts description (`--platform youtube`): <=5,000 chars, the
    first line <=100 chars, 3-5 hashtags including #Shorts. The YouTube
    TITLE is not checked here; the publisher keeps it from script meta.

Checks:
  * total length <= the platform maximum (pack value or platform default)
  * first non-empty line (the hook) <= the platform hook limit
  * hashtag count within [min, max] (pack values; platform hard cap 30),
    every tag matches #<word chars>, no duplicates, none on the pack ban list;
    YouTube must include #Shorts
  * @-mention count <= 20 (platform maximum from the API reference)
  * banned words: pack caption.yaml banned_words plus language.yaml
    plain_words.never_use words, matched case-insensitively as whole
    words/phrases
  * pack-required lines present verbatim (required_lines + sign_off). An AI
    disclosure is required only when the pack configures one: either the
    string `ai_disclosure: "<line>"` or `disclosure_line` with
    `ai_disclosure: true`. `ai_disclosure: false` (or no key) means the pack
    does not require the line.
  * emoji count <= pack emoji.max_per_caption when set (approximate:
    counts codepoints in common emoji blocks, so ZWJ sequences count
    per component)

Usage:
  python3 check_caption.py <caption.txt> [--platform instagram|youtube]
      [--pack <caption.yaml>] [--language <language.yaml>]
      [--max-chars N] [--hook-max N] [--min-hashtags N] [--max-hashtags N]
      [--json]

Exit codes: 0 = pass, 1 = check failures, 2 = usage / IO error.
PyYAML is used when importable; without it a small extractor handles the
documented pack schema (flat keys, the hashtags/youtube/emoji blocks, scalar
lists, and language.yaml never_use `word:` entries).
"""
import argparse
import json
import re
import sys

PLATFORM_MAX_CHARS = {"instagram": 2200, "youtube": 5000}
PLATFORM_HOOK_MAX = {"instagram": 125, "youtube": 100}
PLATFORM_MIN_HASHTAGS = {"instagram": 3, "youtube": 3}
PLATFORM_MAX_HASHTAGS = {"instagram": 8, "youtube": 5}
PLATFORM_MAX_HASHTAGS_HARD = 30
PLATFORM_MAX_MENTIONS = 20
YOUTUBE_REQUIRED_TAG = "#shorts"

# Backward-compatible aliases for callers that imported the old constants.
DEFAULT_HOOK_MAX = PLATFORM_HOOK_MAX["instagram"]
DEFAULT_MIN_HASHTAGS = PLATFORM_MIN_HASHTAGS["instagram"]
DEFAULT_MAX_HASHTAGS = PLATFORM_MAX_HASHTAGS["instagram"]


# --------------------------------------------------------------------------
# YAML loading: PyYAML when available, targeted fallback extractor otherwise
# --------------------------------------------------------------------------
def _unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    return value


def _block(text, key):
    m = re.search(rf"(?m)^{re.escape(key)}:\s*$([\s\S]*?)(?=^\S|\Z)", text)
    return m.group(1) if m else ""


def _fallback_pack(text):
    """Extract the documented caption.yaml schema without a YAML library."""
    cfg = {"hashtags": {}, "emoji": {}, "youtube": {}}
    lines = text.splitlines()

    def scalar(key, source=None):
        m = re.search(rf"(?m)^\s*{re.escape(key)}:\s*(.+?)\s*$", source if source is not None else text)
        return _unquote(m.group(1)) if m else None

    def int_at(key, source=None):
        v = scalar(key, source)
        try:
            return int(v) if v is not None else None
        except ValueError:
            return None

    cfg["max_chars"] = int_at("max_chars")
    cfg["hook_max_chars"] = int_at("hook_max_chars")
    cfg["sign_off"] = scalar("sign_off")
    cfg["ai_disclosure"] = scalar("ai_disclosure")
    cfg["disclosure_line"] = scalar("disclosure_line")

    # hashtags block: min/max scalars and banned/always_include/pool lists
    block = _block(text, "hashtags")
    for key in ("min", "max"):
        mm = re.search(rf"(?m)^\s+{key}:\s*(\d+)\s*$", block)
        if mm:
            cfg["hashtags"][key] = int(mm.group(1))
    for key in ("banned", "always_include", "pool"):
        cfg["hashtags"][key] = []
    current = None
    for ln in block.splitlines():
        km = re.match(r"^\s+(\w+):\s*$", ln)
        if km:
            current = km.group(1)
            continue
        im = re.match(r"^\s+-\s+(.+?)\s*$", ln)
        if im and current in ("banned", "always_include", "pool"):
            cfg["hashtags"][current].append(_unquote(im.group(1)))

    # youtube block: platform overrides for a Shorts description
    yt = cfg["youtube"]
    yt_block = _block(text, "youtube")
    yt["max_chars"] = int_at("max_chars", yt_block)
    yt["hook_max_chars"] = int_at("hook_max_chars", yt_block)
    req = scalar("require_shorts", yt_block)
    if req is not None:
        yt["require_shorts"] = req.lower() not in ("false", "no", "off")
    yt["hashtags"] = {}
    yt_tags = _block(yt_block, "hashtags")
    for key in ("min", "max"):
        mm = re.search(rf"(?m)^\s+{key}:\s*(\d+)\s*$", yt_tags)
        if mm:
            yt["hashtags"][key] = int(mm.group(1))

    block = _block(text, "emoji")
    mm = re.search(r"(?m)^\s+max_per_caption:\s*(\d+)\s*$", block)
    if mm:
        cfg["emoji"]["max_per_caption"] = int(mm.group(1))

    def top_list(key):
        items = []
        in_block = False
        for ln in lines:
            if not in_block:
                if re.match(rf"^{re.escape(key)}:\s*$", ln):
                    in_block = True
                continue
            stripped = ln.strip()
            if not stripped or stripped.startswith("#"):
                continue
            im = re.match(r"^\s+-\s+(.+?)\s*$", ln)
            if im:
                items.append(_unquote(im.group(1)))
                continue
            break
        return items

    cfg["required_lines"] = top_list("required_lines")
    cfg["banned_words"] = top_list("banned_words")
    cfg["sign_off"] = cfg.get("sign_off") or None
    if cfg.get("sign_off") in ("", "null", "~"):
        cfg["sign_off"] = None
    return cfg


def _fallback_never_use(text):
    # Only the plain_words.never_use block: a naive whole-file scan would also
    # pick up gloss_once words, which are allowed with their gloss.
    block = re.search(
        r"(?m)^\s*never_use:\s*$([\s\S]*?)(?=^\s{0,3}\w[\w_]*:\s*$|\Z)", text)
    body = block.group(1) if block else ""
    words = re.findall(r"(?m)^\s*-\s+word:\s*\"([^\"]+)\"\s*$", body)
    words += re.findall(r"(?m)^\s*-\s+word:\s*'([^']+)'\s*$", body)
    words += [w for w in re.findall(r"(?m)^\s*-\s+word:\s*([^\s\"'][^\n]*?)\s*$", body)]
    seen, out = set(), []
    for w in words:
        if w not in seen:
            seen.add(w)
            out.append(w)
    return out


def load_pack_yaml(path):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    try:
        import yaml  # type: ignore
    except ImportError:
        return _fallback_pack(text)
    data = yaml.safe_load(text) or {}
    youtube = data.get("youtube") or {}
    return {
        "max_chars": data.get("max_chars"),
        "hook_max_chars": data.get("hook_max_chars"),
        "hashtags": data.get("hashtags") or {},
        "youtube": youtube if isinstance(youtube, dict) else {},
        "emoji": data.get("emoji") or {},
        "sign_off": data.get("sign_off") or None,
        "ai_disclosure": data.get("ai_disclosure"),
        "disclosure_line": data.get("disclosure_line"),
        "required_lines": data.get("required_lines") or [],
        "banned_words": data.get("banned_words") or [],
    }


def load_never_use_words(path):
    with open(path, encoding="utf-8") as f:
        text = f.read()
    try:
        import yaml  # type: ignore
    except ImportError:
        return _fallback_never_use(text)
    data = yaml.safe_load(text) or {}
    entries = ((data.get("plain_words") or {}).get("never_use")) or []
    words = []
    for e in entries:
        if isinstance(e, dict) and e.get("word"):
            words.append(str(e["word"]))
        elif isinstance(e, str):
            words.append(e)
    return words


def disclosure_line(cfg):
    """The pack's configured AI-disclosure line, or None when not required."""
    ai = cfg.get("ai_disclosure")
    if isinstance(ai, bool):
        if ai and cfg.get("disclosure_line"):
            return str(cfg["disclosure_line"]).strip() or None
        return None
    if isinstance(ai, dict):
        if ai.get("enabled") is False:
            return None
        line = ai.get("line") or ai.get("text")
        return str(line).strip() or None if line else None
    if isinstance(ai, str):
        value = ai.strip()
        if value.lower() in ("", "false", "no", "off", "null", "~", "none"):
            return None
        if value.lower() in ("true", "yes", "on"):
            line = cfg.get("disclosure_line")
            return str(line).strip() or None if line else None
        return value
    return None


# --------------------------------------------------------------------------
# Checks
# --------------------------------------------------------------------------
def count_emoji(text):
    n = 0
    for ch in text:
        o = ord(ch)
        if 0x1F000 <= o <= 0x1FAFF or 0x2600 <= o <= 0x27BF or 0x2300 <= o <= 0x23FF:
            n += 1
    return n


def _tag_policy(cfg, platform):
    """Merge the pack's hashtag policy with the platform profile."""
    top = cfg.get("hashtags") or {}
    yt = cfg.get("youtube") or {}
    policy = {
        "banned": top.get("banned") or [],
        "always_include": top.get("always_include") or [],
        "pool": top.get("pool") or [],
    }
    if platform == "youtube":
        yt_tags = yt.get("hashtags") or {}
        policy["min"] = yt_tags.get("min", PLATFORM_MIN_HASHTAGS["youtube"])
        policy["max"] = yt_tags.get("max", PLATFORM_MAX_HASHTAGS["youtube"])
    else:
        policy["min"] = top.get("min", PLATFORM_MIN_HASHTAGS["instagram"])
        policy["max"] = top.get("max", PLATFORM_MAX_HASHTAGS["instagram"])
    return policy


def check_caption(text, cfg, banned_words, args, platform="instagram"):
    errors = []
    metrics = {"platform": platform}
    body = text.strip()
    if not body:
        return ["caption is empty"], metrics

    yt = cfg.get("youtube") or {}
    defaults = {
        "max_chars": PLATFORM_MAX_CHARS[platform],
        "hook_max": PLATFORM_HOOK_MAX[platform],
    }
    if platform == "youtube":
        defaults["max_chars"] = yt.get("max_chars") or defaults["max_chars"]
        defaults["hook_max"] = yt.get("hook_max_chars") or defaults["hook_max"]
    else:
        defaults["max_chars"] = cfg.get("max_chars") or defaults["max_chars"]
        defaults["hook_max"] = cfg.get("hook_max_chars") or defaults["hook_max"]

    max_chars = args.max_chars or defaults["max_chars"]
    hook_max = args.hook_max or defaults["hook_max"]
    tags_cfg = _tag_policy(cfg, platform)
    min_tags = args.min_hashtags if args.min_hashtags is not None else tags_cfg["min"]
    max_tags = args.max_hashtags if args.max_hashtags is not None else tags_cfg["max"]

    metrics["chars"] = len(body)
    if len(body) > max_chars:
        errors.append(f"caption is {len(body)} chars, over the {max_chars}-char maximum")

    first_line = next((ln.strip() for ln in body.splitlines() if ln.strip()), "")
    metrics["hook_chars"] = len(first_line)
    if len(first_line) > hook_max:
        errors.append(
            f"first line is {len(first_line)} chars, over the {hook_max}-char hook limit "
            "(it must land before the platform's '…more' fold)")

    raw_tags = re.findall(r"#\S+", body)
    tags = []
    for tok in raw_tags:
        if re.fullmatch(r"#\w+", tok, flags=re.UNICODE):
            tags.append(tok)
        else:
            errors.append(f"malformed hashtag {tok!r} (letters, digits, underscore only; no spaces or punctuation)")
    metrics["hashtags"] = tags
    metrics["hashtag_count"] = len(tags)

    lowered = [t.casefold() for t in tags]
    dupes = sorted({t for t in lowered if lowered.count(t) > 1})
    if dupes:
        errors.append(f"duplicate hashtag(s): {', '.join(dupes)}")

    banned_tags = {str(t).casefold() for t in tags_cfg["banned"]}
    hit_banned = [t for t in tags if t.casefold() in banned_tags]
    if hit_banned:
        errors.append(f"banned hashtag(s) from pack policy: {', '.join(hit_banned)}")

    if len(tags) < min_tags:
        errors.append(f"{len(tags)} hashtag(s), below the pack minimum of {min_tags}")
    if len(tags) > max_tags:
        errors.append(f"{len(tags)} hashtags, over the pack maximum of {max_tags}")
    if len(tags) > PLATFORM_MAX_HASHTAGS_HARD:
        errors.append(f"{len(tags)} hashtags, over the platform maximum of {PLATFORM_MAX_HASHTAGS_HARD}")

    require_shorts = yt.get("require_shorts", True) if platform == "youtube" else False
    if require_shorts and YOUTUBE_REQUIRED_TAG not in lowered:
        errors.append("YouTube description must carry #Shorts (3-5 hashtags including #Shorts)")

    mentions = re.findall(r"@[\w.]+", body)
    metrics["mention_count"] = len(mentions)
    if len(mentions) > PLATFORM_MAX_MENTIONS:
        errors.append(f"{len(mentions)} @-mentions, over the platform maximum of {PLATFORM_MAX_MENTIONS}")

    banned_hits = []
    for word in banned_words:
        if not word:
            continue
        pattern = r"(?<!\w)" + re.escape(str(word)) + r"(?!\w)"
        if re.search(pattern, body, flags=re.IGNORECASE):
            banned_hits.append(str(word))
    metrics["banned_word_hits"] = banned_hits
    if banned_hits:
        errors.append(f"banned word(s) present: {', '.join(repr(w) for w in banned_hits)}")

    required = [str(x) for x in (cfg.get("required_lines") or [])]
    disclosure = disclosure_line(cfg)
    if disclosure:
        required.append(disclosure)
    if cfg.get("sign_off"):
        required.append(str(cfg["sign_off"]))
    missing = [r for r in required if r not in body]
    metrics["missing_required_lines"] = missing
    for r in missing:
        errors.append(f"missing pack-required line: {r!r}")

    emoji_n = count_emoji(body)
    metrics["emoji_count"] = emoji_n
    emoji_cfg = cfg.get("emoji") or {}
    emoji_max = emoji_cfg.get("max_per_caption")
    if emoji_max is not None and emoji_n > int(emoji_max):
        errors.append(f"{emoji_n} emoji, over the pack maximum of {emoji_max}")

    metrics["limits"] = {
        "platform": platform,
        "max_chars": max_chars,
        "hook_max_chars": hook_max,
        "hashtag_min": min_tags,
        "hashtag_max": max_tags,
        "platform_hashtag_max": PLATFORM_MAX_HASHTAGS_HARD,
        "require_shorts": require_shorts,
    }
    return errors, metrics


def main(argv=None):
    ap = argparse.ArgumentParser(description="Deterministic published-caption checker (Instagram or YouTube).")
    ap.add_argument("caption", help="Path to the caption text file.")
    ap.add_argument("--platform", choices=["instagram", "youtube"], default="instagram",
                    help="Platform profile and limits (default: instagram).")
    ap.add_argument("--pack", help="Pack caption.yaml (limits, banned tags/words, required lines).")
    ap.add_argument("--language", help="Pack language.yaml (plain_words.never_use is enforced).")
    ap.add_argument("--max-chars", type=int, default=None, help="Override the total character maximum.")
    ap.add_argument("--hook-max", type=int, default=None, help="Override the first-line character maximum.")
    ap.add_argument("--min-hashtags", type=int, default=None, help="Override the hashtag minimum.")
    ap.add_argument("--max-hashtags", type=int, default=None, help="Override the hashtag maximum.")
    ap.add_argument("--json", action="store_true", help="Print a JSON report instead of text lines.")
    args = ap.parse_args(argv)

    try:
        with open(args.caption, encoding="utf-8") as f:
            text = f.read()
        cfg = load_pack_yaml(args.pack) if args.pack else {}
        banned = [str(w) for w in (cfg.get("banned_words") or [])]
        if args.language:
            banned += load_never_use_words(args.language)
    except OSError as e:
        print(f"error: {e}", file=sys.stderr)
        return 2

    errors, metrics = check_caption(text, cfg, banned, args, args.platform)
    report = {
        "file": args.caption,
        "platform": args.platform,
        "pack": args.pack,
        "language": args.language,
        "ok": not errors,
        "errors": errors,
        "metrics": metrics,
    }
    if args.json:
        print(json.dumps(report, ensure_ascii=False, indent=2))
    else:
        for e in errors:
            print(f"FAIL: {e}")
        if errors:
            print(f"caption check ({args.platform}): FAIL ({len(errors)} problem(s), "
                  f"{metrics.get('chars', 0)} chars, {metrics.get('hashtag_count', 0)} hashtag(s))")
        else:
            print(f"caption check ({args.platform}): PASS ({metrics.get('chars', 0)} chars, "
                  f"hook {metrics.get('hook_chars', 0)} chars, "
                  f"{metrics.get('hashtag_count', 0)} hashtag(s), "
                  f"{metrics.get('emoji_count', 0)} emoji)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
