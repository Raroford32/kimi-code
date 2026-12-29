---
"@moonshot-ai/agent-core-v2": patch
---

Look for a watched file or folder that does not exist less often the longer it stays missing: after 250 ms at first, and every 2 seconds at most, instead of every 250 ms. It is found within 2 seconds after it appears.
