---
"@moonshot-ai/kap-server": patch
---

Keep only the newest 1 MiB of live output per conversation for clients that load a page while calls are running. The page reports the rest in `output_omitted_bytes`, short outputs stay whole, and connected clients still receive every byte.
