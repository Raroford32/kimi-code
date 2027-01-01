---
"@moonshot-ai/core": minor
---

Add `LlmPolicy.admission`, which decides when each attempt of a request is sent. A request keeps its ticket over all attempts, emits `llm.queued` when an attempt has to wait, can line up again without a counted attempt after a refusal that was only meant to find out whether the provider takes more, and fails with the refusal of the others when waiting is pointless. `LlmRequestAttributes.background` marks requests that nobody waits for.
