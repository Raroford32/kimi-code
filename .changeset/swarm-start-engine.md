---
"@moonshot-ai/agent-core-v2": patch
---

Double the pace at which a swarm starts its members with each one that has started, instead of with each one that got an answer from the model. A swarm that starts within four minutes of the last answer to members with the same profile, model and thinking effort does not run its first member alone, because their common prompt prefix is still cached. After the server was slow, each pace first has to hold for a second, and for longer when that happens again soon.
