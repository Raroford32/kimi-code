---
"@moonshot-ai/kimi-code": patch
---

Keep `kimi web` responsive while many agents run commands: starting a command no longer blocks the server, the server gets the CPU first, and on Linux a command is ended before the server when memory runs out. Set `KIMI_CODE_SERVER_COMMAND_PRIORITY=normal` to give both the same priority.
