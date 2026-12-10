# Contract: review.json (`S5 review-listener`)

Write `content/<pack>/reels/<reel-id>/reviews/review-listener.json`.
- `stage`: `"S5"`, `artifact`: `"content/<pack>/reels/<reel-id>/script.md"`
- `scores`: `understanding`, `interest`, `usefulness`, `new_facts`, `learn_new`, `register`, `plain_words`, `joke_landing`, `unexplained_practices`.
- `verdict`: `"PASS"` | `"REVISE"` | `"DROP"`.
- `line_fixes[]`: up to 3 exact line rewrites in the pack's spoken register.
- `defects[]`: blocking/non-blocking defects with `owning_stage: "S4"` (or `"S3"` if concept-level), quoted `evidence`, and `location`.
