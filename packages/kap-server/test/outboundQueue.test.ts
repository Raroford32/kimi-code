import { describe, expect, it } from 'vitest';

import { TASK_OUTPUT_DEFAULT_TAIL_BYTES } from '../src/protocol/ws-task';
import { OutboundQueue, type ConversationAddress, type OutboundFrame } from '../src/transport/ws/v1/outboundQueue';

interface Frame extends OutboundFrame {
  readonly [key: string]: unknown;
}

function open(limitBytes = 10_000) {
  const behind: ConversationAddress[] = [];
  const queue = new OutboundQueue(limitBytes, (conversation) => { behind.push(conversation); });
  const send = (...frames: readonly Frame[]): void => { for (const frame of frames) queue.push(frame, true); };
  const read = (count = Number.POSITIVE_INFINITY): Frame[] => {
    const sent: Frame[] = [];
    queue.drain(() => sent.length < count, (text) => { sent.push(JSON.parse(text) as Frame); });
    return sent;
  };
  return { queue, behind, send, read };
}

function from(agentId: string): { readonly session_id: string; readonly agent_id: string } {
  return { session_id: 's1', agent_id: agentId };
}

function delta(text: string, { agentId = 'main', itemId = 'a', field = 'text' } = {}): Frame {
  return { type: 'item.delta', ...from(agentId), turn_id: 't1', item_id: itemId, field, delta: text };
}

function changed(set: Readonly<Record<string, unknown>>, itemId = 'a'): Frame {
  return { type: 'item.updated', ...from('main'), turn_id: 't1', item_id: itemId, set };
}

function output(taskId: string, offset: number, text: string): Frame {
  return { type: 'task.output', ...from('main'), task_id: taskId, offset, text };
}

function task(taskId: string, status: 'running' | 'ended', fields: Readonly<Record<string, unknown>> = {}): Frame {
  return { type: 'task', ...from('main'), task_id: taskId, status, ...fields };
}

function state(type: string, fields: Readonly<Record<string, unknown>>, agentId = 'main'): Frame {
  return { type, ...from(agentId), ...fields };
}

const mustArrive: readonly Frame[] = [
  { type: 'interaction', ...from('main'), interaction_id: 'i1', status: 'pending' },
  { type: 'notice', ...from('main'), level: 'error', title: 'the model failed' },
  { type: 'turns.failed', ...from('child'), code: 1, msg: 'conversation failed to load' },
  { type: 'interaction', ...from('main'), interaction_id: 'i1', status: 'ended' },
  { type: 'response', request_id: 'r1', code: 0 },
  { type: 'session', change: 'updated', session: { id: 's1' } },
];

describe('frames that wait for a client', () => {
  it('joins the pieces of one text while they wait', () => {
    const { send, read } = open();
    send(delta('Hel'), delta('lo '));
    expect(read()).toEqual([delta('Hello ')]);

    send(delta('again'), delta('x', { itemId: 'b' }), delta('y', { itemId: 'b', field: 'output' }), delta('z', { agentId: 'child', itemId: 'b' }), delta('!', { itemId: 'b', field: 'output' }));
    expect(read()).toEqual([delta('again'), delta('x', { itemId: 'b' }), delta('y!', { itemId: 'b', field: 'output' }), delta('z', { agentId: 'child', itemId: 'b' })]);
  });

  it('leaves frames as they are for a client that keeps up', () => {
    const { queue, read } = open();
    for (const text of ['Hel', 'lo ']) queue.push(delta(text), false);
    expect(read()).toEqual([delta('Hel'), delta('lo ')]);
  });

  it('joins the changes of one item without clearing what a later change leaves out', () => {
    const { send, read } = open();
    send(changed({ name: 'Bash', stage: 'input' }), changed({ name: undefined, stage: 'running' }), changed({ stage: 'done' }, 'b'));
    expect(read()).toEqual([changed({ name: 'Bash', stage: 'running' }), changed({ stage: 'done' }, 'b')]);
  });

  it.each(mustArrive)('never moves a piece of text across a frame of type $type', (frame) => {
    const { send, read } = open();
    send(delta('before'), frame, delta('after'));
    expect(read()).toEqual([delta('before'), frame, delta('after')]);
  });

  it('counts what waits by the size of the text and frees it once sent', () => {
    const { queue, send, read } = open();
    for (let piece = 0; piece < 1_000; piece += 1) send(delta('漢'));
    expect(queue.length).toBe(1);
    expect(queue.bytes).toBeGreaterThanOrEqual(3_000);
    expect(queue.bytes).toBeLessThan(4_000);

    send(...mustArrive);
    expect(read(1)).toEqual([delta('漢'.repeat(1_000))]);
    expect(queue.length).toBe(mustArrive.length);
    read();
    expect([queue.length, queue.bytes]).toEqual([0, 0]);
  });
});

