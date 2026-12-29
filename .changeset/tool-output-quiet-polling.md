---
"@moonshot-ai/core": patch
---

Look for new output of a running command less often while it prints nothing, and share about a thousand reads a second between the commands that are printing. Output still appears within 50 ms while up to 50 commands print, and within 250 ms at the latest. Chunks that arrive while a tool's output is being saved are now saved together, and the output folder is prepared once instead of before every chunk.
