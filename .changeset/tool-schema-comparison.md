---
"@moonshot-ai/agent-core-v2": patch
---

Compare the schemas of the registered tools with the known ones directly before a request, instead of copying every schema twice and serializing it four times. A changed schema, also one that was changed in place, is still noticed at the next request.
