---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Keep many subagents from waiting for each other when the disk is slow. Set `UV_THREADPOOL_SIZE` to choose the number of threads for file operations.
