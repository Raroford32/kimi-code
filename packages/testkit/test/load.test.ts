import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket as ServerSocket } from 'ws';

import { until } from '#/fixtures/wait';
import { latencySummary, percentile, type HealthSample } from '#/load/health-probe';
import { topFunctions, type CpuProfile } from '#/load/inspector';
import { LoadModel, type LoadModelMember, type LoadModelSpec } from '#/load/model';
import { listeningProcess, ProcessSampler } from '#/load/process-sampler';
import { SlowLink } from '#/load/slow-link';
import { swarmAccount, swarmRows, type SwarmEvidence } from '#/load/swarm-account';
import { SwarmClient, type TaskFrame } from '#/load/swarm-client';
import { memberItem, planPrompt, reportOf, STANDARD_MEMBER, type SwarmMemberProfile, type SwarmPlan } from '#/load/swarm-script';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

const PLAN: SwarmPlan = { round: 1, pass: 1, members: 3 };
const REPORT_CHARS = 200;
const QUICK_MEMBER: SwarmMemberProfile = { ...STANDARD_MEMBER, toolSteps: 1, firstTokenMs: 1, deltasPerStep: 4, deltaIntervalMs: 1, reportChars: REPORT_CHARS };

const reportFor = (index: number): string => reportOf({ round: 1, index, pass: 1 }, REPORT_CHARS);
const rowFor = (index: number, body = reportFor(index)): string => `<subagent agent_id="agent-${index}" item="${memberItem(1, index)}" outcome="completed">${body}</subagent>`;
const resultOf = (...rows: readonly string[]): string => ['<agent_swarm_result>', '<summary>completed: 3</summary>', ...rows, '</agent_swarm_result>'].join('\n');
const modelMember = (index: number, change: Partial<LoadModelMember> = {}): LoadModelMember => ({ item: memberItem(1, index), pass: 1, firstRequestAt: 0, lastEventAt: 0, requests: 2, reports: 1, aborted: 0, rateLimited: 0, repeated: 0, sentAgain: 0, contextBytes: 0, ...change });
const task = (index: number, change: Partial<TaskFrame> = {}): TaskFrame => ({ at: 0, task_id: `agent-${index}`, status: 'running', phase: 'working', swarm_index: index, ...change });
const ended = (index: number, outcome = 'completed'): TaskFrame => task(index, { status: 'ended', phase: undefined, outcome });
const evidence = (change: Partial<SwarmEvidence> = {}): SwarmEvidence => ({
  plan: PLAN,
  reportChars: REPORT_CHARS,
  members: [1, 2, 3].map((index) => modelMember(index)),
  result: resultOf(rowFor(1), rowFor(2), rowFor(3)),
  tasks: [1, 2, 3].flatMap((index) => [task(index), ended(index)]),
  rows: [1, 2, 3].map((index) => ended(index)),
  ...change,
});

