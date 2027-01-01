---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Keep a swarm as fast as the model provider allows when it takes only some of the requests at once. The other subagents wait in line, and the progress of the swarm shows how many. Set `KIMI_CODE_MODEL_REQUEST_QUEUE=off` to let every request ask again by itself instead.
