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
    { ...batchOptions, onSettled: (outcome) => settled.push(outcome) },
  ).run();
  void result.catch(() => {});
  return {
    attempts,
    abandoned,
    settled,
    result,
    launches: () => attempts.map(({ at, member }) => [at, member]),
    latest: (member) => attempts.findLast((attempt) => attempt.member === member)!,
  };
}

const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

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
