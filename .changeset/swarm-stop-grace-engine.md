---
"@moonshot-ai/agent-core-v2": patch
---

Bound how long a swarm waits for a member that was told to stop. A member that timed out is recorded as failed after `[swarm] stop_grace_ms` (15 s by default), and one that the user stopped is recorded before the tool executor drops the call. Its slot is freed, it gets one terminal event, and anything it reports later is ignored.
