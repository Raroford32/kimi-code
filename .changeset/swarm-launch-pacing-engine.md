---
"@moonshot-ai/agent-core-v2": minor
---

Pace swarm launches by feedback instead of fixed timers. After the warm-up of the first member, the interval starts at 700 ms and halves whenever a member launched at the current interval gets its first model output, and the next member starts once the previous one has finished starting up. A rate limit, including one that a member retries by itself, returns the interval to 3 s, and later answers shorten it again. Retries follow `Retry-After`, otherwise the backoff is capped by `[swarm] retry_max_delay_ms` (60 s). `[swarm] launch_interval_ms` restores a fixed interval, and `[swarm] retry_budget_ms` ends members that stay rate-limited. `onProgress` reports the counts, the reason for a wait and the time of the next attempt.
