---
"@moonshot-ai/core": patch
---

Warn that an append log is stuck only when nothing was written for 30 seconds. A log that got new records all the time, as with a thousand agents, was called stuck while it was being written.
