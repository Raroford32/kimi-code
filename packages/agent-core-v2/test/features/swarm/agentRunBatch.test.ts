import { DEFAULT_TASK_STOP_GRACE_MS } from '@moonshot-ai/core/task/control';
import { deferred, type Deferred } from '@moonshot-ai/testkit/fixtures';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { abortError, userCancellationReason } from '#/_base/utils/abort';
import { APIProviderRateLimitError } from '#/features/providerCatalog/catalog/errors';
import {
  AgentRunBatch,
  type AgentRunAbandonedEvent,
  type AgentRunAttemptHandle,
  type AgentRunAttemptOptions,
  type AgentRunBatchOptions,
  type AgentRunResult,
} from '#/features/swarm/session/agentRunBatch';
import type { SessionSwarmTask } from '#/features/swarm/session/sessionSwarm';

type Completion = Awaited<AgentRunAttemptHandle['completion']>;

interface Attempt {
  readonly member: number;
  readonly at: number;
  readonly signal: AbortSignal;
  readonly start: Deferred<void>;
  begin(): void;
  answer(): void;
  finish(): void;
  refuse(error?: Error): void;
}

interface Swarm {
  readonly attempts: Attempt[];
  readonly started: number[];
  readonly abandoned: AgentRunAbandonedEvent[];
  readonly settled: AgentRunResult<number>[];
  readonly result: Promise<AgentRunResult<number>[]>;
  launches(): [number, number][];
  latest(member: number): Attempt;
}

interface SwarmOptions extends AgentRunBatchOptions<number> {
  readonly signal?: AbortSignal;
  readonly memberSignal?: (member: number) => AbortSignal | undefined;
  readonly timeout?: number;
  readonly holdStart?: (member: number) => boolean;
  readonly ignoresStop?: (member: number) => boolean;
  readonly onLaunch?: (attempt: Attempt) => void;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
});

afterEach(() => {
  vi.useRealTimers();
});

const slowDown = (): Error => new APIProviderRateLimitError('Slow down.');

