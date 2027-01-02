import { call, reply, say, startFakeModel, streamError, think, type FakeModelOptions, type Step } from '@moonshot-ai/testkit/model';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { anthropicProtocol } from '#/llm/builtin/protocol/anthropic/index';
import { openAIProtocol } from '#/llm/builtin/protocol/openai/index';
import { openAIResponsesProtocol } from '#/llm/builtin/protocol/openai-responses/index';
import { readEventStream, type ServerSentEvent } from '#/llm/protocol/kit/event-stream';
import type { LlmProtocolBinding } from '#/llm/request';

import { doneOutcome, failedOutcome, runGenerate, testModule } from './harness';

const TEXT = [
  ': connected', '',
  'data: ü€😀', '',
  'event: greeting', 'id: 7', 'retry: 5', 'data:without a space', '',
  ': still here', 'data: one', 'data:  two', 'data', '',
  'event: no data', '',
  'id: 8', '',
  '',
  'event: last', 'unknown: field', 'data: {"a":1}', '',
].map((line) => `${line}\n`).join('');

const EVENTS: readonly ServerSentEvent[] = [
  { event: undefined, data: 'ü€😀' },
  { event: 'greeting', data: 'without a space' },
  { event: undefined, data: 'one\n two\n' },
  { event: 'no data', data: '' },
  { event: 'last', data: '{"a":1}' },
];

const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

function arriving(pieces: readonly Uint8Array[], { ends, cancel }: { readonly ends?: 'not' | Error; readonly cancel?: () => void } = {}): ReadableStream<Uint8Array> {
  const waiting = [...pieces];
  return new ReadableStream({
    pull: (controller) => {
      const piece = waiting.shift();
      if (piece !== undefined) controller.enqueue(piece);
      else if (ends instanceof Error) controller.error(ends);
      else if (ends === undefined) controller.close();
    },
    cancel,
  });
}

async function collect<T>(chunks: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const chunk of chunks) collected.push(chunk);
  return collected;
}

const read = (stream: ReadableStream<Uint8Array>): Promise<ServerSentEvent[]> => collect(readEventStream(stream, (event) => event));

describe('a stream of events', () => {
  it.each([['LF', '\n'], ['CRLF', '\r\n'], ['CR', '\r']])('is the same wherever the network cuts it, with lines that end in %s', async (_, lineEnd) => {
    const bytes = bytesOf(TEXT.replaceAll('\n', lineEnd));
    for (let cut = 0; cut <= bytes.length; cut += 1) {
      expect(await read(arriving([bytes.subarray(0, cut), bytes.subarray(cut)])), `cut at ${cut}`).toEqual(EVENTS);
    }
    expect(await read(arriving([...bytes].map((byte) => Uint8Array.of(byte))))).toEqual(EVENTS);
  });

  it('leaves out a last event that the connection cut off', async () => {
    expect(await read(arriving([bytesOf(`${TEXT}event: late\ndata: half\n`)]))).toEqual(EVENTS);
  });

  it('ends quietly when the request is aborted, and fails when the connection does', async () => {
    expect(await read(arriving([bytesOf(TEXT)], { ends: new DOMException('Aborted', 'AbortError') }))).toEqual(EVENTS);
    await expect(read(arriving([bytesOf(TEXT)], { ends: new TypeError('terminated') }))).rejects.toThrow('terminated');
  });

  it('leaves out what its reader does not want, and closes the connection when the reader stops or fails', async () => {
    expect(await collect(readEventStream(arriving([bytesOf(TEXT)]), ({ event }) => event))).toEqual(['greeting', 'no data', 'last']);

    const cancel = vi.fn();
    for await (const { data } of readEventStream(arriving([bytesOf(TEXT)], { ends: 'not', cancel }), (event) => event)) {
      expect(data).toBe('ü€😀');
      break;
    }
    expect(cancel).toHaveBeenCalledTimes(1);

    const failing = readEventStream(arriving([bytesOf(TEXT)], { ends: 'not', cancel }), ({ data }) => JSON.parse(data) as unknown);
    await expect(collect(failing)).rejects.toThrow(SyntaxError);
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});

describe.each<[string, LlmProtocolBinding['base']]>([
  ['OpenAI', openAIProtocol],
  ['OpenAI Responses', openAIResponsesProtocol],
  ['Anthropic', anthropicProtocol],
])('a streamed answer of %s', (_, protocol) => {
  async function answerTo(answer: Step, options: FakeModelOptions = {}) {
    const model = await startFakeModel({ checkRequests: false, checkCalls: false, ...options });
    onTestFinished(() => model.close());
    model.lane('side').unscripted({ reply: answer });
    const { outcome } = await runGenerate(protocol, {
      module: testModule(),
      endpoint: { baseUrl: model.baseUrl, credentials: { resolve: () => ({ apiKey: 'test-key' }) } },
    });
    return outcome;
  }

  it('is the same when it arrives in tiny pieces', async () => {
    const answer = think('Überlegen … 😀', reply(say(['Ein ', 'Satz — ', 'ünd mehr 😀.']), call('Read', { path: 'ä.ts' }, { id: 'call_a', argumentChunks: 3 })));
    const { message, usage } = doneOutcome(await answerTo(answer));
    expect(message.toolCalls).toMatchObject([{ id: 'call_a', arguments: '{"path":"ä.ts"}' }]);
    for (const seed of [1, 2, 3]) {
      const inPieces = doneOutcome(await answerTo(answer, { chunking: { seed, maxBytes: 7 } }));
      expect(inPieces.message).toMatchObject({ content: message.content, toolCalls: message.toolCalls });
      expect(inPieces.usage).toEqual(usage);
    }
  });

  it('fails with what the endpoint says in the middle of it', async () => {
    const outcome = failedOutcome(await answerTo(streamError(say(['Half ', 'an answer']), { message: 'Something broke here.' })));
    expect(outcome.error.message).toContain('Something broke here.');
    expect(outcome.message?.content).toEqual([{ type: 'text', text: 'Half an answer' }]);
  });
});
