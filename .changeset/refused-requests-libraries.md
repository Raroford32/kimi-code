---
"@moonshot-ai/core": minor
"@moonshot-ai/agent-core-v2": patch
---

Add an error with which the fetch of an endpoint refuses a request before it is sent. The request then fails at once with the message of that error, and is not tried again. The fetch of plugin providers throws it for a host that the plugin may not contact and after too many redirects.
