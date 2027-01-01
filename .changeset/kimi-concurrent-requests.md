---
"@moonshot-ai/kimi-code": patch
"kimi-code-app": patch
"kimi-code": patch
---

Fix requests that failed with a login error when a Kimi Code account had too many of them open at once. They are tried again now.
