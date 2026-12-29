---
"@moonshot-ai/agent-core-v2": patch
---

Build agents that start together one per turn of the event loop. Starting 127 at once used to block the server for up to 2.8 seconds and now blocks it for less than 0.1 seconds at a time.
