---
"@moonshot-ai/agent-core-v2": patch
---

Judge the event loop by its longest delay within a second instead of the mean, which was 20 ms for a freeze of half a second and 200 ms for one of three seconds, and only while the loop is busy for at least half of that second. A server that reacts late now keeps as many swarm members running as it had, instead of one less with every reading. `IHostPressureService.watch` reports `slow` for that and `full` for a lack of memory.
