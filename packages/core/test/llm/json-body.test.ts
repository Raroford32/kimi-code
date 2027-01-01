import { describe, expect, it } from 'vitest';

import { encodeJsonBody, withJsonBody } from '#/llm/protocol/kit/json-body';

const LONG = 'A line of text, as long as the output of a tool.\n'.repeat(60);

class Message {
  role = 'user';
  get hidden(): string {
    return 'not a property of its own';
  }
}

const textOf = (body: object): string => new TextDecoder().decode(encodeJsonBody(body));

describe('the body of a model request', () => {
  it.each<[string, object]>([
    ['nothing', {}],
    ['plain values', { model: 'm', stream: true, temperature: 0.5, top_p: -0, stop: null, n: Number.NaN, limit: Infinity }],
    ['values that JSON leaves out', { a: undefined, b: () => 1, c: Symbol('s'), d: 1 }],
    ['entries with values that JSON leaves out', { messages: [{ a: undefined }, { b: undefined, c: 1 }] }],
    ['lists with something else than objects', { stop: ['a', undefined, null], messages: [{ a: 1 }, null], tools: [] }],
    ['objects that write themselves', { at: new Date(0), messages: [{ at: new Date(0) }, new Date(0)] }],
    ['an instance of a class', { messages: [new Message()] }],
    ['characters that need care', { 'a "key"\n': 'ü€😀\u2028\ud800', messages: [{ content: `ü€😀"\\\u0000\udfff${LONG}` }] }],
    ['numbers as keys', { messages: [{ b: 1, 2: 'two', 1: 'one' }] }],
    ['short and long entries in turns', { messages: [{ content: 'a' }, { content: LONG }, { content: 'b' }, { content: LONG }], model: 'm' }],
    ['entries that consist of entries', { messages: [{ role: 'user', content: [{ text: LONG }, { text: 'a' }, { nested: [{ text: LONG }] }], name: 'n' }, { content: [] }] }],
    ['an entry of several megabytes', { messages: [{ content: LONG.repeat(1_000) }] }],
  ])('is what JSON makes of %s', (_, body) => {
    const expected = JSON.stringify(body);
    expect(textOf(body)).toBe(expected);
    expect(textOf(body)).toBe(expected);
  });

  it('does not write an entry again that was part of an earlier request', () => {
    let reads = 0;
    const toolResult = { role: 'tool', get content() { reads += 1; return LONG; } };
    const first = textOf({ messages: [toolResult] });
    const readsOfFirst = reads;
    const second = textOf({ messages: [{ role: 'user', content: [toolResult] }, toolResult] });

    expect(readsOfFirst).toBeGreaterThan(0);
    expect(reads).toBe(readsOfFirst);
    expect(JSON.parse(second)).toEqual({ messages: [{ role: 'user', content: JSON.parse(first).messages }, ...JSON.parse(first).messages] });
  });

  it('keeps the signal and lets headers replace the content type', () => {
    const { signal } = new AbortController();
    expect(withJsonBody({}, { signal })).toMatchObject({ signal, headers: { 'content-type': 'application/json' } });
    expect(withJsonBody({}, { signal, headers: { 'content-type': 'application/custom', 'x-a': 'b' } }).headers).toEqual({ 'content-type': 'application/custom', 'x-a': 'b' });
  });
});
