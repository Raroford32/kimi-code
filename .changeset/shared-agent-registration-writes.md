---
"@moonshot-ai/agent-core-v2": patch
---

Save agents that register while the session document is being written together in the next write, leave the session index alone when only agents change, and save a registration again that is repeated after its write failed.
