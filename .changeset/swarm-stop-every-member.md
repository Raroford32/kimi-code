---
"@moonshot-ai/kimi-code": patch
---

Fix subagents of an `AgentSwarm` call that kept running after the call was stopped by something other than the user, such as a cancelled goal.
