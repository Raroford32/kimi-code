---
"@moonshot-ai/kap-server": patch
---

Hold at most one page (1 MiB) of unsent frames for a WebSocket client that reads slowly, instead of pushing everything into its socket. A conversation that no longer fits is sent again as a `turns` frame once the client has caught up. Notices, approvals, responses and the ends of tasks and agents are never dropped; a client that leaves more than 64 MiB of them unread is disconnected with code 1013.
