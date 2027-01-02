---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Let a model behind your own endpoint write as much as its context window has room for instead of at most 64,000 or 131,072 tokens, and keep working with endpoints that refuse a large output limit. Set `max_output_size` on the model to limit its output.
