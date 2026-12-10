# Contract: review.json (every stage)

See `skills/make-reel/references/contract-review.md` for the full schema.

Summary for `scout` (`S1`):
- Write `content/<pack>/knowledge/<batch>/reviews/scout.json`
- `stage`: `"S1"`
- `scores`: `{ "nuggets_count": N, "sources_opened": N, "top5_count": 5 }`
- `verdict`: `"PASS"` when complete and ready for `S2`, or `"REVISE"` with `defects[]` if blocked.
- `tokens` / `cost`: fill from runner ledger or `null` (never invent).
- `created_at`: `YYYY-MM-DD`.