function run(size: number, options: SwarmOptions = {}): Swarm {
  const { memberSignal, timeout, holdStart, ignoresStop, onLaunch, ...batchOptions } = options;
  const startedAt = Date.now();
  const attempts: Attempt[] = [];
  const started: number[] = [];
  const abandoned: AgentRunAbandonedEvent[] = [];
  const settled: AgentRunResult<number>[] = [];
  const tasks = Array.from({ length: size }, (_, index): SessionSwarmTask<number> => ({
    kind: 'spawn',
    data: index + 1,
    profileName: 'coder',
    parentToolCallId: 'call',
    prompt: `Check part ${index + 1}.`,
    description: `#${index + 1}`,
    swarmIndex: index + 1,
    runInBackground: false,
    plan: { profileName: 'coder', model: 'test-model' },
    signal: memberSignal?.(index + 1),
    timeout,
  }));
  const launch = async (member: number, { signal, onReady }: AgentRunAttemptOptions): Promise<AgentRunAttemptHandle> => {
    const start = deferred();
    const firstToken = deferred();
    const completion = deferred<Completion>();
    void completion.promise.catch(() => {});
    if (ignoresStop?.(member) !== true) {
      signal.addEventListener('abort', () => {
        start.reject(signal.reason as Error);
        completion.reject(signal.reason as Error);
      }, { once: true });
    }
    const attempt: Attempt = {
      member,
      at: Date.now() - startedAt,
      signal,
      start,
      begin: () => {
        start.resolve();
        onReady?.();
      },
      answer: () => firstToken.resolve(),
      finish: () => completion.resolve({ result: `${member} is fine` }),
      refuse: (error = slowDown()) => completion.reject(error),
    };
    attempts.push(attempt);
    if (holdStart?.(member) !== true) attempt.begin();
    if (onLaunch !== undefined) queueMicrotask(() => onLaunch(attempt));
    await start.promise;
    return { agentId: `agent-${member}`, profileName: 'coder', firstToken: firstToken.promise, completion: completion.promise };
  };
  const memberOf = (agentId: string) => Number(agentId.split('-')[1]);
  const result = new AgentRunBatch<number>(
    {
      spawn: (attempt) => launch(attempt.swarmIndex!, attempt),
      resume: (_agentId, attempt) => launch(attempt.swarmIndex!, attempt),
      retry: (agentId, attempt) => launch(memberOf(agentId), attempt),
      abandoned: (event) => abandoned.push(event),
    },
    tasks,
    { ...batchOptions, onStarted: (task) => started.push(task.data), onSettled: (outcome) => settled.push(outcome) },
  ).run();
  void result.catch(() => {});
  return {
    attempts,
    started,
    abandoned,
    settled,
    result,
    launches: () => attempts.map(({ at, member }) => [at, member]),
    latest: (member) => attempts.findLast((attempt) => attempt.member === member)!,
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const outcomes = (results: readonly AgentRunResult<number>[]) =>
  results.map(({ task, status, state, result, error }) => [task.data, status, ...(state === undefined ? [] : [state]), result ?? error]);

const TIMED_OUT = 'Subagent timed out.';
const STUCK = 'Subagent timed out. It did not stop within 5 s and may still be running.';
const STOPPED = 'The user stopped this subagent.';

describe('stopping a swarm', () => {
  it.each([
    ['an ordinary error', () => new Error('The parent failed.')],
    ['the end of a goal', () => abortError('Goal cancelled')],
    ['the user', () => userCancellationReason()],
  ])('reaches every one of 127 running subagents when the shared signal is aborted by %s', async (_, reasonOf) => {
    const tool = new AbortController();
    const swarm = run(127, { memberSignal: () => tool.signal, onLaunch: (attempt) => attempt.answer() });
    await pass(100_000);
    expect(swarm.attempts).toHaveLength(127);

    const reason = reasonOf();
    tool.abort(reason);
    await swarm.result.catch(() => {});

    expect(swarm.attempts.filter(({ signal }) => signal.reason !== reason).map(({ member }) => member)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('also reaches a subagent that is still being launched and leaves the others unstarted', async () => {
    const tool = new AbortController();
    const swarm = run(6, {
      memberSignal: () => tool.signal,
      holdStart: (member) => member === 4,
      onLaunch: (attempt) => attempt.answer(),
    });
    await pass(700 * 2);
    swarm.latest(3).refuse();
    await pass(0);
    expect(swarm.launches().map(([, member]) => member)).toEqual([1, 2, 3, 4]);

    const reason = new Error('The parent failed.');
    tool.abort(reason);
    await expect(swarm.result).rejects.toBe(reason);
    await pass(60_000);

    expect(swarm.attempts.map(({ member, signal }) => [member, signal.aborted])).toEqual([[1, true], [2, true], [3, false], [4, true]]);
    expect(swarm.abandoned).toMatchObject([{ agentId: 'agent-3', outcome: 'cancelled' }]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a subagent that does not stop when it is told to', () => {
  it('is given up after the grace period, so the next one gets its place, and what it sends later is ignored', async () => {
    const swarm = run(3, { maxConcurrency: 1, timeout: 1000, stopGraceMs: 5000, ignoresStop: (member) => member === 1 });
    await pass(5999);
    expect(swarm.launches()).toEqual([[0, 1]]);
    await pass(1);
    await pass(700);
    expect(swarm.launches().map(([, member]) => member)).toEqual([1, 2]);

    swarm.latest(1).finish();
    swarm.latest(2).finish();
    await pass(700);
    swarm.latest(3).finish();

    expect(outcomes(await swarm.result)).toEqual([
      [1, 'failed', 'started', STUCK],
      [2, 'completed', '2 is fine'],
      [3, 'completed', '3 is fine'],
    ]);
    expect(swarm.settled.map(({ task }) => task.data)).toEqual([1, 2, 3]);
    expect(swarm.abandoned).toEqual([{ task: expect.objectContaining({ data: 1 }), agentId: 'agent-1', outcome: 'failed', error: STUCK }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is given up while it is still being launched, and does not count as started when the launch returns after all', async () => {
    const swarm = run(2, { timeout: 1000, stopGraceMs: 5000, holdStart: (member) => member === 1, ignoresStop: (member) => member === 1 });
    await pass(6500);
    swarm.latest(2).finish();

    expect(outcomes(await swarm.result)).toEqual([[1, 'failed', 'not_started', STUCK], [2, 'completed', '2 is fine']]);
    swarm.latest(1).begin();
    swarm.latest(1).refuse(new Error('Too late.'));
    await pass(60_000);
    expect([swarm.started, swarm.abandoned]).toEqual([[2], []]);
  });

  it('is waited for without a limit when the grace period is 0', async () => {
    const swarm = run(2, { timeout: 1000, stopGraceMs: 0, ignoresStop: () => true });
    await pass(3_600_000);
    expect(swarm.settled).toEqual([]);
    for (const { member } of swarm.attempts) swarm.latest(member).refuse(new Error('Stopped at last.'));
    expect(outcomes(await swarm.result)).toEqual([[1, 'failed', 'started', TIMED_OUT], [2, 'failed', 'started', TIMED_OUT]]);
  });

  it('leaves the others working when the user stops only this one', async () => {
    const stops = new Map([1, 2].map((member) => [member, new AbortController()]));
    const swarm = run(2, { memberSignal: (member) => stops.get(member)!.signal, ignoresStop: (member) => member === 1, onLaunch: (attempt) => attempt.answer() });
    await pass(0);
    stops.get(1)!.abort(userCancellationReason());
    await pass(1000);
    expect(outcomes(swarm.settled)).toEqual([[1, 'aborted', 'started', STOPPED]]);
    swarm.latest(2).finish();
    expect(outcomes(await swarm.result)).toEqual([[1, 'aborted', 'started', STOPPED], [2, 'completed', '2 is fine']]);
  });

  it('is reported once as ended when the whole swarm fails', async () => {
    const tool = new AbortController();
    const swarm = run(3, { stopGraceMs: 5000, memberSignal: () => tool.signal, ignoresStop: (member) => member === 2, onLaunch: (attempt) => attempt.answer() });
    await pass(700);
    tool.abort(new Error('The parent failed.'));
    await expect(swarm.result).rejects.toThrow('The parent failed.');
    expect(swarm.abandoned).toEqual([]);
    await pass(5000);
    expect(swarm.abandoned).toMatchObject([{ agentId: 'agent-2', outcome: 'failed' }]);
    swarm.latest(2).refuse(new Error('Too late.'));
    await pass(60_000);
    expect(swarm.abandoned).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('the user gets every report soon after stopping a swarm, even while some subagents are still stopping', async () => {
  const tool = new AbortController();
  const swarm = run(4, { memberSignal: () => tool.signal, ignoresStop: (member) => member === 3, onLaunch: (attempt) => attempt.answer() });
  await pass(700);
  swarm.latest(1).finish();
  await pass(0);
  tool.abort(userCancellationReason());
  await pass(DEFAULT_TASK_STOP_GRACE_MS - 1);

  expect(outcomes(swarm.settled).toSorted()).toEqual([
    [1, 'completed', '1 is fine'],
    [2, 'aborted', 'started', STOPPED],
    [3, 'aborted', 'started', STOPPED],
    [4, 'aborted', 'not_started', STOPPED],
  ]);
  await swarm.result;
  expect(vi.getTimerCount()).toBe(0);
});
