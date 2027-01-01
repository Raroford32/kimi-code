---
"@moonshot-ai/agent-core-v2": minor
---

Add an app-level host pressure service and use it to keep a swarm from using up the memory. While a swarm runs, it reads the live V8 heap after full collections and the memory left on the host and under every cgroup limit (counting cached files and directories as free), and it counts 5 MB of heap for each running member, because a member that has just started is still small. Under pressure a member starts only in place of one that ended, and at least one is always active. `[swarm] max_loop_delay_ms` also holds members back while the event loop is late; it is off by default.
