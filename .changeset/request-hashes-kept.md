---
"@moonshot-ai/core": patch
---

Keep the hashes of the last 32 system prompts and tool lists that `llm.started` and `llm.requested` report, instead of computing them twice for each request.
