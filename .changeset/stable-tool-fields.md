---
"@moonshot-ai/core": patch
"@moonshot-ai/agent-core-v2": patch
---

Report every output chunk of a running tool with the same fields object until a field changes. Each chunk used to carry a new copy, so a reader could not tell cheaply that nothing had changed.
