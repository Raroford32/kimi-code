---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Fix a swarm that never started its other subagents because the provider kept refusing one of them. Such a subagent now fails once the others have ended. Set `[swarm] retry_budget_ms = 0` to try it again without end.
