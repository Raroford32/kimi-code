---
"@moonshot-ai/agent-core-v2": patch
---

Reading one configuration section now looks up only the environment variables that can change that section, instead of those of every section. Changed variables and an edited configuration file still take effect at the next read. An environment overlay can list the sections it reads or writes; an overlay without that list is applied to every read as before.
