---
"@moonshot-ai/core": patch
---

Convert each message of a conversation for its protocol once and keep its JSON for the next requests, instead of doing both for the whole conversation again with every request. Messages and tool definitions must not be changed after they were sent.
