---
"@moonshot-ai/kimi-code": minor
"kimi-code-app": minor
---

Start the subagents of an `AgentSwarm` call faster. The wait between two starts begins at 700 ms and halves each time a new subagent gets an answer from the model. Set `[swarm] launch_interval_ms` or `KIMI_CODE_SWARM_LAUNCH_INTERVAL_MS` to use a fixed wait.
