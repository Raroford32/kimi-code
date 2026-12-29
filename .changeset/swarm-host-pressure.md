---
"@moonshot-ai/kimi-code": minor
---

Hold back new subagents of an `AgentSwarm` call while the server is about to run out of memory or stops responding, and start them once it has room again. Set `[swarm] max_heap_percent`, `min_available_memory_mb` or `max_loop_delay_ms` to change a limit, or to `0` to turn it off.
