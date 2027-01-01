---
"@moonshot-ai/agent-core-v2": minor
---

Add an app-level service that decides when a local shell command of an agent may start. It compares the free memory with what running commands are still expected to take, learned from the peak memory of earlier commands of the same kind and from how long the running ones stay small, and halves the number of commands at once after a kernel out-of-memory kill. Nothing but memory makes a command wait. Waiting commands start in order, those in the background last, and one foreground command always runs. Small commands go ahead within a quarter of the memory that stays free. The running tool call carries `bash.start_wait_ms` once the wait takes longer than 0.2 s, the wait counts neither for the timeout nor for the reported duration, and a kernel kill for lack of memory is explained in the result. Linux only.
