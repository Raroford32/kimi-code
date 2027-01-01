---
"@moonshot-ai/agent-core-v2": minor
---

Ask again with a smaller output limit, or without one, when an endpoint other than Kimi's own API refuses a request because of its limit, and remember that for all agents. This keeps endpoints that count the prompt and the output limit together, such as older vLLM versions, from ending in one compaction after the other. Compaction summaries are no longer limited to 131,072 tokens when `max_output_size` is not set.
