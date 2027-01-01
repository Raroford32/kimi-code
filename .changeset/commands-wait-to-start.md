---
"@moonshot-ai/kimi-code": minor
"kimi-code-app": minor
---

Let the commands of agents wait while memory is nearly used up on Linux, instead of starting them all, which made the system kill some. Set `[task] command_min_available_memory_mb` or `KIMI_CODE_COMMAND_MIN_AVAILABLE_MEMORY_MB` to change how much memory stays free, or to `0` to turn it off.
