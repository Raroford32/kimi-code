---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
---

Wait for a slow model endpoint instead of sending a request again after 5 or 10 minutes. Set `KIMI_CODE_LLM_HEADERS_TIMEOUT_MS` to give up earlier.
