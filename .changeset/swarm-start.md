---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Start all subagents of a swarm at once when the model provider has no prompt cache, instead of letting the first one run alone for up to 10 seconds.
