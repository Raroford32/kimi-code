---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Fix an `AgentSwarm` call staying slow for good after one provider rate limit, and waiting longer and longer between retries. It now waits as long as the provider asks, otherwise one minute at most, and speeds up again as its subagents get answers. Set `[swarm] retry_max_delay_ms` or `KIMI_CODE_SWARM_RETRY_MAX_DELAY_MS` to change the longest wait.
