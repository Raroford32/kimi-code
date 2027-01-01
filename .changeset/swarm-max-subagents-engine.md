---
"@moonshot-ai/agent-core-v2": minor
---

Replace the fixed limit of 128 subagents in one `AgentSwarm` call with `[swarm] max_subagents` and `KIMI_CODE_AGENT_SWARM_MAX_SUBAGENTS`, which have no default. The input schema, the description and the error text of the tool name a limit only when one is set.
