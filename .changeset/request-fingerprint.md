---
"@moonshot-ai/agent-core-v2": patch
---

Fingerprint a model request with less work: long texts of the history are hashed as they are instead of being written as JSON first, and the tools and the system prompt are hashed once per request instead of twice. The logged values and what a cache break reports about the history are the same as before.