describe('swarmAccount', () => {
  it('finds nothing wrong with a swarm in which every member reported once', () => {
    expect(swarmAccount(evidence())).toMatchObject({
      model: { seen: 3, reported: 3, reportedTwice: 0 },
      result: { rows: 3, missing: 0, duplicates: 0, wholeReports: 3, truncatedRows: 0, outcomes: { completed: 3 } },
      frames: { started: 3, ended: 3, endedTwice: 0, neverEnded: 0, neverStarted: 0, outcomes: { completed: 3 }, lowestIndex: 1, highestIndex: 3 },
      page: { rows: 3, running: 0, outcomes: { completed: 3 } },
    });
  });

  it.each<[string, Partial<SwarmEvidence>, object]>([
    ['a member the result leaves out', { result: resultOf(rowFor(1), rowFor(3)) }, { result: { rows: 2, missing: 1 } }],
    ['a member the result names twice', { result: resultOf(rowFor(1), rowFor(1), rowFor(2), rowFor(3)) }, { result: { rows: 4, missing: 0, duplicates: 1 } }],
    ["a row that holds another member's report", { result: resultOf(rowFor(1), rowFor(2, reportFor(3)), rowFor(3)) }, { result: { rows: 3, missing: 0, wholeReports: 2 } }],
    ['a member the model answered twice', { members: [modelMember(1, { reports: 2 }), modelMember(2), modelMember(3)] }, { model: { reported: 3, reportedTwice: 1 } }],
    ['a member that never reported', { members: [modelMember(1), modelMember(2, { reports: 0 }), modelMember(3)] }, { model: { seen: 3, reported: 2 } }],
    ['a member that ended twice', { tasks: [task(1), ended(1), ended(1), task(2), ended(2), task(3), ended(3)] }, { frames: { ended: 3, endedTwice: 1 } }],
    ['a member that started and never ended', { tasks: [task(1), ended(1), task(2), task(3), ended(3)] }, { frames: { ended: 2, neverEnded: 1 } }],
    ['a member no frame announced', { tasks: [task(1), ended(1), task(3), ended(3)] }, { frames: { started: 2, neverStarted: 1 } }],
    ['a row the page still shows as running', { rows: [ended(1), task(2)] }, { page: { rows: 2, running: 1, outcomes: { completed: 1 } } }],
    ['a wait for the provider and its retry', { tasks: [task(1), task(1, { phase: 'suspended', attempt: 2 }), task(1, { attempt: 2 }), ended(1)] }, { frames: { started: 1, suspensions: 1, retries: 1 } }],
  ])('counts %s', (_what, change, expected) => {
    expect(swarmAccount(evidence(change))).toMatchObject(expected);
  });

  it('counts progress whose states do not add up to the total', () => {
    const progress = (completed: number) => ({ at: 0, value: { total: 3, queued: 0, running: 1, suspended: 0, completed, failed: 0, aborted: 0 } });
    const call = { itemId: 'call', status: 'running', progress: [progress(2), progress(1), progress(2)] };
    expect(swarmAccount(evidence({ call })).progress).toMatchObject({ updates: 3, inconsistent: 1, last: { completed: 2 } });
  });

  it('reads the rows of a clipped result, whatever attributes they carry', () => {
    expect(swarmRows('<subagent mode="resume" agent_id="a" item="x" outcome="completed" truncated="true" lines="4-9">start…</subagent>')).toEqual([
      { agentId: 'a', item: 'x', outcome: 'completed', truncated: true, body: 'start…' },
    ]);
  });
});

describe('latencySummary', () => {
  const sample = (ms: number, ok = true): HealthSample => ({ at: 0, ms, ok, late: 0 });

  it('counts slow answers and failures apart, so a percentile of the answers cannot hide them', () => {
    const summary = latencySummary([...Array.from({ length: 97 }, () => sample(1)), sample(900), sample(5_000), sample(120_000, false)]);
    expect(summary).toMatchObject({ probes: 100, p50: 1, p95: 1, max: 5_000, timeouts: 2, failures: 1 });
  });

  it('takes the nearest rank', () => {
    expect([0.5, 0.95, 0.99, 1].map((fraction) => percentile(Array.from({ length: 100 }, (_, index) => index + 1), fraction))).toEqual([50, 95, 99, 100]);
    expect(percentile([], 0.5)).toBe(0);
  });
});

describe('topFunctions', () => {
  it('ranks by self time, counts recursion once and leaves idle time out', () => {
    const frame = (functionName: string) => ({ functionName, url: 'file:///app.mjs', lineNumber: 4 });
    const profile: CpuProfile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 5] },
        { id: 2, callFrame: frame('walk'), children: [3] },
        { id: 3, callFrame: frame('walk'), children: [4] },
        { id: 4, callFrame: frame('encode') },
        { id: 5, callFrame: { functionName: '(idle)', url: '', lineNumber: -1 } },
      ],
      startTime: 0,
      endTime: 100_000,
      samples: [2, 3, 4, 5],
      timeDeltas: [10_000, 10_000, 60_000, 20_000],
    };
    expect(topFunctions(profile)).toEqual([
      { name: 'encode', at: 'app.mjs:5', selfMs: 60, selfPct: 75, totalPct: 75 },
      { name: 'walk', at: 'app.mjs:5', selfMs: 20, selfPct: 25, totalPct: 100 },
    ]);
  });
});

