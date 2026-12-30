---
"@moonshot-ai/agent-core-v2": patch
---

Let retries and members that have not started yet take turns in a swarm, and do not slow the other launches down when the provider refuses a member again although it answered one that was launched later. Without `[swarm] retry_budget_ms`, a member that was refused six times in a row while the provider answered others is recorded as failed once no other member runs or is queued.
