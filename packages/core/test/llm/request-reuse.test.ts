import { text } from 'node:stream/consumers';

import { startHttpFixture } from '@moonshot-ai/testkit/fixtures';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { anthropicProtocol } from '#/llm/builtin/protocol/anthropic/index';
import { openAIProtocol } from '#/llm/builtin/protocol/openai/index';
import { openAIResponsesProtocol } from '#/llm/builtin/protocol/openai-responses/index';
import { kimiAnthropicProtocol, kimiOpenAIProtocol, kimiResponsesProtocol } from '#/llm/builtin/provider/kimi/protocol';
import {
  createAssistantMessage,
  createSystemMessage,
  createToolMessage,
  createUserMessage,
  TOOL_LIFECYCLE_PART_KIND,
  type Message,
  type ToolDescription,
} from '#/llm/message';
import type { LlmProtocolBinding, LlmRequestModel } from '#/llm/request';

import { runGenerate, TEST_MODEL, testModule } from './harness';

const TOOLS: readonly ToolDescription[] = ['Read', 'Write'].map((name) => ({
  name,
  description: `${name} a file. `.repeat(100),
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
}));

const image = (type: string) => ({ type: 'image_url' as const, imageUrl: { url: `data:image/${type};base64,iVBORw0KGgo=` } });

function step(number: number, output: string, reasoningKey?: string): Message[] {
  return [
    createAssistantMessage(
      [{ type: 'think', think: `Thought ${number}`, encrypted: `signature-${number}`, reasoningKey }, { type: 'text', text: `Step ${number}` }],
      [{ type: 'function', id: `call_${number}`, name: 'Read', arguments: `{"path":"${number}.ts"}` }],
    ),
    createToolMessage(`call_${number}`, output),
  ];
}

const CONVERSATION: readonly Message[] = [
  createUserMessage([{ type: 'text', text: 'Look at these.' }, image('png'), image('bmp')]),
  ...step(1, 'first output', 'reasoning_content'),
  createSystemMessage([{
    type: 'text',
    text: 'A tool went away.',
    meta: { kind: TOOL_LIFECYCLE_PART_KIND, added: [], removed: ['Write'] },
  }]),
  createAssistantMessage([], ['a', 'b'].map((id) => ({ type: 'function', id, name: 'Read', arguments: '{}' }))),
  createToolMessage('a', [{ type: 'text', text: 'with a picture' }, image('png')]),
  createToolMessage('b', 'it failed', { isError: true }),
  createUserMessage('Go on.'),
  createUserMessage('And be quick.'),
  ...step(2, 'second output'),
];

const model = (name: string, capability: NonNullable<LlmRequestModel['spec']['capability']> = {}): LlmRequestModel => ({
  ...TEST_MODEL,
  spec: { ...TEST_MODEL.spec, name, capability: { ...TEST_MODEL.spec.capability, ...capability } },
});

type Protocol = LlmProtocolBinding['base'];

const PROTOCOLS: readonly (readonly [string, Protocol])[] = [
  ['OpenAI', openAIProtocol],
  ['Responses', openAIResponsesProtocol],
  ['Anthropic', anthropicProtocol],
  ['Kimi', kimiOpenAIProtocol],
  ['Kimi Responses', kimiResponsesProtocol],
  ['Kimi Anthropic', kimiAnthropicProtocol],
];

const VARIANTS: readonly (readonly [string, Protocol, { model?: LlmRequestModel; options?: object }])[] = [
  ...PROTOCOLS.map(([name, protocol]) => [name, protocol, {}] as const),
  ['OpenAI with tool results as text', openAIProtocol, { options: { toolMessageConversion: 'extract_text' } }],
  ['OpenAI with another name for thoughts', openAIProtocol, { options: { reasoningKey: 'reasoning' } }],
  ['Responses with a developer', openAIResponsesProtocol, { model: model('gpt-5') }],
  ['Responses with tool results as text', openAIResponsesProtocol, { options: { toolMessageConversion: 'extract_text' } }],
  ['Kimi with tools that come and go', kimiOpenAIProtocol, { model: model('kimi', { dynamically_loaded_tools: true }) }],
];

describe('requests that reuse what earlier ones prepared', () => {
  it('write a growing conversation for every model like the first request would', () => {
    const written = new Map<string, unknown>();
    for (let length = 1; length <= CONVERSATION.length; length += 1) {
      for (const [name, protocol, input] of VARIANTS) {
        const encode = (messages: readonly Message[], tools: readonly ToolDescription[]): unknown => {
          try {
            return protocol.encode(testModule({ ...input, messages, profile: { systemPrompt: 'Be helpful.', tools } }));
          } catch (error) {
            return { refused: String(error) };
          }
        };
        const messages = CONVERSATION.slice(0, length);
        const request = encode(messages, TOOLS);
        expect(request, `${name}, ${length} messages`).toEqual(encode(structuredClone(messages), structuredClone(TOOLS)));
        written.set(name, request);
      }
    }
    for (const [name, protocol] of VARIANTS.slice(PROTOCOLS.length)) {
      const [usual] = PROTOCOLS.find(([, other]) => other === protocol)!;
      expect(written.get(name), name).not.toEqual(written.get(usual));
    }
  });

  it.each(PROTOCOLS)('only turn a small part of a long conversation into JSON again for %s', async (_, protocol) => {
    const bodies: string[] = [];
    const endpoint = await startHttpFixture((request, response) => {
      void text(request).then((body) => {
        bodies.push(body);
        response.writeHead(400).end();
      });
    });
    onTestFinished(() => endpoint.close());
    const charactersOfJson = async (messages: readonly Message[]): Promise<number> => {
      const stringify = vi.spyOn(JSON, 'stringify');
      await runGenerate(protocol, {
        module: testModule({ messages, profile: { systemPrompt: 'Be helpful. '.repeat(500), tools: TOOLS } }),
        endpoint: { baseUrl: endpoint.origin, credentials: { resolve: () => ({ apiKey: 'test-key' }) } },
      });
      const characters = stringify.mock.results.reduce((sum, { value }) => sum + String(value).length, 0);
      stringify.mockRestore();
      return characters;
    };
    const conversation = [createUserMessage('Read everything.'), ...Array.from({ length: 100 }, (_step, number) => step(number, `Line ${number}\n`.repeat(200))).flat()];
    const next = [...conversation, ...step(100, 'The last file.')];

    const first = await charactersOfJson(conversation);
    const second = await charactersOfJson(next);
    await charactersOfJson(structuredClone(next));

    const [firstBody, secondBody, secondBodyFromScratch] = bodies;
    expect(secondBody).toBe(secondBodyFromScratch);
    expect(first / firstBody!.length).toBeGreaterThan(0.9);
    expect(second / secondBody!.length).toBeLessThan(0.25);
  });
});
