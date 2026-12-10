# Roadmap — autonomous loop & user control plane

**Status:** **Planned** (not yet implemented in v0.1).

The v0.1 release ships the complete content-creation, gating, rendering, and human-approved learning pipeline (`S1`–`S13`, `S16`–`S17`, plus manual `S0`). The next phase closes the loop into an autonomous, self-improving system while preserving explicit user control at every point.

## 1. Planned autonomous loop

```text
  [User Control Plane: /add-source, /add-topic, /add-inspiration, /learn, overrides]
         │
         ▼
  S0 Auto Inspiration Discovery (planned)
    Periodically finds top-performing public reels/accounts in the pack's domain
    (anonymous capture, pattern cards, copy guard) -> feeds S1/S3
         │
         ▼
  S1 -> S12 Content & Render Pipeline (shipped)
         │
         ▼
  S13 Policy Gate (planned autonomy upgrade)
    Automated release checks (fact-compliance PASS, zero blocking defects,
    claims policy clear, AI disclosure present, schedule slot valid)
    -> auto-approve eligible reels or route edge cases to human review
         │
         ▼
  S14 Scheduled Publisher (planned)
    Publishes approved Reels via official platform API on pack cadence;
    token kept strictly in local env / secret store, never sent to third parties
         │
         ▼
  S15 Engagement Analyst (planned)
    Fetches views, likes, comments, saves, and shares per reel
    -> classifies retention/comment signals -> writes signal digests
         │
         ▼
  S16 -> S17 Self-Learning Loop (shipped, gated)
    Distills engagement + comment signals into scoped lesson proposals,
    regression-tests on golden cases, promotes under pack autonomy policy
```

## 2. Planned milestones

| Component | Stage | Planned capability | Key guardrails |
|---|---|---|---|
| **Auto Inspiration Discovery** | `S0` | Search/discover public high-performing reels matching `domain.yaml` topics and pass URLs to `inspiration-analyst` | Anonymous fetch only (no cookies/login); ≤2 pattern cards per reel; copy guard mandatory; never auto-edits core/packs |
| **Automated Policy Gate** | `S13` | Earned autonomy ladder: start with human approval per reel, graduate to automated policy gating once consecutive reels pass cleanly | Any prohibited claim, safety flag, or unverified number forces human review; all S5/S9g/S12 gates remain hard blockers |
| **Scheduled Publisher** | `S14` | Official Instagram Graph API upload + caption/AI-disclosure metadata + scheduled posting | Official API only; platform token stays in local secret storage; idempotent publish ledger in `catalog.json` |
| **Engagement Analyst** | `S15` | Pull per-reel views, likes, comments, saves, shares + theme clustering on audience questions/confusions | Read-only metrics ingestion; feeds `S16 distiller` and `S1 scout` topic queues as dated signals |
| **User Control Plane** | Commands & overrides | Steer or pause the loop at any time: add sources, add topics, inject inspirations, edit/reject proposals, lock autonomy level | Commands (`/add-source`, `/add-topic`, `/add-inspiration`, `/learn`) work today on pack files; loop scheduler will honour pause/override flags |

## 3. Principles that remain non-negotiable

1. **No gate bypasses:** automated publishing never bypasses `S2` fact-checking, `S5` panel review, `S9g` audio QA, or `S12` visual review.
2. **Earned autonomy:** channels begin with human sign-off (`S13`) and unlock automated publishing or lesson promotion only by explicit pack configuration.
3. **Token hygiene:** platform credentials never leave local configuration or official API endpoints.
