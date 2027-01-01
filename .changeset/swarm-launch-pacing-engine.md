---
"@moonshot-ai/agent-core-v2": minor
---

Start swarm members without a wait between two of them. Up to 8 are created at once, and the next one follows when one of them exists, before its prompt gets the git context, or after a second at the latest. A rate limit, including one that a member retries by itself, sets the interval to 3 s, and the next three answers end it again. Retries follow `Retry-After`, otherwise the backoff is capped by `[swarm] retry_max_delay_ms` (60 s). `[swarm] launch_interval_ms` sets a fixed interval, and `[swarm] retry_budget_ms` ends members that stay rate-limited. `onProgress` reports the counts, the reason for a wait and the time of the next attempt.
