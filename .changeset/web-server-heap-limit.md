---
"@moonshot-ai/kimi-code": patch
---

Fix `kimi web` stopping with "heap out of memory" while most of the machine's memory is free. It may now use half of the memory; set `KIMI_CODE_SERVER_MAX_HEAP_MB` to change that.
