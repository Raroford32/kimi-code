---
"@moonshot-ai/agent-core-v2": patch
---

Keep a row with the outcome of every subagent in an `AgentSwarm` result that is too long, instead of only its first 4 KB and last 1 KB. The reports share a budget that grows with the free context, short ones stay whole, and a cut one names its lines in the saved file. When the rows alone take more than half of the free context, as with several thousand subagents, those that did not finish come first, every row has its number as `index`, and a note counts the rest. The result of a stopped call is now limited the same way.
