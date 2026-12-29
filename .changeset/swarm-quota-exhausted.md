---
"@moonshot-ai/kimi-code": patch
---

Fix an `AgentSwarm` call that kept retrying without end when the account's quota was used up. Its subagents now fail right away with the provider's message.
