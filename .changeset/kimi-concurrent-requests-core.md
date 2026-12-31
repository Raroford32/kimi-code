---
"@moonshot-ai/core": patch
---

Classify a Kimi 403 about the concurrent request limit as a retryable `rate_limit` instead of `auth`, and a Kimi rate limit error about an overloaded service as `overloaded`.
