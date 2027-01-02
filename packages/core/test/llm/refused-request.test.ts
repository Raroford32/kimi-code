import { expect, it } from 'vitest';

import { anthropicProtocol } from '#/llm/builtin/protocol/anthropic/index';
import { googleGenAIProtocol } from '#/llm/builtin/protocol/google-genai/index';
import { openAIProtocol } from '#/llm/builtin/protocol/openai/index';
import { openAIResponsesProtocol } from '#/llm/builtin/protocol/openai-responses/index';
import type { LlmProtocolBinding } from '#/llm/request';
import { RequestRefusedError } from '#/llm/transport/refused-request';

import { failedOutcome, runGenerate, testModule } from './harness';

it.each<[string, LlmProtocolBinding['base']]>([
  ['OpenAI', openAIProtocol],
  ['OpenAI Responses', openAIResponsesProtocol],
  ['Anthropic', anthropicProtocol],
  ['Google', googleGenAIProtocol],
])('a request that is refused before it leaves the machine fails at once and says why (%s)', async (_, protocol) => {
  let asked = 0;
  const { outcome } = await runGenerate(protocol, {
    module: testModule(),
    maxAttemptsPerStep: 5,
    endpoint: {
      baseUrl: 'http://127.0.0.1:1',
      credentials: { resolve: () => ({ apiKey: 'test-key' }) },
      fetch: () => {
        asked += 1;
        return Promise.reject(new RequestRefusedError('The plugin may not contact example.com.'));
      },
    },
  });
  expect(failedOutcome(outcome).error).toEqual({ kind: 'provider', message: 'The plugin may not contact example.com.', retryable: false });
  expect(asked).toBe(1);
});
