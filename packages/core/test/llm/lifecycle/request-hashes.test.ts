import { createHash } from 'node:crypto';

import { beforeEach, expect, it, vi } from 'vitest';

import { openAIProtocol } from '#/llm/builtin/protocol/openai/index';
import { createUserMessage } from '#/llm/message';
import { llmRequestedEvent, llmStartedEvent } from '#/llm/policy/policy';
import type { LlmRequest } from '#/llm/request';
import * as hash from '#/utils/hash';

import { TEST_MODEL } from '../harness';

vi.mock('#/utils/hash', async (importOriginal) => {
  const original = await importOriginal<typeof hash>();
  return { ...original, sha256Hex: vi.fn(original.sha256Hex) };
});

const TOOLS = ['Bash', 'Read'].map((name) => ({ name, description: `Use ${name}.`, parameters: { type: 'object' } }));

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

function request(systemPrompt: string): LlmRequest {
  return {
    protocol: { base: openAIProtocol, options: {} },
    model: TEST_MODEL,
    profile: { systemPrompt, tools: structuredClone(TOOLS) },
    content: { messages: [createUserMessage('hi')] },
  };
}

beforeEach(() => {
  vi.mocked(hash.sha256Hex).mockClear();
});

it('computes the hashes of a prompt and of tools once for all requests of all agents that have the same ones', () => {
  const events = Array.from({ length: 100 }, () => [llmStartedEvent(request('You write code.')), llmRequestedEvent(request('You write code.'), 1)]).flat();
  for (const { systemPromptHash, toolsHash } of events) {
    expect([systemPromptHash, toolsHash]).toEqual([sha256('You write code.'), sha256(JSON.stringify(TOOLS))]);
  }
  expect(hash.sha256Hex).toHaveBeenCalledTimes(2);
});

it('gives each of many prompts its own hash, also when it comes up again', () => {
  for (const prompt of [...Array.from({ length: 100 }, (_, index) => `Prompt ${index}`), 'Prompt 0', 'Prompt 99', 'Prompt 50']) {
    expect(llmStartedEvent(request(prompt)).systemPromptHash).toBe(sha256(prompt));
  }
});
