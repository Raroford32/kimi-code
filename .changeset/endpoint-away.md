---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Keep subagents waiting while your model endpoint is full or restarts, instead of failing them at once or after about two minutes. Set `[swarm] retry_budget_ms` to limit the wait.
