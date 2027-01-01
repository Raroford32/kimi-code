---
"@moonshot-ai/agent-core-v2": minor
---

Divide the CPUs for commands by what the running commands use instead of by their number, so that a build beside many single-threaded commands gets most of the CPUs. A running command that could use more CPUs than it has also gets those that are idle, as long as the memory suffices. `IHostProcessService.moveProcesses` changes the CPUs of running processes, and commands are expected to take more memory the more CPUs they have. With 64 to 127 CPUs, 2 instead of 4 stay free of commands.
