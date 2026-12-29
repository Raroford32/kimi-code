---
"@moonshot-ai/agent-core-v2": patch
---

Deliver a typed event only to the session-wide listeners and those of its own agent, instead of offering it to the listeners of every live agent. Core loop events are also routed by their inner type. Delivery order, delivery during subscribe, unsubscribe and agent replacement, and the reported listener counts are the same as before.
