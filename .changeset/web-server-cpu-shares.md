---
"@moonshot-ai/kimi-code": patch
---

Keep `kimi web` responsive on Linux machines with many CPUs. With 32 or more, 2 to 4 of them stay free of the commands of agents, and while many commands run at once, each gets a share of the CPUs, so that build and test tools no longer start one worker per CPU for every agent. Set `KIMI_CODE_SERVER_COMMAND_PRIORITY=normal` to turn this off.
