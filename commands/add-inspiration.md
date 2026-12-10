---
description: "User control: register a public reel/Short URL for S0 inspiration-analyst study (anonymous capture, copy guard enforced)."
argument-hint: "<public-url> [--pack <pack>] [--reason <why-chosen>]"
---

Queue or run an `S0 inspiration-analyst` study on a user-supplied reference URL:

1. Read `${CLAUDE_PLUGIN_ROOT}/skills/inspiration-analyst/SKILL.md`.
2. Enforce anonymous-capture rules: never ask for cookies, logins, or credentials. If anonymous download fails, stop and ask the user for a local video file.
3. Record the URL, date (`YYYY-MM-DD`), and reason chosen in `content/<pack>/knowledge/inspiration-queue.md` (inside `${CLAUDE_PROJECT_DIR}`), and if the user wants immediate analysis, run `S0 inspiration-analyst` into `docs/research/<YYYY-MM-DD>-inspiration-<slug>.md` and `content/<pack>/knowledge/<batch>/inspiration/<YYYY-MM-DD>-<slug>.json`.
4. Remind the user that at most **2 pattern cards** per reel apply and every card carries a mandatory copy guard.
