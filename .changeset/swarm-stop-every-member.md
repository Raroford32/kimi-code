---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Fix subagents of an `AgentSwarm` call that kept running after you cancelled the goal that started them. They now end as stopped, like after a cancelled turn, and the agent keeps the results of the finished ones.
