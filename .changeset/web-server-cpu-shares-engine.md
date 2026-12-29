---
"@moonshot-ai/agent-core-v2": minor
---

Place the commands of agents on CPUs when `HostProcessService` runs with `yieldingAgentCommands` on Linux: `IHostProcessService.agentCommandCpus` lists the CPUs for commands, those that share a cache next to each other and without the whole cores that stay free for the main thread, and `HostProcessOptions.cpus` limits a command to some of them. `AdmittedCommand.cpus` carries the share of an admitted command.
