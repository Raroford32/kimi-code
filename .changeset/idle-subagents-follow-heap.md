---
"@moonshot-ai/agent-core-v2": minor
---

Keep idle subagents loaded for as long as the heap has room instead of a fixed 32 per session, and release the ones unused for longest when it does not. `KIMI_CODE_SUBAGENT_SCOPE_CACHE_SIZE` still sets a fixed number.
