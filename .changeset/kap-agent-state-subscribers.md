---
"@moonshot-ai/kap-server": patch
---

Read agent, todo, queue and context state only for agents a client is subscribed to, and send its changes at most every 250 ms. The start and the end of a turn and every status of a goal are still sent at once.
