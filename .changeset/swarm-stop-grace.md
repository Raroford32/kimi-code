---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Fix an `AgentSwarm` call that never finished when a subagent did not react to its timeout. The swarm now waits 15 seconds for it and then goes on without it. Set `[swarm] stop_grace_ms` or `KIMI_CODE_SWARM_STOP_GRACE_MS` to change the wait.
