---
"@moonshot-ai/agent-core-v2": minor
---

Let the requests of subagents wait in line while a provider that has answered before takes none at all, without a time limit unless `[swarm] retry_budget_ms` sets one, and count a 502, 521, 523 or 530 of a gateway as such a refusal, and a refused connection if the provider has answered before. Retry a refused connection when the endpoint has answered before. Requests no longer give up waiting while the provider still works on one that it has not begun to answer. Compaction requests get 10 attempts by default like all others, instead of 5.
