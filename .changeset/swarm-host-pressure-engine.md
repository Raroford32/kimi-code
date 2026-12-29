---
"@moonshot-ai/agent-core-v2": minor
---

Add an app-level host pressure service and use it to pace swarms. While a swarm runs, it reads the live V8 heap after full collections, the memory left on the host and under every cgroup limit (counting cached files and directories as free), and the mean event-loop delay. Under pressure a member starts only in place of one that ended, and at least one is always active.
