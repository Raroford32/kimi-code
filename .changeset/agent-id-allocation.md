---
"@moonshot-ai/agent-core-v2": patch
---

Read the saved agents of a session once per ownership instead of for every new agent when choosing its ID, and read them again when another process may have added some.
