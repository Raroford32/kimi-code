---
"@moonshot-ai/agent-core-v2": patch
---

Let the first member of a swarm run alone only when an answer in the session has reported tokens from a prompt cache. A swarm that starts within four minutes of the last answer to members with the same profile, model and thinking effort does not do so either, because their common prompt prefix is still cached.
