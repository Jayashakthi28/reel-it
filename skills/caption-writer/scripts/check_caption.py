#!/usr/bin/env python3
"""Deterministic checker for an Instagram post caption (reel-it caption-writer).

Mechanical checks only — editorial quality (hook honesty, ask discipline,
plain-word feel) is scored by the different-model reviewer in
references/review-rubric.md. This script never passes or fails taste.

Checks:
  * total length <= max_chars (pack value, default platform maximum 2200)
  * first non-empty line (the hook) <= hook_max_chars (default 125)
  * hashtag count within [min, max] (pack values; platform hard cap 30),
    every tag matches #<word chars>, no duplicates, none on the pack ban list
  * @-mention count <= 20 (platform maximum from the API reference)
  * banned words: pack caption.yaml banned_words plus language.yaml
    plain_words.never_use words, matched case-insensitively as whole
    words/phrases
  * pack-required lines present verbatim (required_lines + sign_off)
  * emoji count <= pack emoji.max_per_caption when set (approximate:
    counts codepoints in common emoji blocks, so ZWJ sequences count
    per component)

Usage:
  python3 check_caption.py <caption.txt> [--pack <caption.yaml>]
      [--language <language.yaml>] [--max-chars N] [--hook-max N]
      [--min-hashtags N] [--max-hashtags N] [--json]

Exit codes: 0 = pass, 1 = check failures, 2 = usage / IO error.
PyYAML is used when importable; without it a small extractor handles the
documented pack schema (flat keys, the hashtags/emoji blocks, scalar
lists, and language.yaml never_use `word:` entries).
"""
import argparse
import json
import re
import sys

PLATFORM_MAX_CHARS = 2200
PLATFORM_MAX_HASHTAGS = 30
PLATFORM_MAX_MENTIONS = 20
DEFAULT_HOOK_MAX = 125
DEFAULT_MIN_HASHTAGS = 3
DEFAULT_MAX_HASHTAGS = 8


# --------------------------------------------------------------------------
# YAML loading: PyYAML when available, targeted fallback extractor otherwise
# --------------------------------------------------------------------------
def _unquote(value):
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in "\"'":
        return value[1:-1]
    return value


def _fallback_pack(text):
    """Extract the documented caption.yaml schema without a YAML library."""
    cfg = {"hashtags": {}, "emoji": {}}
    lines = text.splitlines()

    def scalar(key):
        m = re.search(rf"(?m)^\s*{re.escape(key)}:\s*(.+?)\s*$", text)
        return _unquote(m.group(1)) if m else None

    def int_at(key):
        v = scalar(key)
        try:
            return int(v) if v is not None else None
        except ValueError:
            return None

    cfg["max_chars"] = int_at("max_chars")
    cfg["hook_max_chars"] = int_at("hook_max_chars")
    cfg["sign_off"] = scalar("sign_off")

    # hashtags block: min/max scalars and banned/always_include/pool lists
    m = re.search(r"(?m)^hashtags:\s*$([\s\S]*?)(?=^\S|\Z)", text)
    block = m.group(1) if m else ""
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

    m = re.search(r"(?m)^emoji:\s*$([\s\S]*?)(?=^\S|\Z)", text)
    block = m.group(1) if m else ""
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
    words = re.findall(r"(?m)^\s*-\s+word:\s*\"([^\"]+)\"\s*$", text)
    words += re.findall(r"(?m)^\s*-\s+word:\s*'([^']+)'\s*$", text)
    words += [w for w in re.findall(r"(?m)^\s*-\s+word:\s*([^\s\"'][^\n]*?)\s*$", text)]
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
    return {
        "max_chars": data.get("max_chars"),
        "hook_max_chars": data.get("hook_max_chars"),
        "hashtags": data.get("hashtags") or {},
        "emoji": data.get("emoji") or {},
        "sign_off": data.get("sign_off") or None,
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


def check_caption(text, cfg, banned_words, args):
    errors = []
    metrics = {}
    body = text.strip()
    if not body:
        return ["caption is empty"], metrics

    max_chars = args.max_chars or cfg.get("max_chars") or PLATFORM_MAX_CHARS
    hook_max = args.hook_max or cfg.get("hook_max_chars") or DEFAULT_HOOK_MAX
    tags_cfg = cfg.get("hashtags") or {}
    min_tags = args.min_hashtags if args.min_hashtags is not None else (
        tags_cfg.get("min") if tags_cfg.get("min") is not None else DEFAULT_MIN_HASHTAGS)
    max_tags = args.max_hashtags if args.max_hashtags is not None else (
        tags_cfg.get("max") if tags_cfg.get("max") is not None else DEFAULT_MAX_HASHTAGS)

    metrics["chars"] = len(body)
    if len(body) > max_chars:
        errors.append(f"caption is {len(body)} chars, over the {max_chars}-char maximum")

    first_line = next((ln.strip() for ln in body.splitlines() if ln.strip()), "")
    metrics["hook_chars"] = len(first_line)
    if len(first_line) > hook_max:
        errors.append(
            f"first line is {len(first_line)} chars, over the {hook_max}-char hook limit "
            "(it must land before the '…more' fold)")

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

    banned_tags = {str(t).casefold() for t in (tags_cfg.get("banned") or [])}
    hit_banned = [t for t in tags if t.casefold() in banned_tags]
    if hit_banned:
        errors.append(f"banned hashtag(s) from pack policy: {', '.join(hit_banned)}")

    if len(tags) < min_tags:
        errors.append(f"{len(tags)} hashtag(s), below the pack minimum of {min_tags}")
    if len(tags) > max_tags:
        errors.append(f"{len(tags)} hashtags, over the pack maximum of {max_tags}")
    if len(tags) > PLATFORM_MAX_HASHTAGS:
        errors.append(f"{len(tags)} hashtags, over the platform maximum of {PLATFORM_MAX_HASHTAGS}")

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
        "max_chars": max_chars,
        "hook_max_chars": hook_max,
        "hashtag_min": min_tags,
        "hashtag_max": max_tags,
        "platform_hashtag_max": PLATFORM_MAX_HASHTAGS,
    }
    return errors, metrics


def main(argv=None):
    ap = argparse.ArgumentParser(description="Deterministic Instagram post-caption checker.")
    ap.add_argument("caption", help="Path to the caption text file.")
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

    errors, metrics = check_caption(text, cfg, banned, args)
    report = {
        "file": args.caption,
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
            print(f"caption check: FAIL ({len(errors)} problem(s), {metrics.get('chars', 0)} chars, "
                  f"{metrics.get('hashtag_count', 0)} hashtag(s))")
        else:
            print(f"caption check: PASS ({metrics.get('chars', 0)} chars, "
                  f"hook {metrics.get('hook_chars', 0)} chars, "
                  f"{metrics.get('hashtag_count', 0)} hashtag(s), "
                  f"{metrics.get('emoji_count', 0)} emoji)")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
