---
"@moonshot-ai/agent-core-v2": patch
---

Report a subagent turn that failed because the account's quota is exhausted as a quota error instead of a generic HTTP 429, so swarm scheduling no longer treats it as a rate limit and requeues the member.
