---
"@moonshot-ai/agent-core-v2": minor
---

Divide the CPUs for commands by what the running commands use instead of by their number, when `[task] command_min_available_memory_mb` is above `0`. A build beside many single-threaded commands then gets most of the CPUs, and a running command that could use more CPUs than it has also gets those that are idle, as long as the memory suffices. `IHostProcessService.moveProcesses` changes the CPUs of running processes, and commands are expected to take more memory the more CPUs they have.
