---
"@moonshot-ai/core": patch
"@moonshot-ai/agent-core-v2": patch
---

Hash the system prompt and the tools once instead of for every request, and compare the history with the one of the last request only after the prompt cache was missed. The state of the last measured request no longer holds the length and the hash of its history.
