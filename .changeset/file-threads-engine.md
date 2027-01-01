---
"@moonshot-ai/agent-core-v2": minor
---

Add a function with which a host process starts four threads per CPU, at least 64, for its file operations and name lookups instead of the 4 of Node. `UV_THREADPOOL_SIZE` still decides when it is set, and the commands of agents start without the variable.
