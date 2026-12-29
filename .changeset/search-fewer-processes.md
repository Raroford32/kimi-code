---
"@moonshot-ai/agent-core-v2": patch
---

Search a folder below the workspace root with one ripgrep process instead of three when the search finds something and the ignore files above that folder are unchanged since any agent of the session last searched it. The ignore files are read again for every search, so an edit still applies to the next one, and the results are the same as before.
