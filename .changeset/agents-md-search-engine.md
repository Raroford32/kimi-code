---
"@moonshot-ai/agent-core-v2": patch
---

Look for instruction files in a folder again only after something in it changed, and at most once a minute otherwise, instead of after every tool call of every agent. Without any instruction file, a step only looks at the times of the folders. Ask the system for the time zone once a minute instead of at every step.
