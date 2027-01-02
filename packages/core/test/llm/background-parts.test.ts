import { deferred } from '@moonshot-ai/testkit/fixtures';
import { call, disconnect, held, reply, say, startFakeModel, think, type FakeModel, type Step } from '@moonshot-ai/testkit/model';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { openAIProtocol } from '#/llm/builtin/protocol/openai/index';
import type { StreamedMessagePart } from '#/llm/message';
import { createPartBuffer } from '#/llm/part-buffer';
import type { LlmRunEvent } from '#/llm/response';

import { doneOutcome, failedOutcome, runGenerate, testModule } from './harness';

const ANSWER = think(['Let ', 'me ', 'see.'], reply(
  say(['I ', 'read ', 'the ', 'file.']),
  call('Read', { path: 'a.ts' }, { id: 'call_a', argumentChunks: 3 }),
  call('Read', { path: 'b.ts' }, { id: 'call_b', argumentChunks: 2 }),
));

function summaryOf(events: readonly LlmRunEvent[]): string[] {
  return events.flatMap((event) => {
    if (event.type === 'llm.delta.tool_call_end') return [`end ${event.toolCall.id}`];
    if (event.type === 'llm.delta.finish') return ['finish'];
    if (event.type !== 'llm.delta.part') return [];
    const { part } = event;
    if (part.type === 'think') return [`think ${part.think}`];
    if (part.type === 'text') return [`text ${part.text}`];
    if (part.type === 'function') return [`call ${part.id}`];
    return part.type === 'tool_call_part' ? [`arguments ${part.toolCallId} ${part.argumentsPart}`] : [];
  });
}

async function modelThatSays(answer: Step): Promise<FakeModel> {
  const model = await startFakeModel({ checkRequests: false, checkCalls: false });
  onTestFinished(() => model.close());
  model.lane('side').unscripted({ reply: answer });
  return model;
}

const ask = (model: FakeModel, background: boolean, onEvent?: (event: LlmRunEvent) => void) => runGenerate(openAIProtocol, {
  module: testModule(),
  endpoint: { baseUrl: model.baseUrl, fetch: model.fetch, credentials: { resolve: () => ({ apiKey: 'test-key' }) } },
  attributes: { background },
  onEvent,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the answer to an agent in the background', () => {
  it('arrives in fewer pieces, with everything in the order in which the model wrote it', async () => {
    const model = await modelThatSays(ANSWER);
    const inForeground = await ask(model, false);
    const inBackground = await ask(model, true);

    expect(summaryOf(inBackground.events)).toEqual([
      'think Let ', 'think me see.', 'text I read the file.',
      'call call_a', 'arguments call_a {"path":"a.ts"}', 'end call_a',
      'call call_b', 'arguments call_b {"path":"b.ts"}', 'end call_b', 'finish',
    ]);
    expect(summaryOf(inForeground.events).length).toBeGreaterThan(summaryOf(inBackground.events).length + 5);
    const [foreground, background] = [inForeground, inBackground].map(({ outcome }) => doneOutcome(outcome).message);
    expect(background!.content).toEqual(foreground!.content);
    expect(background!.toolCalls).toEqual(foreground!.toolCalls);
  });

  it('shows up while the model is still writing', async () => {
    const model = await modelThatSays(held('the rest', say(['One ', 'two ', 'three ', 'four']), 3));
    const events: LlmRunEvent[] = [];
    const began = deferred();
    const asking = ask(model, true, (event) => {
      events.push(event);
      if (event.type === 'llm.delta.part') began.resolve();
    });
    await began.promise;
    await model.hold('the rest').reached();
    await vi.advanceTimersByTimeAsync(0);
    expect(summaryOf(events)).toEqual(['text One ']);
    await vi.advanceTimersByTimeAsync(50);
    expect(summaryOf(events)).toEqual(['text One ', 'text two three ']);
    model.hold('the rest').release();
    expect(doneOutcome((await asking).outcome).message.content).toEqual([{ type: 'text', text: 'One two three four' }]);
  });

  it('is complete up to the point where the connection broke', async () => {
    const model = await modelThatSays(held('the end', disconnect(say(['One ', 'two ', 'three'])), 3));
    const asking = ask(model, true);
    await model.hold('the end').reached();
    await vi.advanceTimersByTimeAsync(0);
    model.hold('the end').release();
    const { outcome, events } = await asking;
    expect(summaryOf(events)).toEqual(['text One ', 'text two three']);
    expect(failedOutcome(outcome).message?.content).toEqual([{ type: 'text', text: 'One two three' }]);
  });
});

describe('a buffer for pieces of an answer', () => {
  const buffer = () => {
    const delivered: StreamedMessagePart[] = [];
    return { delivered, ...createPartBuffer((part) => delivered.push(part)) };
  };

  it.each<[string, StreamedMessagePart, StreamedMessagePart]>([
    ['thoughts of another kind', { type: 'think', think: 'a', reasoningKey: 'one' }, { type: 'think', think: 'b', reasoningKey: 'two' }],
    ['a signature', { type: 'text', text: 'a' }, { type: 'text', text: 'b', meta: { thought_signature_b64: 's' } }],
    ['the arguments of another call', { type: 'tool_call_part', argumentsPart: 'a', index: 0 }, { type: 'tool_call_part', argumentsPart: 'b', index: 1 }],
    ['the arguments of a call without a number', { type: 'tool_call_part', argumentsPart: 'a', index: 0 }, { type: 'tool_call_part', argumentsPart: 'b' }],
  ])('keeps %s apart', (_, one, other) => {
    const { delivered, push, flush } = buffer();
    for (const part of [one, one, other, other]) push(part);
    flush();
    expect(delivered.slice(0, 2)).toEqual([one, one]);
    expect(delivered[2]).toMatchObject({ type: other.type });
    expect(delivered.slice(2).every((part) => JSON.stringify(part).includes('b'))).toBe(true);
  });

  it('does not change the pieces it was given', () => {
    const { delivered, push, flush } = buffer();
    const pieces = ['a', 'b', 'c'].map((word): StreamedMessagePart => ({ type: 'text', text: word }));
    for (const piece of pieces) push(piece);
    flush();
    expect(delivered).toEqual([{ type: 'text', text: 'a' }, { type: 'text', text: 'bc' }]);
    expect(pieces).toEqual(['a', 'b', 'c'].map((word) => ({ type: 'text', text: word })));
  });

  it('passes on what went wrong while it delivered by itself', async () => {
    const failing = createPartBuffer((part) => {
      if (part.type === 'text' && part.text === 'b') throw new Error('cannot take it');
    });
    failing.push({ type: 'text', text: 'a' });
    failing.push({ type: 'text', text: 'b' });
    await vi.advanceTimersByTimeAsync(50);
    expect(() => { failing.push({ type: 'text', text: 'c' }); }).toThrow('cannot take it');
    expect(() => { failing.flush(); }).not.toThrow();
  });
});