describe('LoadModel', () => {
  const ask = async (model: LoadModel, messages: readonly object[]): Promise<{ readonly status: number; readonly text: string }> => {
    const response = await fetch(`${model.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages }) });
    return { status: response.status, text: await response.text() };
  };
  const contentOf = (stream: string): string =>
    stream.split('\n\n').filter((line) => line.startsWith('data: {')).map((line) => (JSON.parse(line.slice(6)) as { choices: { delta: { content?: string } }[] }).choices[0]!.delta.content ?? '').join('');
  const start = async (spec: Partial<LoadModelSpec> = {}): Promise<LoadModel> => {
    const model = await LoadModel.start({ member: QUICK_MEMBER, ...spec });
    cleanups.push(() => model.close());
    return model;
  };
  const task = { role: 'user', content: 'Work on unit r1-m2 pass 1: inspect it.' };
  const step = [{ role: 'assistant', content: '' }, { role: 'tool', content: 'ok' }];

  it('plays a member from its first tool call to its report, and starts the swarm the main prompt plans', async () => {
    const model = await start();
    expect((await ask(model, [{ role: 'user', content: planPrompt(PLAN) }])).text).toContain('"name":"AgentSwarm"');
    expect((await ask(model, [task])).text).toContain('"name":"Bash"');
    expect(contentOf((await ask(model, [task, ...step])).text)).toBe(reportFor(2));
    expect((await model.stats()).members).toEqual([expect.objectContaining({ item: 'r1-m2', requests: 2, reports: 1, repeated: 0 })]);
  });

  it('counts a request for a step the member already finished', async () => {
    const model = await start();
    await ask(model, [task]);
    await ask(model, [task]);
    expect((await model.stats()).members[0]).toMatchObject({ requests: 2, repeated: 1, sentAgain: 1 });
  });

  it.each([
    { path: '/v1/chat/completions', body: { max_tokens: 7, messages: [task] }, limit: 'max_tokens=7' },
    { path: '/v1/responses', body: { input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: task.content }] }] }, limit: 'none' },
    { path: '/v1/messages?beta=true', body: { max_tokens: 7, messages: [task] }, limit: 'max_tokens=7' },
    { path: '/v1beta/models/m:streamGenerateContent?alt=sse', body: { contents: [{ role: 'user', parts: [{ text: task.content }] }], generationConfig: { maxOutputTokens: 7 } }, limit: 'maxOutputTokens=7' },
  ])('plays a member at $path and notes the output limit it asks for', async ({ path, body, limit }) => {
    const model = await start();
    const response = await fetch(`${model.origin}${path}`, { method: 'POST', body: JSON.stringify(body) });
    expect(await response.text()).toContain('"Bash"');
    expect((await model.stats()).outputLimits).toEqual({ [`member ${limit}`]: 1 });
  });

  it('takes more requests than it works on, and begins with the next one when one is gone', async () => {
    const model = await start({ member: { ...QUICK_MEMBER, firstTokenMs: 600_000 }, worksOnAtOnce: 1 });
    const other = { role: 'user', content: 'Work on unit r1-m3 pass 1: inspect it.' };
    const first = new AbortController();
    const post = (message: object, signal?: AbortSignal) => fetch(`${model.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [message] }), signal });
    await post(task, first.signal);
    const waiting = await post(other);
    expect(waiting.status).toBe(200);
    expect(await model.stats()).toMatchObject({ activeStreams: 2, working: 1 });
    first.abort();
    await until('the first request to be gone', async () => (await model.stats()).activeStreams === 1);
    expect(await model.stats()).toMatchObject({ working: 1 });
  });

  it('refuses requests only while it is told to, and as it is told to', async () => {
    const model = await start();
    await model.rateLimit({ forMs: 60_000 });
    expect((await ask(model, [task])).status).toBe(429);
    await model.rateLimit({ forMs: 60_000, status: 503 });
    expect((await ask(model, [task])).status).toBe(503);
    await model.rateLimit();
    expect((await ask(model, [task])).status).toBe(200);
    expect((await model.stats()).members[0]).toMatchObject({ rateLimited: 2, sentAgain: 0 });
  });

  it('counts the prompt and the output limit together when its window is strict', async () => {
    const model = await start({ member: QUICK_MEMBER, strictWindow: 1000 });
    const post = (limit?: number) => fetch(`${model.baseUrl}/chat/completions`, { method: 'POST', body: JSON.stringify({ messages: [task], max_completion_tokens: limit }) });
    expect(await (await post(1000)).json()).toMatchObject({ error: { message: expect.stringContaining('maximum context length is 1000 tokens') } });
    expect((await post(900)).status).toBe(200);
    expect((await post()).status).toBe(200);
    expect(await model.stats()).toMatchObject({ refusedLimits: 1 });
  });

  it('cannot be reached while it is away, and drops what it was working on', async () => {
    const model = await start({ member: { ...QUICK_MEMBER, firstTokenMs: 600_000 } });
    const dropped = expect(ask(model, [task])).rejects.toThrow();
    await until('the request to arrive', async () => (await model.stats()).activeStreams === 1);
    await model.outage(300);
    await dropped;
    await expect(ask(model, [task])).rejects.toThrow('fetch failed');
    await until('the model to be back', () => ask(model, []).then(() => true, () => false));
    expect((await model.stats()).members[0]).toMatchObject({ aborted: 1 });
  });

  it('rejects every question once its process died, so a run can still stop its server', async () => {
    const model = await start();
    process.kill(model.pid, 'SIGKILL');
    await expect(model.stats()).rejects.toThrow('The load model exited');
    await expect(model.stats()).rejects.toThrow('The load model is gone');
  });
});

