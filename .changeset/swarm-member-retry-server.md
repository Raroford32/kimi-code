---
"@moonshot-ai/kap-server": patch
---

Send a `task` frame when a provider rate limit suspends a swarm member and when its retry starts, with `attempt` and `retry_at`, and add `ended_members` to `task.list` for the members that ended while their `AgentSwarm` call still runs.
