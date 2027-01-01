---
"@moonshot-ai/agent-core-v2": minor
---

Place the commands of agents on CPUs when `HostProcessService` runs with `yieldingAgentCommands` on Linux and `[task] command_min_available_memory_mb` is above `0`: `IHostProcessService.agentCommandCpus` lists the CPUs to divide among commands, those that share a cache next to each other and without the whole cores that stay free for the main thread, and `HostProcessOptions.cpus` limits a command to some of them. `AdmittedCommand.cpus` carries the share of an admitted command. Without the setting, every command may use all CPUs.