describe('SwarmClient', () => {
  const listen = async (): Promise<{ readonly url: string; readonly connections: ServerSocket[] }> => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    const connections: ServerSocket[] = [];
    server.on('connection', (socket) => connections.push(socket));
    await once(server, 'listening');
    cleanups.push(async () => {
      for (const socket of connections) socket.terminate();
      server.close();
      await once(server, 'close');
    });
    return { url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`, connections };
  };
  const connect = async (url: string): Promise<SwarmClient> => {
    const client = new SwarmClient({ url, token: 'token', sessionId: 's' });
    cleanups.push(() => client.disconnect());
    await client.connect();
    return client;
  };
  const send = (socket: ServerSocket, frame: object): void => socket.send(JSON.stringify({ session_id: 's', agent_id: 'main', event_created_at: new Date().toISOString(), ...frame }));

  it('keeps the rows the page keeps: a new list drops running rows it leaves out and adds members that already ended', async () => {
    const { url, connections } = await listen();
    const client = await connect(url);
    const socket = connections[0]!;
    send(socket, { type: 'task.list', tasks: [] });
    for (const index of [1, 2, 3]) send(socket, { type: 'task', ...task(index) });
    send(socket, { type: 'task', ...ended(1) });
    send(socket, { type: 'task.list', tasks: [task(3)] });
    await until('the second list', () => client.lists.length === 2);
    expect([...client.rows].map(([id, row]) => [id, row.status])).toEqual([['agent-1', 'ended'], ['agent-3', 'running']]);

    send(socket, { type: 'task.list', tasks: [task(3)], ended_members: [ended(1), ended(2, 'failed')] });
    await until('the third list', () => client.lists.length === 3);
    expect([...client.rows].map(([id, row]) => [id, row.status, row.outcome])).toEqual([['agent-1', 'ended', 'completed'], ['agent-3', 'running', undefined], ['agent-2', 'ended', 'failed']]);
  });

  it('receives everything through a slow link, late', async () => {
    const { url, connections } = await listen();
    const link = await SlowLink.open(url, 64 * 1024);
    cleanups.push(() => link.close());
    const slow = await connect(link.url);
    const quick = await connect(url);
    const text = 'x'.repeat(64 * 1024);
    for (const socket of connections) for (let index = 1; index <= 2; index += 1) send(socket, { type: 'task', ...ended(index), description: text });
    await until('the quick client to have both frames', () => quick.tasks.length === 2);
    expect(slow.tasks.length).toBeLessThan(2);
    await until('the slow client to have both frames', () => slow.tasks.length === 2);
    expect(slow.bytes).toBe(quick.bytes);
  });
});

describe.skipIf(process.platform !== 'linux')('ProcessSampler', () => {
  it('sees the children of a process and names those that outlive it', async () => {
    const parent = spawn(process.execPath, ['-e', "const { spawn } = require('node:child_process'); spawn('sleep', ['30'], { detached: true, stdio: 'ignore' }); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
    const sampler = new ProcessSampler(parent.pid!);
    cleanups.push(() => {
      parent.kill('SIGKILL');
      for (const { pid } of sampler.survivors()) process.kill(pid, 'SIGKILL');
    });
    await until('the child to appear', () => sampler.sample()?.children === 1);
    expect(sampler.samples.at(-1)).toMatchObject({ children: 1, openFiles: expect.any(Number) });
    expect(sampler.exitedAt).toBeUndefined();

    parent.kill('SIGKILL');
    await once(parent, 'exit');
    expect(sampler.sample()).toBeUndefined();
    expect(sampler.exitedAt).toEqual(expect.any(Number));
    expect(sampler.survivors()).toEqual([expect.objectContaining({ command: 'sleep 30' })]);
  });

  it('finds the process that listens on a port', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    expect(listeningProcess(port)).toBe(process.pid);
    server.close();
    await once(server, 'close');
    expect(listeningProcess(port)).toBeUndefined();
  });
});
