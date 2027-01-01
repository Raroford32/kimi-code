---
"@moonshot-ai/core": minor
---

Classify every HTTP 503 as `overloaded`, not only those whose message says so, and treat all 5xx statuses as transient, including those of Cloudflare from 520 on.
