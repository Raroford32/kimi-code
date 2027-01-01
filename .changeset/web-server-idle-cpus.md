---
"@moonshot-ai/kimi-code": patch
---

Give the commands of agents in `kimi web` the CPUs that other commands leave idle, on Linux. A build that ran beside many small commands used to get only 8 of them. Machines with 64 to 127 CPUs keep 2 CPUs free for the server instead of 4, and the log says how many CPUs and how much memory commands get.
