---
"@moonshot-ai/agent-core-v2": minor
"@moonshot-ai/kap-server": patch
---

Send the model requests of all agents through one line for each provider. After three refusals in a row the number of requests that are still open is the limit, a request is sent as soon as another one ends, and a few more are tried from time to time, twice as many whenever the provider took them all. Requests of main agents go first, then those of subagents that have begun, as long as more new ones wait than the provider takes at once. A swarm no longer stops starting members while the provider refuses one of them, the time in line does not count for `[swarm] timeout_ms`, and `swarm.progress` carries `waiting_for_model`. `KIMI_CODE_MODEL_REQUEST_QUEUE=off` turns the line off.
