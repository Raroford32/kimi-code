---
"@moonshot-ai/core": patch
---

Look for new output of a running command less often while it prints nothing, down to four times a second, and every 50 ms again as soon as it prints. Chunks that arrive while a tool's output is being saved are now saved together, and the output folder is prepared once instead of before every chunk.
