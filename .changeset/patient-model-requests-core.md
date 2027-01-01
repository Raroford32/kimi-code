---
"@moonshot-ai/core": minor
---

Send model requests without a time limit of the HTTP client or the SDKs on every protocol, for the beginning of an answer as well as for pauses in the middle of one. `KIMI_CODE_LLM_HEADERS_TIMEOUT_MS` still limits the wait for the beginning, now also on Google GenAI and behind a SOCKS proxy. Non-streaming Anthropic requests no longer fail because of a large output limit. Protocols no longer declare whether they use the fetch of the endpoint.
