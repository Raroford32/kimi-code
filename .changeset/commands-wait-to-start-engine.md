---
"@moonshot-ai/agent-core-v2": minor
---

Add an app-level service that decides when a local shell command of an agent may start. It compares the free memory with what running commands are still expected to take, learned from the peak memory of earlier commands of the same kind and from how long the running ones stay small, and halves the number of commands at once after a kernel out-of-memory kill. It also measures how long the main thread waits for a CPU, and lets no more commands start while that is over a tenth of the time and at least two for each core run. Waiting commands start in order, and one foreground command always runs. The running tool call carries `bash.start_wait_ms`, the wait counts neither for the timeout nor for the reported duration, and a kernel kill for lack of memory is explained in the result. Linux only.