describe('frames that no longer fit', () => {
  it('lets the conversation with the most waiting fall behind and keeps the others', () => {
    const { queue, behind, send, read } = open();
    send(delta('small', { agentId: 'quiet' }), delta('x'.repeat(8_000), { agentId: 'noisy' }), delta('y'.repeat(4_000), { agentId: 'busy' }));
    queue.fit();

    expect(behind).toEqual([{ sessionId: 's1', agentId: 'noisy' }]);
    expect(queue.bytes).toBeLessThanOrEqual(10_000);
    expect(read()).toEqual([delta('small', { agentId: 'quiet' }), delta('y'.repeat(4_000), { agentId: 'busy' })]);
  });

  it('takes nothing more for a conversation that fell behind until it is taken up again', () => {
    const { queue, behind, send, read } = open();
    const page = { type: 'turns', ...from('main'), turns: [], has_more: false };
    send(delta('x'.repeat(20_000)));
    queue.fit();
    send(delta('late'), page);
    expect(behind).toHaveLength(2);
    expect(read()).toEqual([]);

    expect(queue.takeBehind()).toEqual({ sessionId: 's1', agentId: 'main' });
    expect(queue.hasBehind).toBe(false);
    send(page, delta('next'));
    expect(read()).toEqual([page, delta('next')]);
  });

  it('keeps everything that must arrive, in order, however much it is', () => {
    const { queue, send, read } = open(100);
    const ends = [task('t1', 'running'), task('t1', 'ended', { outcome: 'failed', error: 'x'.repeat(500) }), state('agent', { status: 'ended' }, 'child')];
    send(...mustArrive, delta('x'.repeat(500)), ...ends, delta('y'.repeat(500)), ...mustArrive);
    queue.fit();
    expect(read()).toEqual([...mustArrive, ...ends.slice(1), ...mustArrive]);
  });

  it.each([
    ['agent', [state('agent', { status: 'running' }), state('agent', { status: 'idle' }), state('agent', { status: 'running' }, 'child')], [1, 2]],
    ['context', [state('context', { context_tokens: 1 }), state('context', { context_tokens: 2 })], [1]],
    ['todo', [state('todo', { items: ['a'] }), state('todo', { items: [] })], [1]],
    ['goal', [state('goal', { goal: { status: 'active' } }), state('goal', { goal: { status: 'complete' } }), state('goal', {})], [1, 2]],
    ['task', [task('t1', 'running', { attempt: 1 }), task('t2', 'running'), task('t1', 'running', { attempt: 2 })], [1, 2]],
    ['shared task', [task('t1', 'running', { parent_tool_call_id: 'c1' }), task('t1', 'running', { parent_tool_call_id: 'c2' })], [0, 1]],
    ['ended task', [task('t1', 'running'), task('t1', 'ended'), task('t1', 'running')], [1, 2]],
    ['ended agent', [state('agent', { status: 'ended' }, 'child'), state('agent', { status: 'idle' }, 'child')], [0, 1]],
  ] as const)('drops only the %s states that a later one replaces', (_name, frames, kept) => {
    const { queue, send, read } = open(1);
    send(...frames);
    queue.fit();
    expect(read()).toEqual(kept.map((index) => frames[index]));
  });

  it('still reports every canceled prompt when it keeps only the latest queue', () => {
    const { queue, send, read } = open(1);
    send(state('queue', { inputs: ['a', 'b'], canceled_prompt_ids: ['p1'] }), state('queue', { inputs: ['b'], canceled_prompt_ids: ['p2'] }), state('queue', { inputs: [] }));
    queue.fit();
    expect(read()).toEqual([state('queue', { inputs: [], canceled_prompt_ids: ['p1', 'p2'] })]);
  });

  it('keeps the newest output of a watched task and says where it starts', () => {
    const { queue, send, read } = open(TASK_OUTPUT_DEFAULT_TAIL_BYTES * 4);
    const line = '漢字ab';
    const size = Buffer.byteLength(line);
    const lines = 40_000;
    for (let index = 0; index < lines; index += 1) send(output('t1', index * size, line));
    send(output('t2', 0, 'short'));
    queue.fit();

    const [kept, other] = read();
    const text = String(kept!['text']);
    expect(text).toBe(Buffer.from(line.repeat(lines)).toString('utf8', Number(kept!['offset'])));
    expect(text).not.toContain('\uFFFD');
    expect(Buffer.byteLength(text)).toBeGreaterThan(TASK_OUTPUT_DEFAULT_TAIL_BYTES - 4);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(TASK_OUTPUT_DEFAULT_TAIL_BYTES);
    expect(other).toEqual(output('t2', 0, 'short'));
  });

  it('does not join output that starts over', () => {
    const { queue, send, read } = open(1);
    send(output('t1', 0, 'first watch'), output('t1', 6, 'watch again'));
    queue.fit();
    expect(read()).toMatchObject([{ type: 'task.output', task_id: 't1', offset: 17, text: '' }]);
  });

  it('stays within its limit however many outputs are watched', () => {
    const limit = 100_000;
    const { queue, send, read } = open(limit);
    for (let index = 0; index < 100; index += 1) send(output(`t${index}`, 0, 'x'.repeat(5_000)));
    queue.fit();
    expect(queue.bytes).toBeLessThanOrEqual(limit);
    expect(read()).toHaveLength(100);
  });

  it('starts over empty once cleared', () => {
    const { queue, send, read } = open(1_000);
    send(delta('x'.repeat(5_000)), ...mustArrive);
    queue.fit();
    queue.clear();
    expect([queue.length, queue.bytes, queue.hasBehind]).toEqual([0, 0, false]);
    send(delta('new'));
    expect(read()).toEqual([delta('new')]);
  });
});
