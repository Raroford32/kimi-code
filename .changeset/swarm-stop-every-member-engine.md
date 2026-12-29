---
"@moonshot-ai/agent-core-v2": patch
---

Propagate a non-user abort of the shared tool signal to every running swarm member. Before, the first member to see it settled the batch and detached the others, so their runs never received the abort.
