---
"@moonshot-ai/core": minor
---

Send an output limit as it is given: OpenAI chat requests are no longer lowered to 131,072 tokens, nor Anthropic requests to the known maximum of a Claude model. An unknown model behind the Anthropic protocol gets the rest of its context window, at least 64,000 tokens, and a limit that has to fit into an almost full window does not drop below 4,000. `maxOutputTokens: 'rest-of-window'` asks for everything that fits where a protocol would send no limit. Add an output limit policy that sends a request again with a smaller limit, or without one, after the endpoint refused it because of its limit, and that remembers this for all requests on the same route. Classify "exceed context limit" as a context overflow.
