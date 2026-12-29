---
"@moonshot-ai/agent-core-v2": minor
---

Keep idle subagents loaded for as long as the live data of the process stays below 400 MB (or half of a smaller heap) instead of a fixed 32 per session, and release the ones unused for longest beyond that. `KIMI_CODE_SUBAGENT_SCOPE_CACHE_SIZE` still sets a fixed number.
