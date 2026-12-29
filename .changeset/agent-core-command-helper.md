---
"@moonshot-ai/agent-core-v2": patch
---

Let a host start commands through a small helper process, so that a start no longer blocks its event loop, and run agent commands at a lower CPU priority and with a higher out-of-memory score.
