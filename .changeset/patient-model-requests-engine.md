---
"@moonshot-ai/agent-core-v2": patch
"@moonshot-ai/kap-server": patch
---

Let model requests wait for an answer as long as the connection lives, and probe idle connections through a SOCKS proxy after a minute, as it is done for all others, so that a dead one is noticed. Model lists of custom providers go through the proxy of the system as well.
