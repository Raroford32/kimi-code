---
"@moonshot-ai/agent-core-v2": minor
---

Reserve at most a quarter of the context window for the answer unless `reserved_context_size` is set. The former fixed reserve of 50,000 tokens made a window of 65,536 tokens compact at 15,536 tokens, and one of 131,072 at 81,072; now it is 49,152 and 98,304. Windows of 200,000 tokens and more are unchanged.
