---
"@moonshot-ai/agent-core-v2": patch
"@moonshot-ai/core": patch
---

Release idle subagents independently of each other, never while they still have unsaved records, and also after a request loaded them again. One subagent whose journal could not be saved used to keep every finished one in memory.
