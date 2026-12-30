---
"@moonshot-ai/agent-core-v2": patch
---

Save the subagents that join a session with 500 or more of them together, at most once every 0.1 ms per known subagent, instead of rewriting the whole document for each. They are in `ISessionMetadata.read()` at once, and `drainSessionMetadataWrites` writes those that are still waiting. `taskKey` keeps its tasks in chunks of 256, so that a change no longer copies every task the session ever ran; read them with `taskIn` and `tasksIn`.
