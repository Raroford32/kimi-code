---
"@moonshot-ai/agent-core-v2": minor
---

Add `[swarm] max_subagents` and `KIMI_CODE_AGENT_SWARM_MAX_SUBAGENTS`, 1,000 by default, as the number of subagents one `AgentSwarm` call can run. It replaces the fixed limit of 128 in the input schema, the description and the error text of the tool.
