---
"@moonshot-ai/kimi-code": minor
"kimi-code-app": minor
---

Add a setting for Linux machines on which the commands of many agents run out of memory together. Set `[task] command_min_available_memory_mb` or `KIMI_CODE_COMMAND_MIN_AVAILABLE_MEMORY_MB` to how much memory should stay free, and commands wait until there is enough. Without it, every command still starts at once and may use the whole machine.
